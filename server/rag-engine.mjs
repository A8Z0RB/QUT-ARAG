// Lightweight Hybrid Cloud RAG Engine for Cocollab Team Knowledge Base
// - Zero external dependencies: uses Node 22 built-in `node:sqlite` (DatabaseSync) + `node:zlib` + global `fetch`
// - Structure-aware Markdown/text chunking with heading section paths & overlap
// - Hybrid Retrieval: CJK bigram + ASCII/code/clause BM25 + Pluggable OpenAI-compatible Embedding Vectors (e.g. SiliconFlow BAAI/bge-m3) fused via RRF
// - Content-hash SQLite vector cache + in-memory query LRU cache (unchanged chunks never re-call Embedding API)
// - Automatic graceful fallback to pure BM25 if embedding API key is unset or temporarily unavailable
// - Agent search logs & zero-hit knowledge blind-spot insights
// - Pure-JS digital PDF text extractor (FlateDecode + ToUnicode CMap + UTF-16BE)

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";

const CHUNK_TARGET_CHARS = 560;
const CHUNK_MAX_CHARS = 860;
const CHUNK_OVERLAP_CHARS = 100;
const TABLE_MAX_CHARS = 1800;
const CHUNK_SCHEMA_VERSION = "v2-table-clause";
const DEFAULT_EMBEDDING_BASE_URL = "https://api.siliconflow.cn/v1";
const DEFAULT_EMBEDDING_MODEL = "BAAI/bge-m3";
const DEFAULT_RERANK_MODEL = "BAAI/bge-reranker-v2-m3";
const MIN_SEMANTIC_COSINE = 0.34;
const MIN_RERANK_SCORE = 0.15;
const MAX_EMBED_BATCH = 16;
const MAX_CHUNKS_EMBED_PER_SEARCH = 48;

const CJK_STOP_CHARS = new Set([
  "的", "了", "在", "是", "和", "与", "及", "或", "对", "为", "以", "由", "被", "把", "将", "让", "使",
  "这", "那", "其", "中", "上", "下", "等", "也", "都", "就", "而", "但", "并", "如", "若", "可", "能",
]);

const ASCII_STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "have", "has",
  "not", "but", "can", "will", "should", "into", "about", "your", "our", "use", "using",
]);

function sha256(s) {
  return crypto.createHash("sha256").update(String(s ?? "")).digest("hex");
}

// ---- Tokenizer (CJK bigrams + ASCII/number/clause tokens) ----
export function tokenizeForRag(text) {
  const raw = String(text || "").toLowerCase();
  if (!raw.trim()) return [];
  const tokens = [];

  const asciiRe = /[a-z0-9][a-z0-9._/-]{0,47}/g;
  let m;
  while ((m = asciiRe.exec(raw)) !== null) {
    const tok = m[0].replace(/^[._/-]+|[._/-]+$/g, "");
    if (!tok) continue;
    if (tok.length === 1 && !/[0-9]/.test(tok)) continue;
    if (ASCII_STOP_WORDS.has(tok)) continue;
    tokens.push(tok);
    if (/[._/-]/.test(tok)) {
      for (const part of tok.split(/[._/-]+/)) {
        if (part.length >= 2 && !ASCII_STOP_WORDS.has(part)) tokens.push(part);
      }
    }
  }

  const cjkRe = /[\u4e00-\u9fff]+/g;
  while ((m = cjkRe.exec(raw)) !== null) {
    const run = m[0];
    if (run.length === 1) {
      if (!CJK_STOP_CHARS.has(run)) tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (CJK_STOP_CHARS.has(bg[0]) && CJK_STOP_CHARS.has(bg[1])) continue;
      tokens.push(bg);
    }
    if (run.length <= 4) {
      for (let i = 0; i < run.length; i++) {
        const ch = run[i];
        if (!CJK_STOP_CHARS.has(ch)) tokens.push(ch);
      }
    }
  }

  return tokens;
}

function buildTermFreq(tokens) {
  const tf = Object.create(null);
  for (const t of tokens) tf[t] = (tf[t] || 0) + 1;
  return tf;
}

// ---- Structure-Aware Markdown, Table & Building-Code Clause Chunker ----
function isTableSeparatorLine(line) {
  const s = String(line || "").trim();
  if (!s.includes("|")) return false;
  const stripped = s.replace(/^\|/, "").replace(/\|$/, "");
  const cells = stripped.split("|").map((c) => c.trim());
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function isTableRowLine(line) {
  const s = String(line || "").trim();
  if (!s || !s.includes("|")) return false;
  // Must have at least 2 pipe-separated cells (avoid stray single pipe in prose)
  const pipes = (s.match(/\|/g) || []).length;
  return pipes >= 2 || (/^\|.+\|$/.test(s) && pipes >= 2);
}

function extractClausePrefix(line) {
  const s = String(line || "").trim();
  // Matches building-code clauses: "5.5.17 ...", "第5.5.17条 ...", "3.1.2.1 ...", "条文说明 5.5.17"
  const m =
    s.match(/^(?:第\s*)?(\d+(?:\.\d+){1,3})\s*(?:条\b|[\s、.．:：])/) ||
    s.match(/^(条文说明\s*\d+(?:\.\d+){1,3})\b/);
  return m ? m[1].trim() : "";
}

function splitMarkdownBlocks(sectionText) {
  const lines = String(sectionText || "").split("\n");
  const blocks = [];
  let proseLines = [];
  let inFence = false;

  const flushProse = () => {
    const txt = proseLines.join("\n").trim();
    if (txt) blocks.push({ type: "prose", text: txt });
    proseLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      proseLines.push(line);
      continue;
    }

    // Detect Markdown table: current line has pipes and next line is separator |---|
    if (!inFence && i + 1 < lines.length && isTableRowLine(line) && isTableSeparatorLine(lines[i + 1])) {
      // Optional 1-line table caption immediately preceding (e.g., "表 5.5.17 ...")
      let caption = "";
      if (proseLines.length > 0) {
        const lastNonEmptyIdx = proseLines.length - 1;
        const candidate = proseLines[lastNonEmptyIdx].trim();
        if (/^(?:\*{0,2})表\s*[0-9A-Za-z.\-]+/.test(candidate) && candidate.length <= 120) {
          caption = proseLines.pop().trim();
        }
      }
      flushProse();

      const headerLine = line;
      const sepLine = lines[i + 1];
      const bodyRows = [];
      let j = i + 2;
      while (j < lines.length && isTableRowLine(lines[j])) {
        bodyRows.push(lines[j]);
        j++;
      }
      // Optional 1-2 lines of table footnotes immediately following ("注：" / "说明：")
      const footnotes = [];
      let k = j;
      while (k < lines.length && footnotes.length < 3) {
        const cand = lines[k].trim();
        if (/^(?:\*{0,2})(?:注\s*\d*|表注|说明)\s*[:：]/.test(cand)) {
          footnotes.push(lines[k]);
          k++;
        } else {
          break;
        }
      }
      blocks.push({
        type: "table",
        caption,
        headerLine,
        sepLine,
        bodyRows,
        footnotes,
      });
      i = k - 1;
      continue;
    }

    // Split prose into separate blocks at blank lines or explicit building-code clause boundaries
    if (!inFence && line.trim() === "") {
      flushProse();
      continue;
    }
    if (!inFence && proseLines.length > 0 && extractClausePrefix(line)) {
      flushProse();
    }
    proseLines.push(line);
  }
  flushProse();
  return blocks;
}

function renderTableBlockChunks(block, sectionPath) {
  const prefix = block.caption ? `${block.caption}\n` : "";
  const header = `${block.headerLine}\n${block.sepLine}`;
  const footer = block.footnotes.length ? `\n${block.footnotes.join("\n")}` : "";
  const full = `${prefix}${header}${block.bodyRows.length ? "\n" + block.bodyRows.join("\n") : ""}${footer}`.trim();
  if (full.length <= TABLE_MAX_CHARS || block.bodyRows.length <= 1) {
    return [{ sectionPath, content: full }];
  }

  // Split large tables by rows while repeating header + separator on every continuation chunk
  const out = [];
  let curRows = [];
  let curLen = prefix.length + header.length;
  for (const row of block.bodyRows) {
    const addLen = row.length + 1;
    if (curRows.length > 0 && curLen + addLen + footer.length > TABLE_MAX_CHARS) {
      out.push({
        sectionPath,
        content: `${prefix}${header}\n${curRows.join("\n")}`.trim(),
      });
      curRows = [row];
      curLen = prefix.length + header.length + addLen;
    } else {
      curRows.push(row);
      curLen += addLen;
    }
  }
  if (curRows.length) {
    out.push({
      sectionPath,
      content: `${prefix}${header}\n${curRows.join("\n")}${footer}`.trim(),
    });
  }
  return out;
}

