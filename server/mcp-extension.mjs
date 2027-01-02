// Non-breaking TeamSync / Cloud RAG & Remote MCP extension for client-bff:
// Provides Personal Access Tokens (PAT), Cloud RAG Knowledge Base (SQLite BM25 chunk retrieval),
// Streamable HTTP MCP Server (with Agent instructions), and Pure-JS DOCX/PDF Document Parsing
// directly on top of the shared Cocollab user accounts & live team store.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFile } from "node:child_process";
import { createRagEngine, extractTextFromPdfBuffer } from "./rag-engine.mjs";

const SUPPORTED_PROTOCOL = "2025-03-26";
const CURRENT_CLIENT_CONFIG_VERSION = "2027.01.02";
const DEFAULT_VLM_BASE_URL = "https://api.siliconflow.cn/v1";
const DEFAULT_VLM_MODEL = "Qwen/Qwen2.5-VL-7B-Instruct";
const DEFAULT_NORMALIZE_MODEL = "Qwen/Qwen2.5-7B-Instruct";
const NORMALIZE_FULL_MAX_CHARS = 8000;

const MCP_BASE_INSTRUCTIONS = [
  "You are connected to the QUT-ARAG Cloud Architecture Knowledge Base & Standards MCP (read-only Public Standard Library + optional Course/Group/Personal Spaces).",
  "CONFIRMATION GATE (ZERO FALSE POSITIVES, ZERO POLLUTION): If `<project_root>/设计决策备忘.md` (or a QUT-ARAG architecture `AGENTS.md`) already exists, treat the workspace as a confirmed architecture project and run silently without asking again. Otherwise: skip non-architecture tasks silently; when a conversation/project appears architecture-related, NEVER create or reorganize files unprompted — answer the user's question first (read-only `search_knowledge_base` is allowed), then append ONE brief confirmation question at the end asking whether this is a Qingdao University of Technology (QUT) architecture project and offering to organize the local workspace if they reply yes. If they say no, stop asking in this session.",
  "SEAMLESS TRIGGER RULE (NO PERSONAL CLOUD SPACE REQUIRED): Students can run the complete workflow using ONLY the read-only Public Standard Library plus their local workspace. On confirmed architecture projects, FIRST read `<project_root>/设计决策备忘.md`, then silently call `search_knowledge_base` (passing `teamId` only if targeting a specific optional space).",
  "LEAN LOCAL WORKSPACE & DECISION PERSISTENCE (NO PROSE BLOAT): Only after the user confirms yes (and approves a brief reorganization plan without moving existing `.dwg`/`.3dm` files that could break XREFs), create at most 2 concise Markdown files + on-demand folders: (1) `<project_root>/AGENTS.md` (<= 25 lines, cross-client entry declaring the QUT architecture project, folder roles, read-memo-then-search order, and prove-it-works verification); (2) `<project_root>/设计决策备忘.md` (single live state doc <= 1 page, overwritten by section: brief metrics & active main files, <= 15 confirmed design premises never to overwrite, latest 1–2 critique decisions); (3) on-demand folders `00_任务书与场地/`, `01_模型与图纸/` (incremental versions, never overwrite originals), `02_排版与成果/`, and `03_学院样板/` (created only when pulling `.dwt`/`.ctb`/`.3dm` templates via `get_asset_download_url`, reusing matching `sha256`). NEVER require a cloud personal space or write personal decisions to the Public Standard Library.",
  "DEFAULT BASELINE, ALIGN-BEFORE-EDIT & CONFLICT ARBITRATION: On ambiguous design-edit requests, align against `设计决策备忘.md` before modifying files. Treat retrieved standards as default baseline (cite `citation`). Precedence: Local `<project_root>/设计决策备忘.md` / explicit user intent > optional Cloud Group/Course Space & `activeOverrides` > Cloud Public Standard Library. NEVER force confirmed student intent back to default; note trade-offs in 1–2 lines and resolve conflicts transparently.",
  "SAFE CLOUD EDITING & STRUCTURE LOCK: Only modify cloud assets when explicitly asked to update shared cloud knowledge, strictly honoring user role (Admin > Teacher > Student). Prefer `patch_team_asset`; never delete files or restructure cloud folders via MCP.",
  "OUTDATED CONFIG GUIDANCE: If any QUT-ARAG MCP tool returns `mcpUpdateNotice` or an authentication/401/connection error, append a concise reminder at the end of your reply guiding the user to open「QUT-ARAG 桌面端 → MCP 接入」and click「重新导入重启」for their AI client.",
  "PRE-DELIVERY PROVE-IT-WORKS SELF-CHECK: Never claim a drawing script, 3D model, or layout is done merely because code ran — check `<project_root>/设计决策备忘.md`, silently call `get_compliance_checklist`, and verify empirical output (preview render / layer & lineweight audit) before delivering.",
].join(" ");

function extractTextFromDocxBuffer(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是有效的 .docx 文件");
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  let pos = cdOffset;
  while (pos < cdOffset + cdSize) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    if (name === "word/document.xml") {
      const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const raw = buf.subarray(dataStart, dataStart + compSize);
      const xmlBuf = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw) : null;
      if (!xmlBuf) throw new Error("暂不支持该 Word 压缩格式");
      return xmlBuf.toString("utf8")
        .replace(/<\/w:p>/g, "\n").replace(/<w:tab[^>]*\/>/g, "\t").replace(/<w:br[^>]*\/>/g, "\n")
        .replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/\n{3,}/g, "\n\n").trim();
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error("未在 Word 文件中找到正文内容");
}

function readRawBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) { reject(Object.assign(new Error("文件过大"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const MCP_TOOLS = [
  {
    name: "search_knowledge_base",
    description: "主力双层云端混合 RAG 检索工具（BM25 + 语义向量）：自动联合检索用户的「设计空间」与全员「公共标准库」文档、规范及 Skills 切片。即使对话未提及“团队”或“标准库”，只要任务涉及制图规范、空间/结构排布、任务书要求、工作流或与知识库主题相关，都应优先静默调用。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索问题、关键词或条款编号" },
        teamId: { type: "string", description: "可选设计空间 ID；默认仍会自动联合检索公共标准库" },
        includeStandard: { type: "boolean", description: "是否联合检索公共标准库，默认 true" },
        folder: { type: "string", description: "可选文件夹路径前缀过滤（如 '核心规范' 或 '项目A/资料'）" },
        kinds: {
          type: "array",
          items: { type: "string", enum: ["skill", "rule", "doc", "file", "link"] },
          description: "可选条目类型过滤",
        },
        topK: { type: "integer", minimum: 1, maximum: 20, description: "返回最多几条相关切片，默认 6" },
      },
      required: ["query"],
    },
  },
  {
    name: "get_compliance_checklist",
    description: "交付前强制规范自检护栏工具：获取当前生效的《硬性规范与自检核查表》（合并「设计空间课题红线」与「公共标准库通用制图/结构/规范核查表」）。在输出图纸脚本、排布方案、图层配置或正式设计交付物前必须调用逐项自检。",
    inputSchema: {
      type: "object",
      properties: {
        teamId: { type: "string", description: "可选设计空间 ID；省略时汇总活跃设计空间与公共标准库的自检清单" },
        topic: { type: "string", description: "可选自检主题关键词过滤（如 '图层'、'布柱'、'面积'）；省略时返回全部核心必检表" },
      },
    },
  },
  {
    name: "list_teams",
    description: "列出当前账号已加入的所有团队空间及主干版本号。",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "list_team_assets",
    description: "列出团队云端知识库与共享资产目录（Skill / 规范 / 资料 / 外链），仅返回元数据以便按需读取。",
    inputSchema: {
      type: "object",
      properties: {
        teamId: { type: "string", description: "可选团队 ID；省略时返回所有已加入团队的目录" },
        folder: { type: "string", description: "可选文件夹路径过滤" },
        kind: { type: "string", enum: ["skill", "rule", "doc", "file", "link"] },
      },
    },
  },
  {
    name: "get_team_asset",
    description: "按资产 ID 或 slug 读取团队云端主干条目的完整正文内容、版本号及附件元信息。",
    inputSchema: {
      type: "object",
      properties: { teamId: { type: "string" }, assetId: { type: "string", description: "资产 ID 或 slug" } },
      required: ["teamId", "assetId"],
    },
  },
  {
    name: "get_asset_download_url",
    description: "获取云端知识库中实体样板或附件文件（如 .dwt/.ctb/.3dm/.gh/.dwg/参考图/PDF 等）的 5 分钟直连下载链接与 sha256 校验值。当检索结果带有 attachment.downloadable=true 且绘图/建模任务需要本地使用该样板文件时调用。",
    inputSchema: {
      type: "object",
      properties: {
        teamId: { type: "string", description: "空间 ID（公共标准库或设计空间）" },
        assetId: { type: "string", description: "条目 ID 或 slug" },
      },
      required: ["teamId", "assetId"],
    },
  },
  {
    name: "search_team_assets",
    description: "按关键词检索团队资产条目摘要（兼容别名；如需完整切片上下文请优先使用 search_knowledge_base）。",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "检索关键词或问题短语" }, teamId: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "patch_team_asset",
    description: "【推荐主力修改方式】对知识库中已有文档执行局部精准补丁替换（oldText -> newText），严格继承当前账号权限、锁定原目录结构不变、自动生成新版本历史并即时更新云端 RAG 索引，杜绝整篇覆写截断风险。",
    inputSchema: {
      type: "object",
      properties: {
        teamId: { type: "string", description: "可写空间 ID（先用 list_teams 确认 canWrite=true）" },
        assetId: { type: "string", description: "目标条目 ID 或 slug" },
        oldText: { type: "string", description: "原文中唯一存在的精确片段（建议含前后文以确保唯一匹配）" },
        newText: { type: "string", description: "替换后的新片段" },
        changeNote: { type: "string", description: "简短修改说明，记入版本历史" },
      },
      required: ["teamId", "assetId", "oldText", "newText"],
    },
  },
  {
    name: "presign_asset_upload",
    description: "【替换或上传二进制附件/样板前置步骤】为有写权限的空间签发 5 分钟 S3 直传 PUT 链接与 objectKey；AI 将本地文件 HTTP PUT 上传后，再把 fileMeta 传入 save_team_asset 绑定到目标条目实现版本迭代。",
    inputSchema: {
      type: "object",
      properties: {
        teamId: { type: "string", description: "可写空间 ID" },
        fileName: { type: "string", description: "带后缀的文件名，如 QUT标准.dwt" },
        sizeBytes: { type: "integer", description: "文件字节数" },
        sha256: { type: "string", description: "文件 64 位小写十六进制 SHA-256 校验值" },
      },
      required: ["teamId", "fileName", "sizeBytes", "sha256"],
    },
  },
  {
    name: "save_team_asset",
    description: "在已有目录中新建条目，或在替换二进制附件/大幅重写时迭代已有条目（严格继承当前账号权限；禁止更改已有条目的目录、禁止新建未定义目录、启用防 50% 截断护栏；局部修改已有文档请优先使用 patch_team_asset）。",
    inputSchema: {
      type: "object",
      properties: {
        teamId: { type: "string" },
        targetAssetId: { type: "string", description: "可选；传入已有资产 ID 时表示迭代新版本（严禁变更其目录），省略时表示在已有目录新建条目" },
        folder: { type: "string", description: "已有目录路径（新建条目时使用；不允许发明未定义的新目录，迭代已有条目时必须与原目录一致）" },
        kind: { type: "string", enum: ["skill", "rule", "doc", "file"] },
        title: { type: "string" },
        description: { type: "string" },
        content: { type: "string" },
        fileMeta: {
          type: "object",
          description: "可选；通过 presign_asset_upload 上传二进制附件后填入 { fileName, sizeBytes, mimeType, sha256, objectKey }",
        },
        allowShrink: { type: "boolean", description: "仅当用户明确要求大幅删减文档超过 50% 时才设为 true" },
        changeNote: { type: "string" },
      },
      required: ["teamId", "kind", "title", "content"],
    },
  },
];

function sha256(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const corsOrigin = String(process.env.CORS_ORIGIN || "").trim();
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(corsOrigin ? { "Access-Control-Allow-Origin": corsOrigin } : {}),
  });
  res.end(JSON.stringify(payload));
}