export function chunkDocument({ title = "", description = "", content = "", linkUrl = "" }) {
  const body = String(content || "").replace(/\r\n/g, "\n").trim();
  const fullText = body || String(linkUrl || description || title || "").trim();
  if (!fullText) return [];

  const lines = fullText.split("\n");
  const sections = [];
  const headingStack = [];
  let curLines = [];
  let inFence = false;

  const flushSection = () => {
    const txt = curLines.join("\n").trim();
    if (txt) {
      sections.push({
        sectionPath: headingStack.map((h) => h.text).join(" > ") || String(title || "正文"),
        text: txt,
      });
    }
    curLines = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      curLines.push(line);
      continue;
    }
    const hm = !inFence ? line.match(/^(#{1,4})\s+(.+?)\s*$/) : null;
    if (hm) {
      flushSection();
      const level = hm[1].length;
      const text = hm[2].replace(/#+\s*$/, "").trim();
      while (headingStack.length && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text });
      curLines.push(line);
    } else {
      curLines.push(line);
    }
  }
  flushSection();

  if (!sections.length) {
    sections.push({ sectionPath: String(title || "正文"), text: fullText });
  }

  const chunks = [];
  for (const sec of sections) {
    const blocks = splitMarkdownBlocks(sec.text);
    const hasTable = blocks.some((b) => b.type === "table");

    if (!hasTable && sec.text.length <= CHUNK_MAX_CHARS) {
      const firstClause = extractClausePrefix(sec.text.split("\n").find((l) => l.trim() && !l.trim().startsWith("#")) || "");
      const secPath =
        firstClause && !sec.sectionPath.includes(firstClause)
          ? `${sec.sectionPath} > ${firstClause}`
          : sec.sectionPath;
      chunks.push({ sectionPath: secPath, content: sec.text });
      continue;
    }

    let buf = "";
    let bufClause = "";
    const pushProseChunk = (txt, clauseHint = "") => {
      const clean = txt.trim();
      if (!clean) return;
      const clause = clauseHint || extractClausePrefix(clean.split("\n").find((l) => l.trim() && !l.trim().startsWith("#")) || "");
      const secPath =
        clause && !sec.sectionPath.includes(clause)
          ? `${sec.sectionPath} > ${clause}`
          : sec.sectionPath;
      chunks.push({ sectionPath: secPath, content: clean });
    };

    for (const blk of blocks) {
      if (blk.type === "table") {
        if (buf) {
          const isHeadingOnly = buf
            .split("\n")
            .every((l) => !l.trim() || /^#{1,4}\s+/.test(l.trim()));
          if (!isHeadingOnly) pushProseChunk(buf, bufClause);
          buf = "";
          bufClause = "";
        }
        const tableChunks = renderTableBlockChunks(blk, sec.sectionPath);
        for (const tc of tableChunks) chunks.push(tc);
        continue;
      }

      const para = blk.text;
      const paraClause = extractClausePrefix(para);
      if (para.length > CHUNK_MAX_CHARS) {
        if (buf) {
          pushProseChunk(buf, bufClause);
          buf = "";
          bufClause = "";
        }
        let start = 0;
        while (start < para.length) {
          let end = Math.min(para.length, start + CHUNK_TARGET_CHARS);
          if (end < para.length) {
            const slice = para.slice(start, Math.min(para.length, start + CHUNK_MAX_CHARS));
            const brk = Math.max(
              slice.lastIndexOf("。"),
              slice.lastIndexOf("！"),
              slice.lastIndexOf("？"),
              slice.lastIndexOf("\n"),
              slice.lastIndexOf(". ")
            );
            if (brk >= CHUNK_TARGET_CHARS * 0.55) end = start + brk + 1;
          }
          pushProseChunk(para.slice(start, end), paraClause);
          if (end >= para.length) break;
          start = Math.max(start + 1, end - CHUNK_OVERLAP_CHARS);
        }
        continue;
      }

      if (!buf) {
        buf = para;
        bufClause = paraClause;
      } else if (paraClause && buf.length >= CHUNK_TARGET_CHARS * 0.45) {
        // Keep distinct building-code clauses cleanly separated when buffer already has substance
        pushProseChunk(buf, bufClause);
        buf = para;
        bufClause = paraClause;
      } else if (buf.length + 2 + para.length <= CHUNK_TARGET_CHARS) {
        buf += "\n\n" + para;
      } else if (buf.length + 2 + para.length <= CHUNK_MAX_CHARS && buf.length < CHUNK_TARGET_CHARS * 0.6) {
        buf += "\n\n" + para;
      } else {
        pushProseChunk(buf, bufClause);
        const tail = buf.length > CHUNK_OVERLAP_CHARS && !paraClause ? buf.slice(-CHUNK_OVERLAP_CHARS).trim() : "";
        buf = tail ? `${tail}\n\n${para}` : para;
        bufClause = paraClause;
      }
    }
    if (buf) pushProseChunk(buf, bufClause);
  }

  return chunks;
}

// ---- Hybrid RRF Fusion & Vector Math ----
export function fuseHybridRanks(bm25Ids, vectorIds = [], k = 60) {
  const scores = new Map();
  bm25Ids.forEach((id, idx) => scores.set(id, (scores.get(id) || 0) + 1 / (k + idx + 1)));
  vectorIds.forEach((id, idx) => scores.set(id, (scores.get(id) || 0) + 1 / (k + idx + 1)));
  return [...scores.entries()].sort((a, b) => b[1] - a[1]);
}

export function floatArrayToBuffer(arr) {
  const f32 = new Float32Array(arr);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function cosineSimilarityFloat32(aBuf, bBuf) {
  if (!aBuf || !bBuf || aBuf.byteLength !== bBuf.byteLength || aBuf.byteLength === 0) return 0;
  const a = new Float32Array(aBuf.buffer, aBuf.byteOffset, aBuf.byteLength / 4);
  const b = new Float32Array(bBuf.buffer, bBuf.byteOffset, bBuf.byteLength / 4);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

// ---- Pure-JS Digital PDF Text Extractor ----
function decodePdfLiteralString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i++;
    if (i >= raw.length) break;
    const nxt = raw[i];
    if (nxt === "n") out += "\n";
    else if (nxt === "r") out += "\r";
    else if (nxt === "t") out += "\t";
    else if (nxt === "b") out += "\b";
    else if (nxt === "f") out += "\f";
    else if (nxt === "(" || nxt === ")" || nxt === "\\") out += nxt;
    else if (nxt === "\r" || nxt === "\n") {
      if (nxt === "\r" && raw[i + 1] === "\n") i++;
    } else if (/[0-7]/.test(nxt)) {
      let oct = nxt;
      if (/[0-7]/.test(raw[i + 1] || "")) oct += raw[++i];
      if (/[0-7]/.test(raw[i + 1] || "")) oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += nxt;
    }
  }
  if (out.charCodeAt(0) === 0xfe && out.charCodeAt(1) === 0xff) {
    let u = "";
    for (let i = 2; i + 1 < out.length; i += 2) {
      u += String.fromCharCode((out.charCodeAt(i) << 8) | out.charCodeAt(i + 1));
    }
    return u;
  }
  return out;
}

function decodeHexToUnicode(hex) {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length % 2 !== 0) return "";
  if (clean.length >= 4 && clean.toUpperCase().startsWith("FEFF")) {
    let s = "";
    for (let i = 4; i + 3 < clean.length; i += 4) {
      s += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    }
    return s;
  }
  if (clean.length >= 4 && clean.length % 4 === 0) {
    let s = "";
    for (let i = 0; i + 3 < clean.length; i += 4) {
      const cp = parseInt(clean.slice(i, i + 4), 16);
      if (cp >= 0x20 || cp === 0x09 || cp === 0x0a) s += String.fromCharCode(cp);
    }
    return s;
  }
  return Buffer.from(clean, "hex").toString("latin1");
}

function parseToUnicodeCMap(streamText, cmap) {
  if (!streamText.includes("beginbfchar") && !streamText.includes("beginbfrange")) return;
  const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfcharRe.exec(streamText)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let p;
    while ((p = pairRe.exec(m[1])) !== null) {
      cmap.set(p[1].toUpperCase(), decodeHexToUnicode(p[2]));
    }
  }
  const bfrangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrangeRe.exec(streamText)) !== null) {
    const lineRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]+)\])/g;
    let r;
    while ((r = lineRe.exec(m[1])) !== null) {
      const start = parseInt(r[1], 16);
      const end = parseInt(r[2], 16);
      const width = r[1].length;
      if (end - start > 2048 || end < start) continue;
      if (r[3]) {
        const dstStart = parseInt(r[3], 16);
        for (let code = start; code <= end; code++) {
          const key = code.toString(16).toUpperCase().padStart(width, "0");
          cmap.set(key, String.fromCodePoint(dstStart + (code - start)));
        }
      } else if (r[4]) {
        const vals = [...r[4].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => decodeHexToUnicode(x[1]));
        for (let code = start; code <= end && code - start < vals.length; code++) {
          const key = code.toString(16).toUpperCase().padStart(width, "0");
          cmap.set(key, vals[code - start]);
        }
      }
    }
  }
}

function decodeHexStringWithCMap(hex, cmap) {
  const clean = hex.replace(/\s+/g, "").toUpperCase();
  if (!clean) return "";
  if (clean.startsWith("FEFF")) return decodeHexToUnicode(clean);
  if (cmap.size > 0) {
    if (clean.length % 4 === 0) {
      let hit = 0;
      let out = "";
      for (let i = 0; i < clean.length; i += 4) {
        const k = clean.slice(i, i + 4);
        if (cmap.has(k)) { out += cmap.get(k); hit++; }
      }
      if (hit > 0) return out;
    }
    if (clean.length % 2 === 0) {
      let hit = 0;
      let out = "";
      for (let i = 0; i < clean.length; i += 2) {
        const k = clean.slice(i, i + 2);
        if (cmap.has(k)) { out += cmap.get(k); hit++; }
      }
      if (hit > 0) return out;
    }
  }
  const raw = Buffer.from(clean.length % 2 === 0 ? clean : clean.slice(0, -1), "hex").toString("latin1");
  return /^[\x09\x0a\x0d\x20-\x7e]+$/.test(raw) ? raw : "";
}

function extractTextFromPdfContentStream(content, cmap) {
  const chunks = [];
  const btRe = /BT([\s\S]*?)ET/g;
  let bt;
  while ((bt = btRe.exec(content)) !== null) {
    const block = bt[1];
    const parts = [];
    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      if (ch === "(") {
        let depth = 1;
        let j = i + 1;
        let raw = "";
        while (j < block.length && depth > 0) {
          if (block[j] === "\\" && j + 1 < block.length) {
            raw += block[j] + block[j + 1];
            j += 2;
            continue;
          }
          if (block[j] === "(") depth++;
          else if (block[j] === ")") {
            depth--;
            if (depth === 0) break;
          }
          raw += block[j];
          j++;
        }
        parts.push(decodePdfLiteralString(raw));
        i = j + 1;
        continue;
      }
      if (ch === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end > i) {
          const hex = block.slice(i + 1, end);
          parts.push(decodeHexStringWithCMap(hex, cmap));
          i = end + 1;
          continue;
        }
      }
      if (ch === "T" && (block[i + 1] === "*" || block[i + 1] === "d" || block[i + 1] === "D")) {
        if (parts.length && !parts[parts.length - 1].endsWith("\n")) parts.push("\n");
        i += 2;
        continue;
      }
      i++;
    }
    const text = parts.join("").replace(/[ \t]+\n/g, "\n").trim();
    if (text) chunks.push(text);
  }
  return chunks.join("\n");
}

export function extractTextFromPdfBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.subarray(0, 4).toString("ascii") !== "%PDF") {
    throw new Error("不是有效的 PDF 文件");
  }
  const latin = buf.toString("latin1");
  const streams = [];
  const cmap = new Map();

  let cursor = 0;
  while (cursor < latin.length) {
    const sIdx = latin.indexOf("stream", cursor);
    if (sIdx < 0) break;
    const dictSlice = latin.slice(Math.max(0, sIdx - 320), sIdx);
    const isFlate = /\/FlateDecode\b/.test(dictSlice);
    let dataStart = sIdx + 6;
    if (latin[dataStart] === "\r" && latin[dataStart + 1] === "\n") dataStart += 2;
    else if (latin[dataStart] === "\n" || latin[dataStart] === "\r") dataStart += 1;

    const eIdx = latin.indexOf("endstream", dataStart);
    if (eIdx < 0) break;
    const rawSlice = buf.subarray(dataStart, eIdx);
    let decoded = null;
    if (isFlate) {
      try {
        decoded = zlib.inflateSync(rawSlice).toString("latin1");
      } catch {
        try { decoded = zlib.inflateRawSync(rawSlice).toString("latin1"); } catch { decoded = null; }
      }
    } else {
      decoded = rawSlice.toString("latin1");
    }
    if (decoded) {
      if (decoded.includes("beginbfchar") || decoded.includes("beginbfrange")) {
        parseToUnicodeCMap(decoded, cmap);
      }
      if (decoded.includes("BT") && decoded.includes("ET")) {
        streams.push(decoded);
      }
    }
    cursor = eIdx + 9;
  }

  const extracted = streams
    .map((s) => extractTextFromPdfContentStream(s, cmap))
    .filter(Boolean)
    .join("\n\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!extracted || extracted.length < 4) {
    throw new Error("未能从该 PDF 中提取到可搜索文本（可能是扫描图片版或加密 PDF），请转换为可复制文本的 PDF / Word / Markdown 后上传");
  }
  return extracted;
}