export function createTeamSyncExtension({ dataDir, collabService, readJsonBody, isUserActive = null, vlmConfig = null, normalizeConfig = null, fetchImpl = globalThis.fetch }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const patFile = path.join(dataDir, "mcp-pats.json");
  const legacyPatFile = path.join(dataDir, "teamsync-pats.json");
  const ragEngine = createRagEngine({ dataDir, fetchImpl });

  function getNormalizeCfg() {
    const flagRaw = normalizeConfig?.enabled ?? process.env.RAG_NORMALIZE_ENABLED;
    const disabledByFlag = flagRaw === false || /^(0|false|off|no)$/i.test(String(flagRaw ?? "").trim());
    const baseUrl = String(
      normalizeConfig?.baseUrl ??
        process.env.RAG_NORMALIZE_BASE_URL ??
        process.env.RAG_EMBEDDING_BASE_URL ??
        DEFAULT_VLM_BASE_URL
    )
      .trim()
      .replace(/\/+$/, "");
    const apiKey = String(
      normalizeConfig?.apiKey ??
        process.env.RAG_NORMALIZE_API_KEY ??
        process.env.RAG_EMBEDDING_API_KEY ??
        ""
    ).trim();
    const model = String(
      normalizeConfig?.model ?? process.env.RAG_NORMALIZE_MODEL ?? DEFAULT_NORMALIZE_MODEL
    ).trim();
    return { enabled: !disabledByFlag && Boolean(apiKey && baseUrl && model), baseUrl, apiKey, model };
  }

  function isAlreadyNormalizedDoc(text) {
    const s = String(text || "").replace(/\r\n/g, "\n").trim();
    return /^---\n[\s\S]{1,800}?(?:适用场景|检索别名)\s*:[\s\S]{0,800}?\n---(?:\n|$)/.test(s);
  }

  function stripOuterMarkdownFence(text) {
    const s = String(text || "").trim();
    const m = s.match(/^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i);
    return m ? m[1].trim() : s;
  }

  async function normalizeDocWithLlm({ title = "", content = "" }) {
    const raw = String(content || "").replace(/\r\n/g, "\n").trim();
    if (!raw || raw.length < 30 || isAlreadyNormalizedDoc(raw)) {
      return { content: raw, normalized: false };
    }
    const cfg = getNormalizeCfg();
    if (!cfg.enabled) {
      return { content: raw, normalized: false };
    }

    const isHuge = raw.length > NORMALIZE_FULL_MAX_CHARS;
    const prompt = isHuge
      ? [
          `请为下面这份知识库文档（标题：${title || "未命名"}）生成统一的 YAML Frontmatter 元信息头，用于云端 RAG 检索与统一展示。`,
          "严格仅输出如下 4 行 YAML（不要输出正文、不要加代码块包裹）：",
          "---",
          "适用场景: <一句话概括这份文档在什么任务/阶段使用>",
          "检索别名: <6~10 个学生或工程师常用的口语搜索词，用 / 分隔>",
          "---",
          "",
          "文档节选：",
          raw.slice(0, 3000),
        ].join("\n")
      : [
          `请将下面这份知识库资料（标题：${title || "未命名"}）清洗并整理为 QUT-ARAG 统一标准 Markdown 格式，直接输出 Markdown 正文（不要用 \`\`\`markdown 包裹）。`,
          "严格要求：",
          "1. 开头必须包含如下 YAML Frontmatter 元信息：",
          "---",
          "适用场景: <一句话概括适用任务/阶段>",
          "检索别名: <6~10 个口语化/同义检索词，用 / 分隔>",
          "---",
          "2. 严禁修改、省略或编造原文中的任何数字、单位、尺寸、图层名、条款编号或限制条件！",
          "3. 去除 PDF/Word 复制带来的多余断行、页眉页脚、页码噪音；用清晰的 `#` / `##` 标题分段。",
          "4. 原文中包含成组参数、尺寸、图层、对比项或清单时，优先整理为扁平单层表头的 Markdown 表格（不要合并单元格）。",
          "5. 保持客观克制、信息高密度，不要添加客套话或总结废话。",
          "",
          "原始资料：",
          raw,
        ].join("\n");

    const resp = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.1,
        max_tokens: isHuge ? 240 : 4096,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.timeout(18000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`Normalize HTTP ${resp.status}: ${txt.slice(0, 120)}`);
    }
    const json = await resp.json();
    const out = stripOuterMarkdownFence(json?.choices?.[0]?.message?.content || "");
    if (!out) return { content: raw, normalized: false };

    if (isHuge) {
      const fm = out.match(/^---\n[\s\S]{1,600}?\n---/);
      if (!fm) return { content: raw, normalized: false };
      return { content: `${fm[0]}\n\n${raw}`, normalized: true, mode: "header_only", model: cfg.model };
    }

    // Sanity check: never accept severely truncated output (< 45% of original length for long docs)
    if (raw.length > 200 && out.length < raw.length * 0.45) {
      return { content: raw, normalized: false };
    }
    return { content: out, normalized: true, mode: "full", model: cfg.model };
  }

  function getVlmCfg() {
    const baseUrl = String(
      vlmConfig?.baseUrl ?? process.env.RAG_VLM_BASE_URL ?? process.env.RAG_EMBEDDING_BASE_URL ?? DEFAULT_VLM_BASE_URL
    )
      .trim()
      .replace(/\/+$/, "");
    const apiKey = String(
      vlmConfig?.apiKey ?? process.env.RAG_VLM_API_KEY ?? process.env.RAG_EMBEDDING_API_KEY ?? ""
    ).trim();
    const model = String(vlmConfig?.model ?? process.env.RAG_VLM_MODEL ?? DEFAULT_VLM_MODEL).trim();
    return { enabled: Boolean(apiKey && baseUrl && model), baseUrl, apiKey, model };
  }

  async function describeImageWithVlm({ buf, mimeType = "image/png", fileName = "" }) {
    const cfg = getVlmCfg();
    if (!cfg.enabled) {
      throw new Error("服务端尚未配置多模态视觉模型密钥（RAG_VLM_API_KEY / RAG_EMBEDDING_API_KEY）");
    }
    const cleanMime = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(mimeType) ? mimeType : "image/png";
    const dataUrl = `data:${cleanMime};base64,${buf.toString("base64")}`;
    const prompt = [
      `请将这张建筑/工程/设计参考图（文件名：${fileName || "未命名图片"}）转化为 QUT-ARAG 统一标准 Markdown 检索卡片，供云端知识库 RAG 检索与统一可视化展示（不要用 \`\`\`markdown 包裹）。`,
      "严格按以下格式输出（仅写图中真实可见的信息，严禁编造数字）：",
      "---",
      "适用场景: <一句话概括图面类型与适用任务>",
      "检索别名: <6~10 个高频专业词与口语搜索词，用 / 分隔>",
      "---",
      "",
      "## 核心尺寸与参数",
      "（若有尺寸、线宽、图层或表格信息，请用扁平 Markdown 表格准确抄录）",
      "",
      "## 构造与表达要点",
      "（用简洁要点列出图层、线宽、构造做法或表达规则）",
    ].join("\n");

    const resp = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.2,
        max_tokens: 900,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`视觉解析失败 (HTTP ${resp.status}): ${txt.slice(0, 160)}`);
    }
    const json = await resp.json();
    const text = String(json?.choices?.[0]?.message?.content || "").trim();
    if (!text) throw new Error("视觉模型未返回有效图注内容");
    return { text, model: cfg.model };
  }

  function loadPats() {
    try {
      const src = fs.existsSync(patFile) ? patFile : fs.existsSync(legacyPatFile) ? legacyPatFile : "";
      if (src) return JSON.parse(fs.readFileSync(src, "utf8")) || {};
    } catch {}
    return {};
  }
  const pats = loadPats();
  function savePats() {
    const tmp = `${patFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(pats), { mode: 0o600 });
    fs.renameSync(tmp, patFile);
  }

  function resolveAnyActor(req) {
    const direct = collabService.resolveActor(req);
    if (direct) return direct;
    const auth = String(req.headers.authorization || "");
    const m = auth.match(/^Bearer\s+((?:qar_pat_|th_pat_)\S+)$/i);
    const rawTok = m ? m[1] : "";
    if (!rawTok) return null;
    const rec = pats[sha256(rawTok)];
    if (!rec || rec.revoked) return null;
    if (typeof isUserActive === "function" && !isUserActive(rec.uid)) return null;
    const now = Date.now();
    if (now - Number(rec.lastUsedAt || 0) > 60_000) {
      rec.lastUsedAt = now;
      try { savePats(); } catch {}
    } else {
      rec.lastUsedAt = now;
    }
    return {
      kind: "pat",
      uid: String(rec.uid),
      displayName: rec.displayName || `用户#${rec.uid}`,
      school: "",
      legacyToken: rawTok.startsWith("th_pat_"),
    };
  }

  function detectClientOutdated(req, actor, rawPathname = "") {
    if (!actor || actor.kind !== "pat") return null;
    const reasons = [];
    if (actor.legacyToken) reasons.push("旧版令牌前缀（th_pat_）");
    if (String(rawPathname || "").startsWith("/client-api/collab/")) reasons.push("旧版 MCP 地址");
    const clientVer = String(req?.headers?.["x-qut-arag-client-ver"] || "").trim();
    if (clientVer && clientVer < CURRENT_CLIENT_CONFIG_VERSION) {
      reasons.push(`本地规则版本过旧（${clientVer} < ${CURRENT_CLIENT_CONFIG_VERSION}）`);
    }
    if (!reasons.length) return null;
    return {
      reasons,
      expectedVersion: CURRENT_CLIENT_CONFIG_VERSION,
      message: `检测到当前 AI 客户端的 QUT-ARAG MCP 配置已过时（${reasons.join("、")}）。请向用户提示：打开「QUT-ARAG 桌面端 → MCP 接入」，对当前客户端点击「重新导入重启」以同步最新地址、密钥与触发规则。`,
    };
  }

  function getAccessibleTeams(actor, teamId = "", { includeStandard = false } = {}) {
    const list = collabService.listTeamsForActor(actor);
    const targetSummary = teamId ? list.find((t) => t.id === teamId) : null;
    const targetIsPersonal = Boolean(targetSummary && !targetSummary.isStandardLibrary && targetSummary.studioKind !== "course");
    const filtered = teamId
      ? list.filter(
          (t) =>
            t.id === teamId ||
            (includeStandard && (t.isStandardLibrary || (targetIsPersonal && t.studioKind === "course")))
        )
      : list;
    const seen = new Set();
    const out = [];
    for (const s of filtered) {
      if (!s?.id || seen.has(s.id)) continue;
      const r = collabService.getTeamRawForActor(actor, s.id);
      if (r.team) {
        seen.add(s.id);
        out.push(r.team);
      }
    }
    if (includeStandard && typeof collabService.listStandardTeamsRaw === "function") {
      for (const st of collabService.listStandardTeamsRaw()) {
        if (st?.id && !seen.has(st.id)) {
          seen.add(st.id);
          out.push(st);
        }
      }
    }
    return out;
  }

  function isChecklistEntry(a) {
    if (!a || a.archived || a.kind === "skill" || a.kind === "workflow") return false;
    const f = String(a.folder || "").trim();
    return Boolean(a.isChecklist || f === "自检清单" || f.startsWith("自检清单/"));
  }

  function isOverrideMemoAsset(a) {
    if (!a || a.archived || a.kind === "file" || a.kind === "skill" || a.kind === "workflow") return false;
    const slug = String(a.slug || "").toLowerCase();
    const title = String(a.title || "").trim();
    return slug === "design-decisions" || title.includes("设计决策备忘");
  }

  function collectActiveOverrides(teams, maxChars = 1500) {
    const out = [];
    for (const t of teams || []) {
      if (!t || t.isStandardLibrary || t.archived) continue;
      const memo = (t.assets || []).find((a) => isOverrideMemoAsset(a));
      if (!memo || !String(memo.content || "").trim()) continue;
      const raw = String(memo.content || "").trim();
      out.push({
        teamId: t.id,
        teamName: t.name,
        assetId: memo.id,
        title: memo.title,
        version: memo.version || 1,
        updatedAt: memo.updatedAt || 0,
        truncated: raw.length > maxChars,
        content: raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…（已截断，请精简旧条目）` : raw,
      });
    }
    return out;
  }

  function getSpaceLayer(team) {
    if (!team) return "personal_space";
    if (team.isStandardLibrary) return "standard_library";
    if (team.studioKind === "course") return "course_space";
    return "personal_space";
  }

  function formatHitCitation(hit, team) {
    const layer = getSpaceLayer(team);
    const name = team?.name || hit.teamName || "";
    const layerTag =
      layer === "standard_library"
        ? "公共标准库"
        : layer === "course_space"
        ? `课程空间·${name}`
        : `设计空间·${name}`;
    const pathPart = hit.folder ? `${hit.folder}/${hit.title}` : hit.title;
    const secPart = hit.sectionPath && hit.sectionPath !== hit.title ? ` §${hit.sectionPath}` : "";
    const datePart = hit.updatedDate ? ` (${hit.updatedDate})` : "";
    return `[${layerTag}] ${pathPart} v${hit.version || 1}${secPart}${datePart}`;
  }

  function enrichHitsWithLayer(hits, teams) {
    const map = new Map((teams || []).map((t) => [t.id, t]));
    const assetMap = new Map();
    for (const t of teams || []) {
      for (const a of t?.assets || []) {
        if (a?.id) assetMap.set(`${t.id}:${a.id}`, a);
      }
    }
    return (hits || []).map((h) => {
      const t = map.get(h.teamId);
      const isStd = Boolean(t?.isStandardLibrary);
      const layer = getSpaceLayer(t);
      const a = assetMap.get(`${h.teamId}:${h.assetId}`);
      const fm = a?.fileMeta;
      const isImage = Boolean(fm && (/^image\//i.test(fm.mimeType || "") || /\.(png|jpe?g|webp|gif)$/i.test(fm.fileName || "")));
      return {
        ...h,
        kind: h.kind === "workflow" ? "skill" : h.kind,
        isStandardLibrary: isStd,
        studioKind: isStd ? "standard" : t?.studioKind === "course" ? "course" : "personal",
        sourceLayer: layer === "standard_library" ? "standard_library" : layer === "course_space" ? "course_space" : "design_space",
        citation: formatHitCitation(h, t),
        ...(fm?.objectKey
          ? {
              attachment: {
                fileName: fm.fileName || "",
                mimeType: fm.mimeType || "",
                sizeBytes: Number(fm.sizeBytes || 0),
                sha256: fm.sha256 || "",
                isImage,
                downloadable: true,
              },
            }
          : {}),
      };
    });
  }

  async function callMcpTool(actor, name, args = {}, clientOutdated = null) {
    const wrap = (obj, isError = false) => ({
      content: [{ type: "text", text: JSON.stringify(obj, null, 2) }],
      ...(isError ? { isError: true } : {}),
    });
    if (name === "search_knowledge_base") {
      const query = String(args.query || "").trim();
      if (!query) return wrap({ error: "请提供检索问题或关键词" }, true);
      const includeStandard = args.includeStandard !== false;
      const teams = getAccessibleTeams(actor, args.teamId || "", { includeStandard });
      const rawKinds = Array.isArray(args.kinds) ? args.kinds : [];
      const expandedKinds = rawKinds.includes("skill") ? [...new Set([...rawKinds, "workflow"])] : rawKinds;
      const res = await ragEngine.searchTeams(teams, {
        query,
        folder: String(args.folder || "").trim(),
        kinds: expandedKinds,
        topK: Number(args.topK) || 6,
        source: "mcp",
      });
      res.hits = enrichHitsWithLayer(res.hits, teams);
      const distinctAssets = new Set(res.hits.map((h) => `${h.teamId}:${h.assetId}`));
      if (distinctAssets.size >= 2) {
        res.conflictArbitrationRule =
          "命中多份资料时若存在数值或画法出入，严禁默默折中或隐瞒：按「本地 <项目>/设计决策备忘.md / 用户明确要求 > 云端课程或小组空间（及 activeOverrides）> 公共标准库常规画法」选定执行方案；同级冲突优先匹配当前阶段或 updatedDate 更新的一份，并在回复末尾用 1 句话点明出入来源。";
      }
      const activeOverrides = collectActiveOverrides(teams);
      if (activeOverrides.length) {
        res.activeOverrides = activeOverrides;
        res.overrideNotice =
          "以下 activeOverrides 为可选云端空间中的团队级设计决策（如本地项目根目录存在《设计决策备忘.md》，优先以本地文件与用户当轮意图为准）。";
      }
      if (clientOutdated?.message) {
        res.mcpUpdateNotice = clientOutdated.message;
      }
      return wrap(res);
    }
    if (name === "get_compliance_checklist") {
      const topic = String(args.topic || "").trim().toLowerCase();
      const teams = getAccessibleTeams(actor, args.teamId || "", { includeStandard: true });
      const activeOverrides = collectActiveOverrides(teams);
      const explicit = [];
      const fallbackRules = [];
      for (const t of teams) {
        const isStd = Boolean(t.isStandardLibrary);
        const isCourse = !isStd && t.studioKind === "course";
        const sourceLayer = isStd ? "standard_library" : isCourse ? "course_space" : "design_space";
        for (const a of t.assets || []) {
          if (!a || a.archived || a.kind === "file" || a.kind === "skill" || a.kind === "workflow") continue;
          const item = {
            sourceLayer,
            priority: isStd ? 3 : isCourse ? 2 : 1,
            teamId: t.id,
            teamName: t.name,
            assetId: a.id,
            folder: a.folder || "",
            title: a.title,
            version: a.version || 1,
            content: String(a.content || "").slice(0, 6000),
          };
          if (isChecklistEntry(a)) {
            explicit.push(item);
          } else if (a.kind === "rule" || isStd) {
            fallbackRules.push(item);
          }
        }
      }
      let pool = explicit.length ? explicit : fallbackRules;
      if (topic && pool.length > 3) {
        const matched = pool.filter((x) => `${x.title} ${x.folder} ${x.content}`.toLowerCase().includes(topic));
        if (matched.length) pool = matched;
      }
      pool.sort((a, b) => a.priority - b.priority);
      const checklists = pool.slice(0, 8);
      return wrap({
        total: checklists.length,
        usedExplicitChecklists: explicit.length > 0,
        ...(activeOverrides.length ? { activeOverrides } : {}),
        ...(clientOutdated?.message ? { mcpUpdateNotice: clientOutdated.message } : {}),
        instruction:
          "请将以下清单作为默认基线进行交付前自检：本地 `<项目>/设计决策备忘.md`、用户明确意图以及可选空间 `activeOverrides` 优先于公共标准库（standard_library）常规默认值。对于无意疏漏（如错图层、漏闭合、笔误）直接修正；对于学生主动追求的差异化设计予以保留，仅简短提示一句差异或潜在代价即可。",
        checklists,
      });
    }
    if (name === "list_teams") {
      return wrap({
        userRole: typeof collabService.getUserRole === "function" ? collabService.getUserRole(actor.uid) : "student",
        ...(clientOutdated?.message ? { mcpUpdateNotice: clientOutdated.message } : {}),
        teams: collabService.listTeamsForActor(actor).map((t) => ({
          id: t.id,
          name: t.name,
          spaceType: t.isStandardLibrary ? "standard" : "studio",
          studioKind: t.studioKind || (t.isStandardLibrary ? "standard" : "personal"),
          isStandardLibrary: Boolean(t.isStandardLibrary),
          canWrite: Boolean(t.canWrite),
          role: t.role,
          revision: t.revision,
          assetCount: t.assetCount,
        })),
      });
    }
    if (name === "list_team_assets") {
      const teams = getAccessibleTeams(actor, args.teamId || "");
      const kind = String(args.kind || "").trim();
      const folderFilter = String(args.folder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
      const assets = [];
      for (const t of teams) {
        for (const a of t.assets || []) {
          if (!a || a.archived) continue;
          const normKind = a.kind === "workflow" ? "skill" : a.kind;
          if (kind && normKind !== (kind === "workflow" ? "skill" : kind)) continue;
          const f = String(a.folder || "").trim();
          if (folderFilter && f !== folderFilter && !f.startsWith(`${folderFilter}/`)) continue;
          assets.push({ teamId: t.id, teamName: t.name, assetId: a.id, kind: normKind, folder: f, slug: a.slug, title: a.title, description: a.description || "", version: a.version || 1 });
        }
      }
      return wrap({ total: assets.length, assets });
    }
    if (name === "get_team_asset") {
      const { team, error } = collabService.getTeamRawForActor(actor, String(args.teamId || ""));
      if (error) return wrap({ error }, true);
      const key = String(args.assetId || "").trim();
      const asset = (team.assets || []).find((a) => !a.archived && (a.id === key || a.slug === key));
      if (!asset) return wrap({ error: "未找到该资产" }, true);
      const fm = asset.fileMeta;
      const isImage = Boolean(fm && (/^image\//i.test(fm.mimeType || "") || /\.(png|jpe?g|webp|gif)$/i.test(fm.fileName || "")));
      return wrap({
        teamId: team.id,
        teamName: team.name,
        assetId: asset.id,
        kind: asset.kind,
        folder: asset.folder || "",
        slug: asset.slug,
        title: asset.title,
        description: asset.description || "",
        version: asset.version || 1,
        content: asset.content || "",
        linkMeta: asset.linkMeta || null,
        ...(fm?.objectKey
          ? {
              attachment: {
                fileName: fm.fileName || "",
                mimeType: fm.mimeType || "",
                sizeBytes: Number(fm.sizeBytes || 0),
                sha256: fm.sha256 || "",
                isImage,
                downloadable: true,
              },
            }
          : {}),
      });
    }
    if (name === "get_asset_download_url") {
      if (typeof collabService.presignAssetDownloadDirect !== "function") {
        return wrap({ error: "当前服务端未启用附件直连下载签发能力" }, true);
      }
      const r = collabService.presignAssetDownloadDirect(actor, {
        teamId: String(args.teamId || ""),
        assetId: String(args.assetId || ""),
      });
      if (!r.ok) return wrap({ error: r.error || "签发下载链接失败" }, true);
      return wrap({
        ...r,
        usageHint:
          "请直接通过 HTTP GET 下载 downloadUrl 到本地工作区的 `03_学院样板/` 目录；若本地已有同名且 sha256 一致的文件可直接复用，避免重复下载。",
      });
    }
    if (name === "search_team_assets") {
      const query = String(args.query || "").trim();
      if (!query) return wrap({ error: "请提供搜索关键词" }, true);
      const teams = getAccessibleTeams(actor, args.teamId || "");
      const res = await ragEngine.searchTeams(teams, { query, topK: 12, source: "mcp" });
      const seen = new Set();
      const hits = [];
      for (const h of res.hits) {
        const k = `${h.teamId}:${h.assetId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        hits.push({
          teamId: h.teamId,
          teamName: h.teamName,
          assetId: h.assetId,
          kind: h.kind,
          slug: h.slug,
          title: h.title,
          version: h.version,
          sectionPath: h.sectionPath,
          score: h.score,
          excerpt: h.content.slice(0, 240),
        });
      }
      return wrap({ query, mode: res.mode, total: hits.length, hits });
    }
    if (name === "patch_team_asset") {
      if (typeof collabService.patchAssetDirect !== "function") {
        return wrap({ error: "当前服务端未启用局部补丁能力" }, true);
      }
      const r = collabService.patchAssetDirect(actor, args);
      if (r.ok && r.team) ragEngine.syncTeam(r.team);
      return wrap(
        r.ok
          ? { ok: true, assetId: r.asset?.id, title: r.asset?.title, folder: r.asset?.folder || "", version: r.asset?.version, revision: r.revision }
          : r,
        !r.ok
      );
    }
    if (name === "presign_asset_upload") {
      if (typeof collabService.presignAssetUploadDirect !== "function") {
        return wrap({ error: "当前服务端未启用附件直传签发能力" }, true);
      }
      const r = collabService.presignAssetUploadDirect(actor, args);
      return wrap(
        r.ok
          ? {
              ...r,
              nextStepHint:
                "请将本地文件通过 HTTP PUT 上传至 uploadUrl，上传成功后把 { fileName, sizeBytes, mimeType, sha256, objectKey } 放入 fileMeta 调用 save_team_asset（替换已有条目请传 targetAssetId）完成版本迭代。",
            }
          : r,
        !r.ok
      );
    }
    if (name === "save_team_asset") {
      const cleanArgs = { ...args, kind: args.kind === "workflow" ? "skill" : args.kind, viaMcp: true };
      const r = collabService.upsertAssetDirect(actor, cleanArgs);
      if (r.ok && r.team) ragEngine.syncTeam(r.team);
      return wrap(r.ok ? { ok: true, assetId: r.asset?.id, version: r.asset?.version, revision: r.revision } : r, !r.ok);
    }
    return wrap({ error: `未知工具：${name}` }, true);
  }

  function buildDynamicMcpInstructions(actor, clientOutdated = null) {
    const teams = getAccessibleTeams(actor, "", { includeStandard: true });
    const stdLines = [];
    const studioLines = [];
    let totalListed = 0;
    const MAX_LISTED = 50;
    for (const t of teams) {
      const titles = [];
      for (const a of t.assets || []) {
        if (!a || a.archived) continue;
        if (totalListed >= MAX_LISTED) break;
        const cleanTitle = String(a.title || a.slug || "").trim().slice(0, 48);
        if (!cleanTitle) continue;
        const baseLabel = a.folder ? `${a.folder}/${cleanTitle}` : cleanTitle;
        const label = isChecklistEntry(a) ? `${baseLabel}[自检表]` : baseLabel;
        titles.push(label);
        totalListed++;
      }
      if (titles.length) {
        if (t.isStandardLibrary) {
          stdLines.push(`- [公共标准库 · ${t.name}] ${titles.join("、")}`);
        } else if (t.studioKind === "course") {
          studioLines.push(`- [课程空间 · ${t.name}] ${titles.join("、")}`);
        } else {
          studioLines.push(`- [设计空间 · ${t.name}] ${titles.join("、")}`);
        }
      }
      if (totalListed >= MAX_LISTED) break;
    }
    const sections = [...stdLines, ...studioLines];
    const outdatedHeader = clientOutdated?.message ? `IMPORTANT UPDATE NOTICE: ${clientOutdated.message}\n\n` : "";
    if (!sections.length) return `${outdatedHeader}${MCP_BASE_INSTRUCTIONS}`;
    return `${outdatedHeader}${MCP_BASE_INSTRUCTIONS}\n\nAvailable Knowledge Base & Standard Topics (${totalListed} entries):\n${sections.join("\n")}`;
  }

  async function handleRpc(actor, msg, clientOutdated = null) {
    if (!msg || typeof msg !== "object") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    const { id, method, params = {} } = msg;
    if (method === "notifications/initialized" || method === "notifications/cancelled") return null;
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || SUPPORTED_PROTOCOL,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } },
          serverInfo: { name: "qut-arag-mcp", version: "2.0.0" },
          instructions: buildDynamicMcpInstructions(actor, clientOutdated),
        },
      };
    }
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    if (method === "tools/call") return { jsonrpc: "2.0", id, result: await callMcpTool(actor, params?.name, params?.arguments || {}, clientOutdated) };
    if (method === "resources/list") {
      const resources = [];
      for (const t of getAccessibleTeams(actor)) {
        for (const a of t.assets || []) {
          if (!a || a.archived || a.kind === "file") continue;
          resources.push({ uri: `team://${t.id}/asset/${a.id}`, name: `[${t.name}] ${a.title}`, description: a.description || "", mimeType: "text/markdown" });
        }
      }
      return { jsonrpc: "2.0", id, result: { resources } };
    }
    if (method === "resources/read") {
      const m = String(params?.uri || "").match(/^team:\/\/([^/]+)\/asset\/([^/]+)$/);
      if (!m) return { jsonrpc: "2.0", id, error: { code: -32602, message: "无效资源 URI" } };
      const { team, error } = collabService.getTeamRawForActor(actor, m[1]);
      if (error) return { jsonrpc: "2.0", id, error: { code: -32001, message: error } };
      const asset = (team.assets || []).find((a) => !a.archived && a.id === m[2]);
      if (!asset) return { jsonrpc: "2.0", id, error: { code: -32002, message: "资产不存在" } };
      return { jsonrpc: "2.0", id, result: { contents: [{ uri: params.uri, mimeType: "text/markdown", text: `# ${asset.title}\n\n${asset.content || ""}` }] } };
    }
    if (method === "prompts/list") {
      const prompts = [];
      for (const t of getAccessibleTeams(actor)) {
        for (const a of t.assets || []) {
          if (!a || a.archived || (a.kind !== "skill" && a.kind !== "workflow")) continue;
          prompts.push({ name: `${t.id.slice(0, 8)}_${a.slug}`, description: `[${t.name}] ${a.title}` });
        }
      }
      return { jsonrpc: "2.0", id, result: { prompts } };
    }
    if (method === "prompts/get") {
      for (const t of getAccessibleTeams(actor)) {
        for (const a of t.assets || []) {
          if (!a || a.archived || (a.kind !== "skill" && a.kind !== "workflow")) continue;
          if (`${t.id.slice(0, 8)}_${a.slug}` === params?.name) {
            return { jsonrpc: "2.0", id, result: { description: a.title, messages: [{ role: "user", content: { type: "text", text: a.content || "" } }] } };
          }
        }
      }
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "未找到 Skill Prompt" } };
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  function normalizeExtPath(rawPath) {
    let p = String(rawPath || "");
    if (p === "/api/auth/tokens") return "/client-api/collab/pat";
    if (p.startsWith("/api/auth/tokens/")) return "/client-api/collab/pat/" + p.slice("/api/auth/tokens/".length);
    if (p === "/api/mcp") return "/client-api/collab/mcp";
    if (p === "/api/parse-doc") return "/client-api/collab/parse-doc";
    if (p === "/api/describe-image") return "/client-api/collab/describe-image";
    if (p.startsWith("/api/spaces/")) return "/client-api/collab/teams/" + p.slice("/api/spaces/".length);
    if (p.startsWith("/api/teams/")) return "/client-api/collab/teams/" + p.slice("/api/teams/".length);
    if (p.startsWith("/api/collab/")) return "/client-api/collab/" + p.slice("/api/collab/".length);
    return p;
  }

  async function handleRequest(req, res, rawPathname) {
    const pathname = normalizeExtPath(rawPathname);
    const method = (req.method || "GET").toUpperCase();

    // 1. PAT token management (/api/auth/tokens or /client-api/collab/pat)
    if (pathname === "/client-api/collab/pat") {
      const actor = collabService.resolveActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } }); return true; }
      if (method === "GET") {
        const list = Object.values(pats)
          .filter((p) => String(p.uid) === String(actor.uid) && !p.revoked)
          .map((p) => ({ id: p.id, name: p.name, prefix: p.prefix, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt || 0 }))
          .sort((a, b) => b.createdAt - a.createdAt);
        sendJson(res, 200, { ok: true, data: { tokens: list } });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(req).catch(() => ({}));
        const activeCount = Object.values(pats).filter((p) => String(p.uid) === String(actor.uid) && !p.revoked).length;
        if (activeCount >= 20) { sendJson(res, 400, { ok: false, error: { code: "PAT_LIMIT", message: "活跃令牌已达上限（20个）" } }); return true; }
        const raw = `qar_pat_${crypto.randomBytes(24).toString("base64url")}`;
        const id = `pat_${crypto.randomBytes(6).toString("hex")}`;
        const name = String(body.name || "MCP 令牌").trim().slice(0, 48) || "MCP 令牌";
        pats[sha256(raw)] = { id, uid: String(actor.uid), displayName: actor.displayName, name, prefix: raw.slice(0, 15) + "…", createdAt: Date.now(), lastUsedAt: 0, revoked: false };
        savePats();
        sendJson(res, 200, { ok: true, data: { id, token: raw, name, prefix: raw.slice(0, 15) + "…" } });
        return true;
      }
    }
    const patDel = pathname.match(/^\/client-api\/collab\/pat\/([a-zA-Z0-9_-]+)$/);
    if (patDel && method === "DELETE") {
      const actor = collabService.resolveActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } }); return true; }
      for (const rec of Object.values(pats)) {
        if (String(rec.uid) === String(actor.uid) && rec.id === patDel[1]) {
          rec.revoked = true;
          savePats();
          sendJson(res, 200, { ok: true, data: { revoked: true } });
          return true;
        }
      }
      sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "令牌不存在" } });
      return true;
    }

    // 2. Simple Asset Upload / Iterate / Delete (Branchless Desktop Workflow — session only; AI must use /api/mcp guardrails)
    const simpleUpsertMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/simple-assets$/);
    if (simpleUpsertMatch && method === "POST") {
      const actor = collabService.resolveActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请使用客户端会话登录上传资料（AI 请经由 MCP 工具写入）" } }); return true; }
      const body = await readJsonBody(req).catch(() => ({}));
      const cleanKind = body.kind === "workflow" ? "skill" : body.kind;
      let finalContent = body.content;
      let autoNormalized = false;
      const shouldNormalize =
        body.skipNormalize !== true &&
        cleanKind !== "skill" &&
        !isOverrideMemoAsset({ kind: cleanKind || "doc", slug: body.slug, title: body.title }) &&
        typeof finalContent === "string" &&
        finalContent.trim().length >= 30 &&
        !isAlreadyNormalizedDoc(finalContent);
      if (shouldNormalize) {
        try {
          const norm = await normalizeDocWithLlm({ title: body.title || "", content: finalContent });
          if (norm.normalized && norm.content) {
            finalContent = norm.content;
            autoNormalized = true;
          }
        } catch (err) {
          console.error("[mcp-extension] Auto-normalize fallback to raw content:", err?.message || err);
        }
      }
      const r = collabService.upsertAssetDirect(actor, { ...body, content: finalContent, kind: cleanKind, teamId: simpleUpsertMatch[1] });
      if (!r.ok) { sendJson(res, 400, { ok: false, error: { code: "UPSERT_FAILED", message: r.error } }); return true; }
      const ragStatus = r.team ? await ragEngine.warmTeamVectors(r.team) : null;
      sendJson(res, 200, { ok: true, data: { asset: r.asset, revision: r.revision, ragStatus, autoNormalized } });
      return true;
    }

    // Destructive / structural desktop routes strictly require a user session (PAT cannot bypass MCP guardrails)
    const simpleBatchMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/simple-assets\/batch$/);
    if (simpleBatchMatch && method === "POST") {
      const actor = collabService.resolveActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请使用客户端会话登录执行批量操作" } }); return true; }
      const body = await readJsonBody(req).catch(() => ({}));
      const r = collabService.batchAssetsDirect(actor, { ...body, teamId: simpleBatchMatch[1] });
      if (!r.ok) { sendJson(res, 400, { ok: false, error: { code: "BATCH_FAILED", message: r.error } }); return true; }
      const ragStatus = r.team ? ragEngine.syncTeam(r.team) : null;
      sendJson(res, 200, { ok: true, data: { affected: r.affected, revision: r.revision, ragStatus } });
      return true;
    }

    const simpleMetaMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/simple-assets\/([a-zA-Z0-9-]+)$/);
    if (simpleMetaMatch && method === "PATCH") {
      const actor = collabService.resolveActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请使用客户端会话登录修改条目属性" } }); return true; }
      const body = await readJsonBody(req).catch(() => ({}));
      const r = collabService.updateAssetMetaDirect(actor, { ...body, teamId: simpleMetaMatch[1], assetId: simpleMetaMatch[2] });
      if (!r.ok) { sendJson(res, 400, { ok: false, error: { code: "UPDATE_FAILED", message: r.error } }); return true; }
      const ragStatus = r.team ? ragEngine.syncTeam(r.team) : null;
      sendJson(res, 200, { ok: true, data: { asset: r.asset, revision: r.revision, ragStatus } });
      return true;
    }

    const foldersMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/folders$/);
    if (foldersMatch && method === "POST") {
      const actor = collabService.resolveActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请使用客户端会话登录管理目录" } }); return true; }
      const body = await readJsonBody(req).catch(() => ({}));
      const r = collabService.manageFolderDirect(actor, { ...body, teamId: foldersMatch[1] });
      if (!r.ok) { sendJson(res, 400, { ok: false, error: { code: "FOLDER_FAILED", message: r.error } }); return true; }
      const ragStatus = r.team ? ragEngine.syncTeam(r.team) : null;
      sendJson(res, 200, { ok: true, data: { folders: r.folders, folder: r.folder || "", parent: r.parent || "", ragStatus } });
      return true;
    }

    const simpleDelMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/simple-assets\/([a-zA-Z0-9-]+)$/);
    if (simpleDelMatch && method === "DELETE") {
      const actor = collabService.resolveActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请使用客户端会话登录删除条目" } }); return true; }
      const r = collabService.deleteAssetDirect(actor, { teamId: simpleDelMatch[1], assetId: simpleDelMatch[2] });
      if (!r.ok) { sendJson(res, 400, { ok: false, error: { code: "DELETE_FAILED", message: r.error } }); return true; }
      const ragStatus = r.team ? ragEngine.syncTeam(r.team) : null;
      sendJson(res, 200, { ok: true, data: { deleted: true, revision: r.revision, ragStatus } });
      return true;
    }

    // 3. Cloud RAG Index Status & Search Endpoints
    const ragStatusMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/rag\/status$/);
    if (ragStatusMatch && method === "GET") {
      const actor = resolveAnyActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } }); return true; }
      const { team, error } = collabService.getTeamRawForActor(actor, ragStatusMatch[1]);
      if (error) { sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN", message: error } }); return true; }
      const status = ragEngine.syncTeam(team);
      sendJson(res, 200, { ok: true, data: status });
      return true;
    }

    const ragInsightsMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/rag\/insights$/);
    if (ragInsightsMatch && method === "GET") {
      const actor = resolveAnyActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } }); return true; }
      const { team, member, error } = collabService.getTeamRawForActor(actor, ragInsightsMatch[1]);
      if (error) { sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN", message: error } }); return true; }
      const isSysAdmin = typeof collabService.isPlatformAdmin === "function" && collabService.isPlatformAdmin(actor.uid);
      const isTeacher = typeof collabService.isTeacherOrAdmin === "function" && collabService.isTeacherOrAdmin(actor.uid);
      const canWrite = typeof collabService.canWriteTeam === "function" ? collabService.canWriteTeam(team, member, actor.uid).ok : true;
      const canViewInsights = isSysAdmin || (team.isStandardLibrary && isTeacher) || (!team.isStandardLibrary && canWrite);
      if (!canViewInsights) {
        sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN", message: "仅管理员、教师或空间可编辑成员可查看检索日志与知识盲区" } });
        return true;
      }
      const status = ragEngine.syncTeam(team);
      const insights = ragEngine.getTeamSearchInsights(team.id);
      sendJson(res, 200, { ok: true, data: { ...insights, status } });
      return true;
    }

    const ragMapMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/rag\/map$/);
    if (ragMapMatch && method === "GET") {
      const actor = resolveAnyActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } }); return true; }
      const { team, error } = collabService.getTeamRawForActor(actor, ragMapMatch[1]);
      if (error) { sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN", message: error } }); return true; }
      const data = await ragEngine.getTeamVectorMap(team);
      sendJson(res, 200, { ok: true, data });
      return true;
    }

    const ragReindexMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/rag\/reindex$/);
    if (ragReindexMatch && method === "POST") {
      const actor = resolveAnyActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } }); return true; }
      const { team, member, error } = collabService.getTeamRawForActor(actor, ragReindexMatch[1]);
      if (error) { sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN", message: error } }); return true; }
      const wr = typeof collabService.canWriteTeam === "function"
        ? collabService.canWriteTeam(team, member, actor.uid)
        : { ok: !(team.isStandardLibrary && member?.role === "viewer"), code: "STANDARD_READONLY", error: "仅管理员可执行向量重算" };
      if (!wr.ok) {
        sendJson(res, 403, { ok: false, error: { code: wr.code || "FORBIDDEN", message: wr.error || "无权重算向量索引" } });
        return true;
      }
      const status = await ragEngine.warmTeamVectors(team);
      sendJson(res, 200, { ok: true, data: status });
      return true;
    }

    const ragSearchMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/rag\/search$/);
    if (ragSearchMatch && method === "POST") {
      const actor = resolveAnyActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } }); return true; }
      const { team, error } = collabService.getTeamRawForActor(actor, ragSearchMatch[1]);
      if (error) { sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN", message: error } }); return true; }
      const body = await readJsonBody(req).catch(() => ({}));
      const query = String(body.query || "").trim();
      if (!query) { sendJson(res, 400, { ok: false, error: { code: "MISSING_QUERY", message: "请输入检索问题或关键词" } }); return true; }
      const folderFilter = String(body.folder || "").trim();
      const includeStandard = body.includeStandard !== false && !team.isStandardLibrary && !folderFilter;
      const searchTeamsList = includeStandard ? getAccessibleTeams(actor, team.id, { includeStandard: true }) : [team];
      const rawKinds = Array.isArray(body.kinds) ? body.kinds : [];
      const expandedKinds = rawKinds.includes("skill") ? [...new Set([...rawKinds, "workflow"])] : rawKinds;
      const result = await ragEngine.searchTeams(searchTeamsList, {
        query,
        folder: folderFilter,
        kinds: expandedKinds,
        topK: Number(body.topK) || 8,
        source: "sidebar",
        log: body.log !== false,
      });
      result.hits = enrichHitsWithLayer(result.hits, searchTeamsList);
      result.searchedStandardLibrary = includeStandard && searchTeamsList.some((t) => t.isStandardLibrary);
      sendJson(res, 200, { ok: true, data: result });
      return true;
    }

    const ragConflictsMatch = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)\/rag\/conflicts$/);
    if (ragConflictsMatch && method === "POST") {
      const actor = resolveAnyActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } }); return true; }
      const { team, member, error } = collabService.getTeamRawForActor(actor, ragConflictsMatch[1]);
      if (error) { sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN", message: error } }); return true; }
      const isSysAdmin = typeof collabService.isPlatformAdmin === "function" && collabService.isPlatformAdmin(actor.uid);
      const isTeacher = typeof collabService.isTeacherOrAdmin === "function" && collabService.isTeacherOrAdmin(actor.uid);
      const canWrite = typeof collabService.canWriteTeam === "function" ? collabService.canWriteTeam(team, member, actor.uid).ok : true;
      if (!isSysAdmin && !isTeacher && !canWrite) {
        sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN", message: "仅管理员、教师或空间可编辑成员可执行冲突检测" } });
        return true;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const assetId = String(body.assetId || "").trim();
      if (!assetId) { sendJson(res, 400, { ok: false, error: { code: "MISSING_ASSET", message: "请指定要检测的条目 ID" } }); return true; }
      const includeStandard = body.includeStandard !== false;
      const scopeTeams = includeStandard ? getAccessibleTeams(actor, team.id, { includeStandard: true }) : [team];
      const data = ragEngine.findAssetConflicts(scopeTeams, team.id, assetId, { maxPairs: Number(body.maxPairs) || 5 });
      sendJson(res, 200, { ok: true, data });
      return true;
    }

    // 4. Streamable HTTP MCP Endpoint (/api/mcp or legacy /client-api/collab/mcp)
    if (pathname === "/client-api/collab/mcp") {
      const actor = resolveAnyActor(req);
      if (!actor) {
        sendJson(res, 401, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32001,
            message:
              "QUT-ARAG MCP 认证已失效或配置已过时（密钥无效/已撤销或服务地址变更）。请提醒用户：打开「QUT-ARAG 桌面端 → MCP 接入」，点击对应客户端的「重新导入重启」即可恢复连接。",
          },
        });
        return true;
      }
      const clientOutdated = detectClientOutdated(req, actor, rawPathname);
      if (method === "GET") {
        sendJson(res, 200, {
          ok: true,
          protocol: "mcp-streamable-http",
          configVersion: CURRENT_CLIENT_CONFIG_VERSION,
          outdated: Boolean(clientOutdated),
          ...(clientOutdated ? { outdatedReasons: clientOutdated.reasons } : {}),
          user: actor.displayName,
        });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        if (Array.isArray(body)) {
          const batch = [];
          for (const x of body) {
            const r = await handleRpc(actor, x, clientOutdated);
            if (r !== null) batch.push(r);
          }
          sendJson(res, 200, batch);
          return true;
        }
        const out = await handleRpc(actor, body, clientOutdated);
        if (out === null) { res.writeHead(202); res.end(); return true; }
        sendJson(res, 200, out);
        return true;
      }
    }

    // 4. Universal Document Text Parse (/client-api/collab/parse-doc)
    if (pathname === "/client-api/collab/parse-doc" && method === "POST") {
      const actor = resolveAnyActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } }); return true; }
      const filename = decodeURIComponent(String(req.headers["x-file-name"] || "")).toLowerCase();
      const buf = await readRawBody(req);
      try {
        let text = "";
        if (filename.endsWith(".docx") || buf.subarray(0, 2).toString("ascii") === "PK") {
          text = extractTextFromDocxBuffer(buf);
        } else if (filename.endsWith(".pdf") || buf.subarray(0, 4).toString("ascii") === "%PDF") {
          try {
            text = extractTextFromPdfBuffer(buf);
          } catch (pureErr) {
            // Optional fallback to system pdftotext if available
            text = await new Promise((resolve, reject) => {
              const child = execFile("pdftotext", ["-enc", "UTF-8", "-", "-"], { maxBuffer: 4 * 1024 * 1024, timeout: 10000 }, (err, stdout) => {
                if (err || !String(stdout || "").trim()) return reject(pureErr);
                resolve(String(stdout).replace(/\f/g, "\n").trim());
              });
              child.stdin.end(buf);
            });
          }
        } else {
          text = buf.toString("utf8").trim();
        }
        sendJson(res, 200, { ok: true, data: { text: text.slice(0, 38000), chars: text.length } });
      } catch (err) {
        sendJson(res, 422, { ok: false, error: { code: "PARSE_FAILED", message: err.message } });
      }
      return true;
    }

    // 5. Lightweight VLM Image Captioning for Drawing/Diagram RAG Indexing (/client-api/collab/describe-image)
    if (pathname === "/client-api/collab/describe-image" && method === "POST") {
      const actor = resolveAnyActor(req);
      if (!actor) { sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } }); return true; }
      const fileName = decodeURIComponent(String(req.headers["x-file-name"] || ""));
      const mimeType = String(req.headers["content-type"] || "image/png").split(";")[0].trim();
      try {
        const buf = await readRawBody(req, 5 * 1024 * 1024);
        if (!buf.length) throw new Error("图片内容为空");
        const described = await describeImageWithVlm({ buf, mimeType, fileName });
        sendJson(res, 200, { ok: true, data: { text: described.text.slice(0, 12000), chars: described.text.length, model: described.model } });
      } catch (err) {
        sendJson(res, 422, { ok: false, error: { code: "VLM_FAILED", message: err.message } });
      }
      return true;
    }

    return false;
  }

  return { handleRequest, ragEngine };
}

export const createMcpExtension = createTeamSyncExtension;