// ---- SQLite Cloud Hybrid RAG Engine ----
export function createRagEngine({ dataDir, embeddingConfig = null, rerankConfig = null, fetchImpl = globalThis.fetch } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "rag-index.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS rag_docs (
      team_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      slug TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'doc',
      title TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      content_hash TEXT NOT NULL,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      char_count INTEGER NOT NULL DEFAULT 0,
      indexed_at INTEGER NOT NULL,
      PRIMARY KEY (team_id, asset_id)
    );

    CREATE TABLE IF NOT EXISTS rag_chunks (
      chunk_id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      section_path TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'doc',
      slug TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      term_freq_json TEXT NOT NULL,
      title_tokens_json TEXT NOT NULL DEFAULT '[]',
      doc_len INTEGER NOT NULL DEFAULT 0,
      embedding_model TEXT NOT NULL DEFAULT '',
      embedding_blob BLOB,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rag_vec_cache (
      cache_key TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      embedding_blob BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rag_search_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'mcp',
      query TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'bm25',
      hit_count INTEGER NOT NULL DEFAULT 0,
      top_score INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_rag_chunks_team_asset ON rag_chunks (team_id, asset_id);
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_team_kind ON rag_chunks (team_id, kind);
    CREATE INDEX IF NOT EXISTS idx_rag_logs_team_time ON rag_search_logs (team_id, created_at DESC);
  `);

  // Non-breaking schema migration: add folder & asset_updated_at metadata columns if missing on existing SQLite DBs
  try { db.exec(`ALTER TABLE rag_docs ADD COLUMN folder TEXT NOT NULL DEFAULT ''`); } catch {}
  try { db.exec(`ALTER TABLE rag_chunks ADD COLUMN folder TEXT NOT NULL DEFAULT ''`); } catch {}
  try { db.exec(`ALTER TABLE rag_chunks ADD COLUMN asset_updated_at INTEGER NOT NULL DEFAULT 0`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_rag_chunks_team_folder ON rag_chunks (team_id, folder)`); } catch {}

  function getEmbeddingCfg() {
    const baseUrl = String(
      embeddingConfig?.baseUrl ?? process.env.RAG_EMBEDDING_BASE_URL ?? DEFAULT_EMBEDDING_BASE_URL
    ).trim().replace(/\/+$/, "");
    const apiKey = String(embeddingConfig?.apiKey ?? process.env.RAG_EMBEDDING_API_KEY ?? "").trim();
    const model = String(
      embeddingConfig?.model ?? process.env.RAG_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL
    ).trim();
    return { enabled: Boolean(apiKey && baseUrl && model), baseUrl, apiKey, model };
  }

  function getRerankCfg() {
    const flagRaw = rerankConfig?.enabled ?? process.env.RAG_RERANK_ENABLED;
    const disabledByFlag = flagRaw === false || /^(0|false|off|no)$/i.test(String(flagRaw ?? "").trim());
    const baseUrl = String(
      rerankConfig?.baseUrl ??
        process.env.RAG_RERANK_BASE_URL ??
        embeddingConfig?.baseUrl ??
        process.env.RAG_EMBEDDING_BASE_URL ??
        DEFAULT_EMBEDDING_BASE_URL
    )
      .trim()
      .replace(/\/+$/, "");
    const apiKey = String(
      rerankConfig?.apiKey ??
        process.env.RAG_RERANK_API_KEY ??
        embeddingConfig?.apiKey ??
        process.env.RAG_EMBEDDING_API_KEY ??
        ""
    ).trim();
    const model = String(
      rerankConfig?.model ?? process.env.RAG_RERANK_MODEL ?? DEFAULT_RERANK_MODEL
    ).trim();
    const rawMin = Number(rerankConfig?.minScore ?? process.env.RAG_MIN_RERANK_SCORE ?? MIN_RERANK_SCORE);
    const minScore = Number.isFinite(rawMin) && rawMin >= 0 && rawMin < 1 ? rawMin : MIN_RERANK_SCORE;
    return { enabled: !disabledByFlag && Boolean(apiKey && baseUrl && model), baseUrl, apiKey, model, minScore };
  }

  const queryVecLru = new Map();
  function rememberQueryVec(cacheKey, buf) {
    if (queryVecLru.size >= 200) {
      const oldest = queryVecLru.keys().next().value;
      queryVecLru.delete(oldest);
    }
    queryVecLru.set(cacheKey, buf);
  }

  const rerankLru = new Map();
  function rememberRerank(cacheKey, items) {
    if (rerankLru.size >= 100) {
      const oldest = rerankLru.keys().next().value;
      rerankLru.delete(oldest);
    }
    rerankLru.set(cacheKey, items);
  }

  const stmtGetTeamDocs = db.prepare(`SELECT asset_id, content_hash, chunk_count, version, indexed_at FROM rag_docs WHERE team_id = ?`);
  const stmtDeleteDoc = db.prepare(`DELETE FROM rag_docs WHERE team_id = ? AND asset_id = ?`);
  const stmtDeleteAssetChunks = db.prepare(`DELETE FROM rag_chunks WHERE team_id = ? AND asset_id = ?`);
  const stmtUpsertDoc = db.prepare(`
    INSERT INTO rag_docs (team_id, asset_id, slug, kind, title, description, folder, version, content_hash, chunk_count, char_count, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(team_id, asset_id) DO UPDATE SET
      slug = excluded.slug,
      kind = excluded.kind,
      title = excluded.title,
      description = excluded.description,
      folder = excluded.folder,
      version = excluded.version,
      content_hash = excluded.content_hash,
      chunk_count = excluded.chunk_count,
      char_count = excluded.char_count,
      indexed_at = excluded.indexed_at
  `);
  const stmtInsertChunk = db.prepare(`
    INSERT INTO rag_chunks (
      chunk_id, team_id, asset_id, chunk_index, section_path, title, kind, slug, folder, version,
      content, content_hash, term_freq_json, title_tokens_json, doc_len, embedding_model, embedding_blob, updated_at, asset_updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUpdateChunkVec = db.prepare(`
    UPDATE rag_chunks SET embedding_model = ?, embedding_blob = ?, updated_at = ? WHERE chunk_id = ?
  `);
  const stmtCountEmbedded = db.prepare(`
    SELECT COUNT(*) AS cnt FROM rag_chunks WHERE team_id = ? AND embedding_model = ? AND embedding_blob IS NOT NULL
  `);
  const stmtGetNeighbor = db.prepare(`
    SELECT content FROM rag_chunks WHERE team_id = ? AND asset_id = ? AND chunk_index = ?
  `);
  const stmtGetCachedVec = db.prepare(`SELECT embedding_blob FROM rag_vec_cache WHERE cache_key = ?`);
  const stmtPutCachedVec = db.prepare(`
    INSERT OR REPLACE INTO rag_vec_cache (cache_key, model, dim, embedding_blob, created_at) VALUES (?, ?, ?, ?, ?)
  `);
  const stmtInsertLog = db.prepare(`
    INSERT INTO rag_search_logs (team_id, source, query, mode, hit_count, top_score, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtPruneLogs = db.prepare(`
    DELETE FROM rag_search_logs WHERE team_id = ? AND id NOT IN (
      SELECT id FROM rag_search_logs WHERE team_id = ? ORDER BY created_at DESC LIMIT 500
    )
  `);

  function chunkEmbedText(row) {
    const folderPrefix = row.folder ? `[目录: ${row.folder}]\n` : "";
    return `${folderPrefix}${row.title || ""}\n${row.section_path || ""}\n${row.content || ""}`.trim().slice(0, 4000);
  }

  function makeVecCacheKey(model, text) {
    return sha256(`${model}\n${text}`);
  }

  async function callEmbeddingApi(texts, cfg) {
    const resp = await fetchImpl(`${cfg.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: cfg.model, input: texts }),
      signal: AbortSignal.timeout(12000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`Embedding HTTP ${resp.status}: ${txt.slice(0, 160)}`);
    }
    const json = await resp.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    const sorted = list.slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (sorted.length !== texts.length) throw new Error("Embedding response length mismatch");
    return sorted.map((item) => floatArrayToBuffer(item.embedding));
  }

  async function callRerankApi(query, documents, topN, cfg) {
    const resp = await fetchImpl(`${cfg.baseUrl}/rerank`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        query,
        documents,
        top_n: topN,
        return_documents: false,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`Rerank HTTP ${resp.status}: ${txt.slice(0, 160)}`);
    }
    const json = await resp.json();
    const list = Array.isArray(json?.results) ? json.results : Array.isArray(json?.data) ? json.data : [];
    return list
      .map((item) => ({
        index: Number(item.index),
        relevanceScore: Number(item.relevance_score ?? item.score ?? 0),
      }))
      .filter((item) => Number.isInteger(item.index) && item.index >= 0 && item.index < documents.length)
      .sort((a, b) => b.relevanceScore - a.relevanceScore);
  }

  async function embedTextsCached(texts, cfg) {
    const results = new Array(texts.length).fill(null);
    const missingIdx = [];
    const missingTexts = [];

    for (let i = 0; i < texts.length; i++) {
      const key = makeVecCacheKey(cfg.model, texts[i]);
      const mem = queryVecLru.get(key);
      if (mem) {
        results[i] = mem;
        continue;
      }
      const cached = stmtGetCachedVec.get(key);
      if (cached?.embedding_blob) {
        const buf = Buffer.from(cached.embedding_blob);
        results[i] = buf;
        continue;
      }
      missingIdx.push(i);
      missingTexts.push(texts[i]);
    }

    for (let offset = 0; offset < missingTexts.length; offset += MAX_EMBED_BATCH) {
      const batchTexts = missingTexts.slice(offset, offset + MAX_EMBED_BATCH);
      const batchIdxs = missingIdx.slice(offset, offset + MAX_EMBED_BATCH);
      const bufs = await callEmbeddingApi(batchTexts, cfg);
      const now = Date.now();
      for (let j = 0; j < bufs.length; j++) {
        const buf = bufs[j];
        const origIdx = batchIdxs[j];
        results[origIdx] = buf;
        const key = makeVecCacheKey(cfg.model, batchTexts[j]);
        stmtPutCachedVec.run(key, cfg.model, buf.byteLength / 4, buf, now);
      }
    }
    return results;
  }

  async function ensureChunkVectors(rows, cfg, maxToEmbed = MAX_CHUNKS_EMBED_PER_SEARCH) {
    const pending = rows
      .filter((r) => !(r.embedding_model === cfg.model && r.embedding_blob))
      .slice(0, maxToEmbed);
    if (!pending.length) return 0;

    const texts = pending.map((r) => chunkEmbedText(r));
    const vecs = await embedTextsCached(texts, cfg);
    const now = Date.now();
    for (let i = 0; i < pending.length; i++) {
      const buf = vecs[i];
      if (!buf) continue;
      stmtUpdateChunkVec.run(cfg.model, buf, now, pending[i].chunk_id);
      pending[i].embedding_model = cfg.model;
      pending[i].embedding_blob = buf;
    }
    return pending.length;
  }

  function computeAssetHash(asset) {
    return sha256(
      JSON.stringify([
        CHUNK_SCHEMA_VERSION,
        asset.kind || "",
        asset.slug || "",
        asset.folder || "",
        asset.title || "",
        asset.description || "",
        asset.content || "",
        asset.fileMeta?.fileName || "",
        asset.linkMeta?.url || "",
        asset.version || 1,
        Number(asset.updatedAt || asset.createdAt || 0),
      ])
    );
  }

  function syncTeam(team) {
    const cfg = getEmbeddingCfg();
    if (!team || !team.id) {
      return {
        indexedAssets: 0,
        totalChunks: 0,
        embeddedChunks: 0,
        mode: cfg.enabled ? "hybrid" : "bm25",
        embeddingConfigured: cfg.enabled,
        embeddingModel: cfg.enabled ? cfg.model : "",
        docs: {},
      };
    }
    const existingRows = stmtGetTeamDocs.all(team.id);
    const existingMap = new Map(existingRows.map((r) => [r.asset_id, r]));
    const activeAssets = (team.assets || []).filter((a) => a && !a.archived);
    const activeIds = new Set(activeAssets.map((a) => a.id));

    let changed = false;
    const now = Date.now();

    for (const oldId of existingMap.keys()) {
      if (!activeIds.has(oldId)) {
        stmtDeleteAssetChunks.run(team.id, oldId);
        stmtDeleteDoc.run(team.id, oldId);
        existingMap.delete(oldId);
        changed = true;
      }
    }

    for (const asset of activeAssets) {
      const h = computeAssetHash(asset);
      const prev = existingMap.get(asset.id);
      if (prev && prev.content_hash === h) continue;

      const chunks = chunkDocument({
        title: asset.title || "",
        description: asset.description || "",
        content:
          asset.content ||
          (asset.fileMeta?.fileName
            ? `${asset.title || ""}\n附件文件名：${asset.fileMeta.fileName}\n${asset.description || ""}`.trim()
            : ""),
        linkUrl: asset.linkMeta?.url || "",
      });

      stmtDeleteAssetChunks.run(team.id, asset.id);
      const assetFolder = String(asset.folder || "").trim();
      chunks.forEach((ch, idx) => {
        const metaText = `${assetFolder} ${asset.title || ""} ${asset.description || ""} ${ch.sectionPath || ""}`;
        const titleToks = [...new Set(tokenizeForRag(metaText))];
        const bodyToks = tokenizeForRag(`${metaText}\n${ch.content}`);
        const tf = buildTermFreq(bodyToks);
        const chunkId = `${team.id}:${asset.id}:${idx}`;
        let embModel = "";
        let embBlob = null;
        if (cfg.enabled) {
          const eText = chunkEmbedText({ folder: assetFolder, title: asset.title, section_path: ch.sectionPath, content: ch.content });
          const cached = stmtGetCachedVec.get(makeVecCacheKey(cfg.model, eText));
          if (cached?.embedding_blob) {
            embModel = cfg.model;
            embBlob = Buffer.from(cached.embedding_blob);
          }
        }
        stmtInsertChunk.run(
          chunkId,
          team.id,
          asset.id,
          idx,
          ch.sectionPath || "",
          asset.title || "",
          asset.kind || "doc",
          asset.slug || "",
          assetFolder,
          asset.version || 1,
          ch.content,
          sha256(ch.content),
          JSON.stringify(tf),
          JSON.stringify(titleToks),
          bodyToks.length,
          embModel,
          embBlob,
          now,
          Number(asset.updatedAt || asset.createdAt || now)
        );
      });

      const charCount = String(asset.content || asset.description || "").length;
      stmtUpsertDoc.run(
        team.id,
        asset.id,
        asset.slug || "",
        asset.kind || "doc",
        asset.title || "",
        asset.description || "",
        assetFolder,
        asset.version || 1,
        h,
        chunks.length,
        charCount,
        now
      );
      existingMap.set(asset.id, {
        asset_id: asset.id,
        content_hash: h,
        chunk_count: chunks.length,
        version: asset.version || 1,
        indexed_at: now,
      });
      changed = true;
    }

    const docs = {};
    let totalChunks = 0;
    for (const [aid, row] of existingMap.entries()) {
      docs[aid] = {
        chunkCount: Number(row.chunk_count || 0),
        version: Number(row.version || 1),
        indexedAt: Number(row.indexed_at || 0),
      };
      totalChunks += Number(row.chunk_count || 0);
    }
    const embeddedChunks = cfg.enabled ? Number(stmtCountEmbedded.get(team.id, cfg.model)?.cnt || 0) : 0;
    const rrCfg = getRerankCfg();

    return {
      teamId: team.id,
      totalAssets: activeAssets.length,
      indexedAssets: existingMap.size,
      totalChunks,
      embeddedChunks,
      changed,
      mode: cfg.enabled ? (rrCfg.enabled ? "hybrid+rerank" : "hybrid") : "bm25",
      embeddingConfigured: cfg.enabled,
      embeddingModel: cfg.enabled ? cfg.model : "",
      rerankConfigured: rrCfg.enabled,
      rerankModel: rrCfg.enabled ? rrCfg.model : "",
      docs,
    };
  }

  async function warmTeamVectors(team) {
    const status = syncTeam(team);
    const cfg = getEmbeddingCfg();
    if (!cfg.enabled || !team?.id) return status;
    const rows = db
      .prepare(`SELECT chunk_id, folder, title, section_path, content, embedding_model, embedding_blob FROM rag_chunks WHERE team_id = ?`)
      .all(team.id);
    try {
      await ensureChunkVectors(rows, cfg, 128);
    } catch {}
    return syncTeam(team);
  }

  function recordSearchLog(teamIds, { source = "mcp", query, mode, hitCount, topScore }) {
    const now = Date.now();
    const cleanQ = String(query || "").trim().slice(0, 160);
    if (!cleanQ) return;
    for (const tid of teamIds) {
      try {
        stmtInsertLog.run(tid, source, cleanQ, mode, hitCount, topScore, now);
        stmtPruneLogs.run(tid, tid);
      } catch {}
    }
  }

  function getTeamSearchInsights(teamId) {
    const total = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM rag_search_logs WHERE team_id = ?`).get(teamId)?.cnt || 0);
    const zeroHitRows = db
      .prepare(
        `SELECT query, COUNT(*) AS count, MAX(created_at) AS lastAt, MAX(source) AS source
         FROM rag_search_logs
         WHERE team_id = ? AND hit_count = 0
         GROUP BY query
         ORDER BY count DESC, lastAt DESC
         LIMIT 15`
      )
      .all(teamId);
    const recentRows = db
      .prepare(
        `SELECT query, source, mode, hit_count AS hitCount, top_score AS topScore, created_at AS createdAt
         FROM rag_search_logs
         WHERE team_id = ?
         ORDER BY created_at DESC
         LIMIT 15`
      )
      .all(teamId);
    return {
      teamId,
      totalSearches: total,
      zeroHitQueries: zeroHitRows.map((r) => ({
        query: r.query,
        count: Number(r.count || 1),
        lastAt: Number(r.lastAt || 0),
        source: r.source || "mcp",
      })),
      recentQueries: recentRows.map((r) => ({
        query: r.query,
        source: r.source || "mcp",
        mode: r.mode || "bm25",
        hitCount: Number(r.hitCount || 0),
        topScore: Number(r.topScore || 0),
        createdAt: Number(r.createdAt || 0),
      })),
    };
  }

  async function searchTeams(teams, { query, kinds = [], folder = "", topK = 8, source = "mcp", log = true } = {}) {
    const t0 = Date.now();
    const cfg = getEmbeddingCfg();
    const rawQuery = String(query || "").trim();
    if (!rawQuery) {
      return { query: "", mode: cfg.enabled ? "hybrid" : "bm25", totalChunksSearched: 0, tookMs: 0, hits: [] };
    }

    const teamNameMap = new Map();
    const teamIds = [];
    for (const t of teams || []) {
      if (!t || !t.id) continue;
      syncTeam(t);
      teamNameMap.set(t.id, t.name || t.id);
      teamIds.push(t.id);
    }
    if (!teamIds.length) {
      return { query: rawQuery, mode: cfg.enabled ? "hybrid" : "bm25", totalChunksSearched: 0, tookMs: Date.now() - t0, hits: [] };
    }

    const cleanKinds = Array.isArray(kinds)
      ? kinds.map((k) => String(k || "").trim()).filter(Boolean)
      : typeof kinds === "string" && kinds.trim()
      ? kinds.split(",").map((k) => k.trim()).filter(Boolean)
      : [];
    const cleanFolder = String(folder || "")
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "")
      .trim();

    const teamPh = teamIds.map(() => "?").join(",");
    const kindClause = cleanKinds.length ? ` AND kind IN (${cleanKinds.map(() => "?").join(",")})` : "";
    const folderClause = cleanFolder ? ` AND (folder = ? OR folder LIKE ?)` : "";
    const folderArgs = cleanFolder ? [cleanFolder, `${cleanFolder}/%`] : [];
    const rows = db
      .prepare(
        `SELECT chunk_id, team_id, asset_id, chunk_index, section_path, title, kind, slug, folder, version, content,
                content_hash, term_freq_json, title_tokens_json, doc_len, embedding_model, embedding_blob, asset_updated_at, updated_at
         FROM rag_chunks
         WHERE team_id IN (${teamPh})${kindClause}${folderClause}`
      )
      .all(...teamIds, ...cleanKinds, ...folderArgs);

    if (!rows.length) {
      if (log) recordSearchLog(teamIds, { source, query: rawQuery, mode: cfg.enabled ? "hybrid" : "bm25", hitCount: 0, topScore: 0 });
      return { query: rawQuery, mode: cfg.enabled ? "hybrid" : "bm25", totalChunksSearched: 0, tookMs: Date.now() - t0, hits: [] };
    }

    // 1. BM25 Keyword Scoring
    const qTokens = [...new Set(tokenizeForRag(rawQuery))];
    const qLower = rawQuery.toLowerCase();
    const qSubPhrases = qLower.split(/[\s,，。；;、?？!！]+/).filter((p) => p.length >= 2);

    const N = rows.length;
    let totalDocLen = 0;
    const rowById = new Map();
    const assetChunkTotals = new Map();
    const parsedRows = rows.map((r) => {
      totalDocLen += Number(r.doc_len || 0);
      let tf = {};
      let titleSet = new Set();
      try { tf = JSON.parse(r.term_freq_json || "{}"); } catch {}
      try { titleSet = new Set(JSON.parse(r.title_tokens_json || "[]")); } catch {}
      const enriched = { ...r, tf, titleSet };
      rowById.set(r.chunk_id, enriched);
      const ak = `${r.team_id}:${r.asset_id}`;
      assetChunkTotals.set(ak, (assetChunkTotals.get(ak) || 0) + 1);
      return enriched;
    });
    const avgdl = Math.max(1, totalDocLen / N);

    const df = Object.create(null);
    for (const qt of qTokens) {
      let c = 0;
      for (const r of parsedRows) {
        if (r.tf[qt] > 0) c++;
      }
      df[qt] = c;
    }

    const k1 = 1.5;
    const b = 0.75;
    const bm25Map = new Map();
    const matchedTermsMap = new Map();

    for (const r of parsedRows) {
      let score = 0;
      const matchedTerms = [];
      const dl = Math.max(1, Number(r.doc_len || 1));

      for (const qt of qTokens) {
        const f = Number(r.tf[qt] || 0);
        if (f <= 0) continue;
        matchedTerms.push(qt);
        const nqi = df[qt] || 0;
        const idf = Math.log((N - nqi + 0.5) / (nqi + 0.5) + 1);
        const bm25Term = idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / avgdl))));
        const titleBoost = r.titleSet.has(qt) ? 1.35 : 1.0;
        score += bm25Term * titleBoost;
      }

      const hayLower = `${r.title}\n${r.section_path}\n${r.content}`.toLowerCase();
      if (qLower.length >= 2 && hayLower.includes(qLower)) {
        score += 4.0;
        if (!matchedTerms.includes(rawQuery)) matchedTerms.unshift(rawQuery);
      } else {
        for (const ph of qSubPhrases) {
          if (hayLower.includes(ph)) {
            score += 1.6;
            if (!matchedTerms.includes(ph)) matchedTerms.push(ph);
          }
        }
      }

      if (score > 0) {
        bm25Map.set(r.chunk_id, score);
        matchedTermsMap.set(r.chunk_id, matchedTerms.slice(0, 12));
      }
    }

    const bm25RankedIds = [...bm25Map.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);

    // 2. Semantic Vector Scoring (when Embedding API is configured)
    let activeMode = "bm25";
    const vecCosMap = new Map();
    let vecRankedIds = [];

    if (cfg.enabled) {
      try {
        await ensureChunkVectors(parsedRows, cfg, MAX_CHUNKS_EMBED_PER_SEARCH);
        const qCacheKey = makeVecCacheKey(cfg.model, rawQuery);
        let qVec = queryVecLru.get(qCacheKey);
        if (!qVec) {
          const [embedded] = await embedTextsCached([rawQuery], cfg);
          qVec = embedded;
          if (qVec) rememberQueryVec(qCacheKey, qVec);
        }
        if (qVec) {
          activeMode = "hybrid";
          for (const r of parsedRows) {
            if (r.embedding_model !== cfg.model || !r.embedding_blob) continue;
            const cBuf = Buffer.isBuffer(r.embedding_blob) ? r.embedding_blob : Buffer.from(r.embedding_blob);
            const cos = cosineSimilarityFloat32(qVec, cBuf);
            if (cos >= MIN_SEMANTIC_COSINE) {
              vecCosMap.set(r.chunk_id, cos);
            }
          }
          vecRankedIds = [...vecCosMap.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
        }
      } catch (err) {
        console.error("[rag-engine] Embedding fallback to BM25:", err?.message || err);
        activeMode = "bm25_fallback";
      }
    }

    // 3. Fuse rankings (RRF for hybrid, pure BM25 otherwise) + Optional Cross-Encoder Rerank
    const limit = Math.max(1, Math.min(20, Number(topK) || 8));
    const rerankCfg = getRerankCfg();
    const recallLimit = rerankCfg.enabled ? Math.min(20, Math.max(limit * 3, 12)) : limit;
    let recallCandidates = [];

    if (activeMode === "hybrid") {
      const fused = fuseHybridRanks(bm25RankedIds, vecRankedIds, 60);
      recallCandidates = fused.slice(0, recallLimit).map(([id, rrfScore]) => {
        const hasKw = bm25Map.has(id);
        const hasSem = vecCosMap.has(id);
        const matchType = hasKw && hasSem ? "hybrid" : hasSem ? "semantic" : "keyword";
        return {
          id,
          rawScore: rrfScore,
          bm25Score: bm25Map.get(id) || 0,
          semanticScore: vecCosMap.get(id) || 0,
          rerankScore: 0,
          matchType,
        };
      });
    } else {
      recallCandidates = bm25RankedIds.slice(0, recallLimit).map((id) => ({
        id,
        rawScore: bm25Map.get(id) || 0,
        bm25Score: bm25Map.get(id) || 0,
        semanticScore: 0,
        rerankScore: 0,
        matchType: "keyword",
      }));
    }

    let reranked = false;
    let finalCandidates = recallCandidates.slice(0, limit);
    if (rerankCfg.enabled && recallCandidates.length >= 2) {
      try {
        const rrKey = sha256(
          JSON.stringify([
            rerankCfg.model,
            rawQuery,
            limit,
            recallCandidates.map((c) => {
              const row = rowById.get(c.id);
              return `${c.id}:${row?.content_hash || ""}`;
            }),
          ])
        );
        let ranked = rerankLru.get(rrKey);
        if (!ranked) {
          const docs = recallCandidates.map((c) => {
            const row = rowById.get(c.id);
            const fPrefix = row?.folder ? `[${row.folder}] ` : "";
            const secPrefix = row?.section_path ? ` | ${row.section_path}` : "";
            return `${fPrefix}${row?.title || ""}${secPrefix}\n${row?.content || ""}`.trim().slice(0, 1500);
          });
          ranked = await callRerankApi(rawQuery, docs, limit, rerankCfg);
          if (ranked.length) rememberRerank(rrKey, ranked);
        }
        if (ranked && ranked.length) {
          reranked = true;
          const kept = ranked.filter((item) => item.relevanceScore >= rerankCfg.minScore);
          finalCandidates = kept.slice(0, limit).map((item) => {
            const base = recallCandidates[item.index];
            return {
              ...base,
              rerankScore: item.relevanceScore,
              rawScore: item.relevanceScore,
            };
          });
          activeMode = activeMode === "hybrid" ? "hybrid+rerank" : `${activeMode}+rerank`;
        }
      } catch (err) {
        console.error("[rag-engine] Rerank fallback to base order:", err?.message || err);
      }
    }

    const maxScore = finalCandidates[0]?.rawScore || 1;
    const hits = finalCandidates.map((cand) => {
      const r = rowById.get(cand.id);
      const prevRow = r.chunk_index > 0 ? stmtGetNeighbor.get(r.team_id, r.asset_id, r.chunk_index - 1) : null;
      const nextRow = stmtGetNeighbor.get(r.team_id, r.asset_id, r.chunk_index + 1);
      const relScore =
        reranked && cand.rerankScore > 0
          ? Math.max(1, Math.min(100, Math.round(cand.rerankScore * 100)))
          : cand.matchType === "semantic" && cand.semanticScore > 0
          ? Math.max(1, Math.min(100, Math.round(cand.semanticScore * 100)))
          : Math.max(1, Math.min(100, Math.round((cand.rawScore / Math.max(maxScore, 1e-6)) * 100)));
      const assetUpdatedAt = Number(r.asset_updated_at || r.updated_at || 0);
      const updatedDate = assetUpdatedAt ? new Date(assetUpdatedAt).toISOString().slice(0, 10) : "";
      return {
        teamId: r.team_id,
        teamName: teamNameMap.get(r.team_id) || r.team_id,
        assetId: r.asset_id,
        slug: r.slug,
        folder: r.folder || "",
        kind: r.kind,
        title: r.title,
        version: Number(r.version || 1),
        updatedAt: assetUpdatedAt,
        updatedDate,
        sectionPath: r.section_path,
        chunkIndex: Number(r.chunk_index),
        totalChunks: assetChunkTotals.get(`${r.team_id}:${r.asset_id}`) || 1,
        score: relScore,
        semanticScore: cand.semanticScore ? Number((cand.semanticScore * 100).toFixed(1)) : 0,
        rerankScore: cand.rerankScore ? Number((cand.rerankScore * 100).toFixed(1)) : 0,
        matchType: cand.matchType,
        rawScore: Number(cand.rawScore.toFixed(4)),
        matchedTerms: matchedTermsMap.get(cand.id) || [],
        content: r.content,
        contextPrev: prevRow?.content ? String(prevRow.content).slice(-140) : "",
        contextNext: nextRow?.content ? String(nextRow.content).slice(0, 140) : "",
      };
    });

    if (log) {
      recordSearchLog(teamIds, {
        source,
        query: rawQuery,
        mode: activeMode,
        hitCount: hits.length,
        topScore: hits[0]?.score || 0,
      });
    }

    return {
      query: rawQuery,
      mode: activeMode,
      embeddingModel: cfg.enabled ? cfg.model : "",
      reranked,
      rerankModel: reranked ? rerankCfg.model : "",
      totalChunksSearched: N,
      tookMs: Date.now() - t0,
      hits,
    };
  }

  const CONFLICT_GENERIC_TOKENS = new Set([
    "纸面", "常用", "模型", "平面", "通用", "标准", "规范", "要求", "单位", "采用",
    "保持", "严格", "必须", "严禁", "不得", "不应", "建议", "统一", "左右", "以上",
    "以下", "至少", "优先", "默认", "范围", "常规", "强制", "规则", "设置", "配置",
    "尺寸", "数值", "比例", "图面", "图纸", "建筑", "设计", "空间", "区域", "要素",
    "mm", "cm", "px", "pt", "kn", "m2",
  ]);

  function isMetadataOnlyChunk(text) {
    const raw = String(text || "").trim();
    if (!raw) return true;
    // Pure YAML frontmatter retrieval header (--- 适用场景 / 检索别名 ---)
    if (/^---\s*\n[\s\S]*?\n---\s*$/.test(raw)) return true;
    // Strip frontmatter & markdown headings; skip bare title-only chunks with no rule body
    const stripped = raw
      .replace(/^---\s*\n[\s\S]*?\n---\s*/g, "")
      .replace(/^#{1,6}\s+.*$/gm, "")
      .replace(/[\s|`*_>#-]+/g, "");
    return stripped.length < 12;
  }

  function extractTypedSpecs(text) {
    const raw = String(text || "");
    const specs = [];
    const seen = new Set();

    const makeCtx = (startIdx, endIdx) => {
      // Scan backward within the same clause (stop at sentence/semicolon/newline; allow crossing at most one table pipe so column 1 subject is included)
      let left = startIdx;
      let crossedPipe = 0;
      while (left > 0 && startIdx - left < 30) {
        const ch = raw[left - 1];
        if (ch === "\n" || ch === "。" || ch === "；" || ch === ";" || ch === "！" || ch === "？") break;
        if (ch === "|") {
          crossedPipe++;
          if (crossedPipe > 1) break;
        }
        if ((ch === "，" || ch === ",") && startIdx - left >= 10) break;
        left--;
      }
      // Scan forward tightly within the same clause (stop at comma/semicolon/period/pipe/newline)
      let right = endIdx;
      while (right < raw.length && right - endIdx < 16) {
        const ch = raw[right];
        if (ch === "\n" || ch === "。" || ch === "；" || ch === ";" || ch === "|" || ch === "，" || ch === ",") break;
        right++;
      }
      const slice = raw.slice(left, right);
      const toks = tokenizeForRag(slice);
      const out = new Set();
      for (const t of toks) {
        if (t.length < 2) continue;
        if (/^\d+(?:\.\d+)?$/.test(t)) continue;
        if (CONFLICT_GENERIC_TOKENS.has(t)) continue;
        out.add(t);
      }
      return out;
    };

    const pushSpec = (spec) => {
      if (specs.length >= 36) return;
      // Keep separate occurrences of the same numeric value in different clauses so each retains its own local subject context
      if (spec.dim === "kv_param") {
        const dedupKey = `kv:${spec.key}:${spec.normVal}`;
        if (seen.has(dedupKey)) return;
        seen.add(dedupKey);
      }
      specs.push(spec);
    };

    // 1. Key-value CAD/engineering variables (e.g. PLOTTRANSPARENCYOVERRIDE = 2, WIPEOUTFRAME = 0, 90 = 0)
    const kvRe = /\b([A-Z][A-Z0-9_]{3,28}|90)\s*=\s*([A-Za-z0-9._-]{1,16})\b/g;
    let m;
    while ((m = kvRe.exec(raw)) !== null) {
      const key = m[1].toUpperCase();
      const val = m[2].toLowerCase();
      if (key === "90" && !/遮罩|组码|背景|mtext|文字/i.test(raw.slice(Math.max(0, m.index - 28), m.index + 28))) {
        continue;
      }
      pushSpec({
        dim: "kv_param",
        key,
        normVal: val,
        raw: `${key}=${m[2]}`,
        ctx: makeCtx(m.index, m.index + m[0].length),
      });
    }

    // 2. Slash-grouped numeric lists sharing one trailing unit (e.g., "0.35 / 0.18 / 0.09 mm")
    const groupUnitRe = /(?<![:\d])(\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?){1,4})\s*(mm|cm|m2|m²|㎡|m|%|kN|kn|px|pt|度|层|米|毫米)\b/gi;
    while ((m = groupUnitRe.exec(raw)) !== null) {
      const unitRaw = m[2].toLowerCase();
      const nums = m[1].split("/").map((s) => s.trim()).filter(Boolean);
      const ctx = makeCtx(m.index, m.index + m[0].length);
      for (const numStr of nums) {
        const parsed = normalizeNumericUnit(numStr, unitRaw);
        if (parsed) pushSpec({ ...parsed, ctx });
      }
    }

    // 3. Individual numeric values with architectural/engineering units (skip scale ratios like "1:1 mm")
    const unitRe = /(?<![:\d/])(\d+(?:\.\d+)?)\s*(mm|cm|m2|m²|㎡|m|%|kN|kn|px|pt|度|层|米|毫米)\b/gi;
    while ((m = unitRe.exec(raw)) !== null) {
      const before = raw.slice(Math.max(0, m.index - 6), m.index);
      if (/\d\s*:\s*$/.test(before)) continue; // skip "1:1 mm", "1:200 m"
      const parsed = normalizeNumericUnit(m[1], m[2].toLowerCase());
      if (!parsed) continue;
      pushSpec({
        ...parsed,
        ctx: makeCtx(m.index, m.index + m[0].length),
      });
    }

    return specs;
  }

  function normalizeNumericUnit(numStr, unitLower) {
    const val = Number(numStr);
    if (!Number.isFinite(val) || val <= 0) return null;
    if (unitLower === "mm" || unitLower === "毫米") {
      const dim = val < 50 ? "length_small" : "length_arch";
      return { dim, normVal: val, raw: `${numStr}mm` };
    }
    if (unitLower === "cm") {
      const mm = val * 10;
      const dim = mm < 50 ? "length_small" : "length_arch";
      return { dim, normVal: mm, raw: `${numStr}cm` };
    }
    if (unitLower === "m" || unitLower === "米") {
      const mm = Math.round(val * 1000 * 100) / 100;
      return { dim: "length_arch", normVal: mm, raw: `${numStr}m` };
    }
    if (unitLower === "m2" || unitLower === "m²" || unitLower === "㎡") {
      return { dim: "area", normVal: val, raw: `${numStr}㎡` };
    }
    if (unitLower === "%") {
      return { dim: "percent", normVal: val, raw: `${numStr}%` };
    }
    if (unitLower === "pt") {
      return { dim: "pt", normVal: val, raw: `${numStr}pt` };
    }
    if (unitLower === "px") {
      return { dim: "px", normVal: val, raw: `${numStr}px` };
    }
    if (unitLower === "kn") {
      return { dim: "force", normVal: val, raw: `${numStr}kN` };
    }
    if (unitLower === "度" || unitLower === "层") {
      return { dim: unitLower, normVal: val, raw: `${numStr}${unitLower}` };
    }
    return null;
  }

  function findSpecDivergences(targetSpecs, peerSpecs) {
    const targetDiff = [];
    const peerDiff = [];
    const seenT = new Set();
    const seenP = new Set();

    const countSharedCtx = (ctxA, ctxB) => {
      let n = 0;
      for (const tok of ctxA) {
        if (ctxB.has(tok)) {
          n++;
          if (n >= 2) return n;
        }
      }
      return n;
    };

    // Helper: check if `specs` already contains an equivalent value on the SAME local topic
    const hasSameTopicValue = (specs, dim, normVal, refCtx) =>
      specs.some(
        (s) =>
          s.dim === dim &&
          Math.abs(s.normVal - normVal) < 1e-6 &&
          countSharedCtx(s.ctx, refCtx) >= 2
      );

    let hasKvConflict = false;
    for (const ts of targetSpecs) {
      for (const ps of peerSpecs) {
        if (ts.dim !== ps.dim) continue;

        // Case 1: Exact same CAD/engineering variable name with different value (e.g. PLOTTRANSPARENCYOVERRIDE=1 vs 2)
        if (ts.dim === "kv_param") {
          if (ts.key === ps.key && ts.normVal !== ps.normVal) {
            hasKvConflict = true;
            if (!seenT.has(ts.raw)) { seenT.add(ts.raw); targetDiff.push(ts.raw); }
            if (!seenP.has(ps.raw)) { seenP.add(ps.raw); peerDiff.push(ps.raw); }
          }
          continue;
        }

        // Case 2: Same physical dimension numeric value divergence on the same local topic
        if (Math.abs(ts.normVal - ps.normVal) < 1e-6) continue;
        // Reject wild magnitude mismatches (e.g., 12mm spacing vs 320mm paper width)
        const ratio = Math.max(ts.normVal, ps.normVal) / Math.max(1e-6, Math.min(ts.normVal, ps.normVal));
        if (ratio > 4.5) continue;

        // Require local surrounding context around both values to share >= 2 specific domain tokens
        if (countSharedCtx(ts.ctx, ps.ctx) < 2) continue;

        // Skip if either value already matches identically on the SAME local topic on the other side
        // (e.g., both list 0.35 / 0.18 / 0.09 mm for three-tier lineweights)
        if (hasSameTopicValue(peerSpecs, ts.dim, ts.normVal, ts.ctx) || hasSameTopicValue(targetSpecs, ps.dim, ps.normVal, ps.ctx)) {
          continue;
        }

        if (!seenT.has(ts.raw)) { seenT.add(ts.raw); targetDiff.push(ts.raw); }
        if (!seenP.has(ps.raw)) { seenP.add(ps.raw); peerDiff.push(ps.raw); }
      }
    }

    return {
      isValueDiff: targetDiff.length > 0 && peerDiff.length > 0,
      hasKvConflict,
      targetDiff: targetDiff.slice(0, 6),
      peerDiff: peerDiff.slice(0, 6),
    };
  }

  function findAssetConflicts(teams, targetTeamId, targetAssetId, { maxPairs = 5 } = {}) {
    const teamMap = new Map();
    const teamIds = [];
    for (const t of teams || []) {
      if (!t || !t.id) continue;
      syncTeam(t);
      teamMap.set(t.id, t);
      teamIds.push(t.id);
    }
    if (!teamIds.length || !targetTeamId || !targetAssetId) {
      return { targetAssetId, checkedChunks: 0, conflicts: [] };
    }

    const teamPh = teamIds.map(() => "?").join(",");
    // Include skills too so conflicts between Skills and Public Standard Library norms are caught
    const allRows = db
      .prepare(
        `SELECT chunk_id, team_id, asset_id, chunk_index, section_path, title, kind, slug, folder, version, content,
                term_freq_json, embedding_model, embedding_blob, asset_updated_at, updated_at
         FROM rag_chunks
         WHERE team_id IN (${teamPh})`
      )
      .all(...teamIds);

    const targetRows = [];
    const peerRows = [];
    for (const r of allRows) {
      if (isMetadataOnlyChunk(r.content)) continue;
      let tf = {};
      try { tf = JSON.parse(r.term_freq_json || "{}"); } catch {}
      const tokenSet = new Set(Object.keys(tf));
      const enriched = {
        ...r,
        tokenSet,
        typedSpecs: extractTypedSpecs(r.content),
      };
      if (r.team_id === targetTeamId && r.asset_id === targetAssetId) {
        targetRows.push(enriched);
      } else {
        peerRows.push(enriched);
      }
    }

    if (!targetRows.length || !peerRows.length) {
      return { targetAssetId, checkedChunks: targetRows.length, conflicts: [] };
    }

    // Prioritize chunks containing numeric/variable specs, tables, or normative rules (up to 8 chunks)
    const prioritizedTargets = targetRows
      .slice()
      .sort((a, b) => {
        const scoreChunk = (row) =>
          row.typedSpecs.length * 3 +
          (/\|/.test(row.content) ? 2 : 0) +
          (/不得|不应|必须|严禁|建议|线宽|图层|柱距|净宽|间距|限值/.test(row.content) ? 2 : 0);
        return scoreChunk(b) - scoreChunk(a);
      })
      .slice(0, 8);

    const bestByPeerAsset = new Map();
    for (const tc of prioritizedTargets) {
      const tBuf = tc.embedding_blob ? (Buffer.isBuffer(tc.embedding_blob) ? tc.embedding_blob : Buffer.from(tc.embedding_blob)) : null;
      for (const pc of peerRows) {
        let overlapCount = 0;
        for (const tok of tc.tokenSet) {
          if (pc.tokenSet.has(tok)) overlapCount++;
        }
        const minSize = Math.max(1, Math.min(tc.tokenSet.size, pc.tokenSet.size));
        const tokSim = overlapCount / minSize;

        let cosSim = 0;
        let hasVec = false;
        if (tBuf && pc.embedding_blob && tc.embedding_model && tc.embedding_model === pc.embedding_model) {
          const pBuf = Buffer.isBuffer(pc.embedding_blob) ? pc.embedding_blob : Buffer.from(pc.embedding_blob);
          cosSim = cosineSimilarityFloat32(tBuf, pBuf);
          hasVec = true;
        }

        const sim = hasVec ? 0.65 * cosSim + 0.35 * tokSim : tokSim;
        const div = findSpecDivergences(tc.typedSpecs, pc.typedSpecs);

        // High-precision gating:
        // 1. Exact CAD/engineering KV conflict (e.g., PLOTTRANSPARENCYOVERRIDE=1 vs 2) passes even at moderate sim
        // 2. Context-aligned same-dimension numeric divergence requires genuine topic similarity
        // 3. Topic overlap without value divergence requires very high lexical + semantic overlap (near-duplicate)
        let matched = false;
        if (div.hasKvConflict) {
          matched = hasVec ? sim >= 0.36 : tokSim >= 0.10;
        } else if (div.isValueDiff) {
          matched = hasVec ? (sim >= 0.54 && tokSim >= 0.14) : tokSim >= 0.24;
        } else {
          matched = hasVec ? (cosSim >= 0.84 && tokSim >= 0.42) : tokSim >= 0.55;
        }
        if (!matched) continue;

        const rankScore = sim + (div.hasKvConflict ? 0.45 : div.isValueDiff ? 0.28 : 0);

        const peerKey = `${pc.team_id}:${pc.asset_id}`;
        const prev = bestByPeerAsset.get(peerKey);
        if (!prev || rankScore > prev.rankScore) {
          const peerTeam = teamMap.get(pc.team_id);
          const peerUpdatedAt = Number(pc.asset_updated_at || pc.updated_at || 0);
          bestByPeerAsset.set(peerKey, {
            rankScore,
            peerTeamId: pc.team_id,
            peerTeamName: peerTeam?.name || pc.team_id,
            peerSourceLayer: peerTeam?.isStandardLibrary ? "standard_library" : "design_space",
            peerAssetId: pc.asset_id,
            peerTitle: pc.title,
            peerFolder: pc.folder || "",
            peerVersion: Number(pc.version || 1),
            peerUpdatedDate: peerUpdatedAt ? new Date(peerUpdatedAt).toISOString().slice(0, 10) : "",
            similarity: Math.min(100, Math.round(sim * 100)),
            divergenceType: div.isValueDiff ? "value_diff" : "topic_overlap",
            targetSection: tc.section_path || "",
            targetExcerpt: String(tc.content || "").slice(0, 220),
            peerSection: pc.section_path || "",
            peerExcerpt: String(pc.content || "").slice(0, 220),
            targetValues: div.targetDiff,
            peerValues: div.peerDiff,
          });
        }
      }
    }

    const conflicts = [...bestByPeerAsset.values()]
      .sort((a, b) => b.rankScore - a.rankScore)
      .slice(0, Math.max(1, Math.min(10, Number(maxPairs) || 5)))
      .map(({ rankScore: _drop, ...item }) => item);

    return {
      targetAssetId,
      checkedChunks: prioritizedTargets.length,
      conflicts,
    };
  }

  function projectVectorsTo2D(vectors) {
    const n = vectors.length;
    if (n === 0) return [];
    if (n === 1) return [{ x: 0.5, y: 0.5 }];
    const dim = vectors[0].length;

    // Mean-center the N x D matrix
    const mean = new Float64Array(dim);
    for (let i = 0; i < n; i++) {
      const v = vectors[i];
      for (let d = 0; d < dim; d++) mean[d] += v[d];
    }
    for (let d = 0; d < dim; d++) mean[d] /= n;

    const centered = vectors.map((v) => {
      const c = new Float64Array(dim);
      for (let d = 0; d < dim; d++) c[d] = v[d] - mean[d];
      return c;
    });

    // Deterministic power iteration for top-2 principal components (O(N * D) per iter, zero D*D matrix!)
    const powerIter = (orthoVec = null) => {
      const w = new Float64Array(dim);
      for (let d = 0; d < dim; d++) {
        w[d] = Math.sin((d + 1) * (orthoVec ? 2.17 : 1.13)) + 0.5;
      }
      const normalize = (vec) => {
        if (orthoVec) {
          let dot = 0;
          for (let d = 0; d < dim; d++) dot += vec[d] * orthoVec[d];
          for (let d = 0; d < dim; d++) vec[d] -= dot * orthoVec[d];
        }
        let norm = 0;
        for (let d = 0; d < dim; d++) norm += vec[d] * vec[d];
        norm = Math.sqrt(norm);
        if (norm > 1e-12) {
          for (let d = 0; d < dim; d++) vec[d] /= norm;
        }
        return norm;
      };
      normalize(w);
      const next = new Float64Array(dim);
      for (let iter = 0; iter < 18; iter++) {
        next.fill(0);
        for (let i = 0; i < n; i++) {
          const row = centered[i];
          let proj = 0;
          for (let d = 0; d < dim; d++) proj += row[d] * w[d];
          for (let d = 0; d < dim; d++) next[d] += proj * row[d];
        }
        if (normalize(next) <= 1e-12) break;
        w.set(next);
      }
      return w;
    };

    const pc1 = powerIter(null);
    const pc2 = powerIter(pc1);

    const rawCoords = centered.map((row) => {
      let x = 0;
      let y = 0;
      for (let d = 0; d < dim; d++) {
        x += row[d] * pc1[d];
        y += row[d] * pc2[d];
      }
      return { x, y };
    });

    const normalizeCoords = (coords) => {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of coords) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      const spanX = maxX - minX;
      const spanY = maxY - minY;
      return {
        minX,
        minY,
        spanX,
        spanY,
        points: coords.map((p, idx) => ({
          x: spanX > 1e-9 ? 0.08 + ((p.x - minX) / spanX) * 0.84 : 0.2 + ((idx % 5) * 0.15),
          y: spanY > 1e-9 ? 0.1 + ((p.y - minY) / spanY) * 0.8 : 0.25 + (Math.floor(idx / 5) * 0.15) % 0.5,
        })),
      };
    };

    const norm = normalizeCoords(rawCoords);
    return {
      points: norm.points,
      projectExtra(vec) {
        let rx = 0;
        let ry = 0;
        for (let d = 0; d < dim; d++) {
          const cd = vec[d] - mean[d];
          rx += cd * pc1[d];
          ry += cd * pc2[d];
        }
        const nx = norm.spanX > 1e-9 ? 0.08 + ((rx - norm.minX) / norm.spanX) * 0.84 : 0.5;
        const ny = norm.spanY > 1e-9 ? 0.1 + ((ry - norm.minY) / norm.spanY) * 0.8 : 0.5;
        return {
          x: Math.max(0.05, Math.min(0.95, nx)),
          y: Math.max(0.07, Math.min(0.93, ny)),
        };
      },
    };
  }

  function projectLexicalMds2D(rows) {
    const n = rows.length;
    if (n === 0) return [];
    if (n === 1) return [{ x: 0.5, y: 0.5 }];
    const tokenSets = rows.map((r) => {
      try {
        return new Set(Object.keys(JSON.parse(r.term_freq_json || "{}")));
      } catch {
        return new Set();
      }
    });
    // Build compact N-dim similarity profile vectors and feed into 2D PCA
    const vecs = [];
    for (let i = 0; i < n; i++) {
      const v = new Float64Array(n);
      const si = tokenSets[i];
      for (let j = 0; j < n; j++) {
        if (i === j) { v[j] = 1; continue; }
        const sj = tokenSets[j];
        let inter = 0;
        for (const t of si) if (sj.has(t)) inter++;
        const union = si.size + sj.size - inter;
        v[j] = union > 0 ? inter / union : 0;
      }
      vecs.push(v);
    }
    return projectVectorsTo2D(vecs).points;
  }

  async function getTeamVectorMap(team, { maxPoints = 260, includeBlindSpots = true } = {}) {
    const cfg = getEmbeddingCfg();
    if (!team || !team.id) {
      return { teamId: "", mode: "empty", embeddingModel: "", totalChunks: 0, embeddedChunks: 0, points: [], blindSpots: [], groups: [] };
    }
    syncTeam(team);
    const limit = Math.max(10, Math.min(400, Number(maxPoints) || 260));
    const rows = db
      .prepare(
        `SELECT chunk_id, team_id, asset_id, chunk_index, section_path, title, kind, slug, folder, version, content,
                term_freq_json, embedding_model, embedding_blob
         FROM rag_chunks
         WHERE team_id = ? AND kind NOT IN ('skill', 'workflow')
         ORDER BY asset_id, chunk_index
         LIMIT ?`
      )
      .all(team.id, limit);

    if (!rows.length) {
      return {
        teamId: team.id,
        mode: "empty",
        embeddingModel: cfg.enabled ? cfg.model : "",
        totalChunks: 0,
        embeddedChunks: 0,
        points: [],
        blindSpots: [],
        groups: [],
      };
    }

    if (cfg.enabled) {
      try {
        await ensureChunkVectors(rows, cfg, 48);
      } catch {}
    }

    const vecRows = rows.filter((r) => cfg.enabled && r.embedding_model === cfg.model && r.embedding_blob);
    let coords = [];
    let projectExtra = null;
    let mode = "lexical_mds_2d";

    if (vecRows.length >= 2 && vecRows.length === rows.length) {
      const floatVecs = rows.map((r) => {
        const b = Buffer.isBuffer(r.embedding_blob) ? r.embedding_blob : Buffer.from(r.embedding_blob);
        return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
      });
      const proj = projectVectorsTo2D(floatVecs);
      coords = proj.points;
      projectExtra = proj.projectExtra;
      mode = "pca_2d";
    } else if (vecRows.length >= 2) {
      // Partial vectors: project vectorized chunks via PCA and place unvectorized ones near center
      const floatVecs = vecRows.map((r) => {
        const b = Buffer.isBuffer(r.embedding_blob) ? r.embedding_blob : Buffer.from(r.embedding_blob);
        return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
      });
      const proj = projectVectorsTo2D(floatVecs);
      projectExtra = proj.projectExtra;
      const vecCoordMap = new Map(vecRows.map((r, i) => [r.chunk_id, proj.points[i]]));
      coords = rows.map((r, i) => vecCoordMap.get(r.chunk_id) || { x: 0.45 + ((i % 4) * 0.03), y: 0.45 + ((Math.floor(i / 4) % 4) * 0.03) });
      mode = "pca_2d";
    } else {
      coords = projectLexicalMds2D(rows);
      mode = "lexical_mds_2d";
    }

    // Group by top-level folder (or document title when in root) for calm visual legend
    const groupCounts = new Map();
    const points = rows.map((r, idx) => {
      const topFolder = r.folder ? String(r.folder).split("/")[0] : "";
      const groupKey = topFolder || r.title || "根目录";
      groupCounts.set(groupKey, (groupCounts.get(groupKey) || 0) + 1);
      const c = coords[idx] || { x: 0.5, y: 0.5 };
      return {
        chunkId: r.chunk_id,
        assetId: r.asset_id,
        chunkIndex: Number(r.chunk_index || 0),
        title: r.title || "",
        folder: r.folder || "",
        sectionPath: r.section_path || "",
        version: Number(r.version || 1),
        excerpt: String(r.content || "").replace(/\s+/g, " ").trim().slice(0, 140),
        groupKey,
        x: Number(c.x.toFixed(4)),
        y: Number(c.y.toFixed(4)),
        hasVector: Boolean(cfg.enabled && r.embedding_model === cfg.model && r.embedding_blob),
      };
    });

    const groups = [...groupCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([key, count]) => ({ key, count }));

    // Optional: project top zero-hit blind-spot queries onto the exact same 2D PCA basis
    const blindSpots = [];
    if (includeBlindSpots && projectExtra && cfg.enabled) {
      const zeroRows = db
        .prepare(
          `SELECT query, COUNT(*) AS count
           FROM rag_search_logs
           WHERE team_id = ? AND hit_count = 0
           GROUP BY query
           ORDER BY count DESC, MAX(created_at) DESC
           LIMIT 6`
        )
        .all(team.id);
      if (zeroRows.length) {
        try {
          const qVecs = await embedTextsCached(zeroRows.map((z) => z.query), cfg);
          for (let i = 0; i < zeroRows.length; i++) {
            const vb = qVecs[i];
            if (!vb) continue;
            const f32 = new Float32Array(vb.buffer, vb.byteOffset, vb.byteLength / 4);
            const pt = projectExtra(f32);
            blindSpots.push({
              query: zeroRows[i].query,
              count: Number(zeroRows[i].count || 1),
              x: Number(pt.x.toFixed(4)),
              y: Number(pt.y.toFixed(4)),
            });
          }
        } catch {}
      }
    }

    return {
      teamId: team.id,
      mode,
      embeddingModel: cfg.enabled ? cfg.model : "",
      totalChunks: rows.length,
      embeddedChunks: vecRows.length,
      points,
      blindSpots,
      groups,
    };
  }

  function close() {
    try { db.close(); } catch {}
  }

  return {
    syncTeam,
    warmTeamVectors,
    searchTeams,
    findAssetConflicts,
    getTeamVectorMap,
    getTeamSearchInsights,
    close,
    dbPath,
  };
}
