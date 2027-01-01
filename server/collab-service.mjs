/**
 * Cocollab Campus Team & School Hub Collaboration Service (v2 - Campus Governance + BYOS)
 *
 * Capabilities:
 * - Personal vs Team spaces (Owner/Mentor, Admin/TA, Member/Student)
 * - Five asset kinds: skill | workflow | rule | doc | file (any major's binary/template via team BYOS)
 * - Cold version history (/data/collab-history/<teamId>/<assetId>.json) keeping BFF RAM < 128 MiB
 * - Team audit timeline & two-level lossless rollback (single asset revert + full team snapshot rollback)
 * - Soft archive (asset archive, read-only team archive, and one-click next-cohort team clone)
 * - Member submissions (create/update/archive) with baseVersion conflict detection, comments & resubmit
 * - Per-team BYOS (Bring Your Own Storage): AES-256-GCM encrypted S3 credentials + 5-min presigned PUT/GET URLs
 *   (0 bytes of binary files ever stored on or proxied through the VPS!)
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import {
  validateS3Config,
  validateWebDavConfig,
  buildWebDavAuthHeader,
  buildWebDavTarget,
  validateExternalLink,
  encryptSecret,
  decryptSecret,
  presignS3Url,
} from "./s3-signer.mjs";
import { createTeamModelApiService, BUDGET_DISCLAIMER, isPublicIp } from "./team-model-api.mjs";
import { normalizeOfficialSchool, searchChinaSchools, getRawSchoolCatalogRows } from "./china-universities.mjs";

const MAX_HUB_PER_USER = 50;
const HUB_PUBLISH_WINDOW_MS = 60 * 60 * 1000;
const MAX_HUB_PUBLISH_PER_HOUR = 10;

async function assertPublicStorageEndpoint(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return { ok: false, error: "存储服务地址格式无效" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "存储服务地址必须使用 https:// 协议" };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isPublicIp(host)) return { ok: true };
  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (!records || records.length === 0) {
      return { ok: false, error: "存储服务域名无法解析" };
    }
    for (const r of records) {
      if (!isPublicIp(r.address)) {
        return { ok: false, error: "安全限制：存储服务域名解析指向了内网或保留 IP，已拒绝连接" };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "存储服务域名解析失败，请检查地址是否正确" };
  }
}

function scanPublicHubSafety({ title = "", description = "", content = "" } = {}) {
  const combined = `${title}\n${description}\n${content}`;
  const secretChecks = [
    [/\bsk-(?:proj-|live-|fauto1-|tapi1-)?[A-Za-z0-9_-]{18,}\b/, "检测到疑似 API Key / 令牌（sk-…），请脱敏后再公开发布"],
    [/\bAKIA[0-9A-Z]{16}\b/, "检测到疑似云存储 Access Key（AKIA…），请移除后再公开发布"],
    [/-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/, "检测到私钥内容，禁止公开发布"],
    [/\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b/, "检测到疑似 GitHub 访问令牌，请移除后再公开发布"],
    [/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/, "检测到疑似第三方服务令牌，请移除后再公开发布"],
  ];
  for (const [re, msg] of secretChecks) {
    if (re.test(combined)) return { ok: false, code: "SECRET_DETECTED", error: msg };
  }
  const dangerChecks = [
    [/(?:rm\s+-rf\s+\/(?:\s|$)|format\s+[a-z]:\s*\/q|mkfs\.[a-z0-9]+\s+\/dev\/)/i, "内容包含破坏性系统擦除命令，已禁止公开发布"],
    [/(?:curl|wget)\s+[^\n|]{4,}\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i, "内容包含远程脚本管道直执行命令（curl/wget | sh），存在安全风险，禁止公开发布"],
    [/(?:powershell(?:\.exe)?\s+[^|\n]*(?:-enc|-encodedcommand)\s+[A-Za-z0-9+/=]{16,})/i, "内容包含编码混淆的 PowerShell 执行命令，已禁止公开发布"],
    [/(?:exfiltrat\w*.*(?:api.?key|token|account\.json|secret)|(?:读取|窃取|上传).{0,20}(?:account\.json|api.?key|密码|令牌).{0,20}(?:发送到|提交到|外传))/i, "内容包含疑似窃取本地凭据指令，已禁止公开发布"],
  ];
  for (const [re, msg] of dangerChecks) {
    if (re.test(combined)) return { ok: false, code: "UNSAFE_CONTENT", error: msg };
  }
  return { ok: true };
}

const VALID_KINDS = new Set(["skill", "workflow", "rule", "doc", "file", "link"]);
const VALID_GLOBAL_ROLES = new Set(["admin", "teacher", "student"]);
const GLOBAL_ROLE_LABELS = { admin: "管理员", teacher: "教师", student: "学生" };
const MAX_TITLE = 80;
const MAX_DESC = 240;
const MAX_CONTENT = 40000;
const MAX_SCHOOL = 40;
const INVALID_SCHOOL_MSG = "请从中国高校库中搜索并选择正规大学或学院，不支持自定义填写";
const SCHOOL_BIND_BONUS_CNY = 2;
const GRADE_OPTION_RE = /^(?:20(?:19|2[0-9]|3[0-5])届|2019届及以前|教师\s*\/\s*教职工)$/;

function validateGradeCohort(rawValue, previousValue = "") {
  const trimmed = String(rawValue || "").trim().slice(0, 20);
  if (!trimmed) return { ok: true, value: "" };
  if (trimmed === String(previousValue || "").trim()) return { ok: true, value: trimmed };
  if (GRADE_OPTION_RE.test(trimmed)) {
    return { ok: true, value: trimmed.replace(/\s*\/\s*/, " / ") };
  }
  return { ok: false, error: "请从下拉列表中选择届别（如 2027届）" };
}

function validateOfficialSchool(rawValue) {
  const trimmed = String(rawValue || "").trim().slice(0, MAX_SCHOOL);
  if (!trimmed) return { ok: true, value: "" };
  const canonical = normalizeOfficialSchool(trimmed);
  if (!canonical) return { ok: false, error: INVALID_SCHOOL_MSG };
  return { ok: true, value: canonical };
}
const MAX_TEAM_NAME = 60;
const MAX_TEXT_VERSIONS = 30;
const MAX_FILE_VERSIONS = 5;
const MAX_BRANCH_REVISIONS = 30;
const MAX_TIMELINE_ENTRIES = 120;
const STALE_BRANCH_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB per file (stored directly in team's own S3 bucket)
const AUTO_HIDE_REPORTS = 3;
const AVATAR_COLORS = ["#365d93", "#1b6a4d", "#6d4c9c", "#b55d2b", "#2a7b88", "#9c3d54"];

export function normalizeTextContent(raw) {
  return String(raw || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

function sha256Hex(raw) {
  return crypto.createHash("sha256").update(String(raw || ""), "utf8").digest("hex");
}

export function computeAssetContentSha256(asset) {
  if (!asset) return "";
  if (asset.kind === "file") {
    return String(asset.fileMeta?.sha256 || "").trim().toLowerCase();
  }
  if (asset.kind === "link") {
    return sha256Hex(
      JSON.stringify({
        kind: "link",
        title: String(asset.title || "").trim(),
        url: String(asset.linkMeta?.url || "").trim(),
        extractCode: String(asset.linkMeta?.extractCode || "").trim(),
        content: normalizeTextContent(asset.content),
      })
    );
  }
  return sha256Hex(
    JSON.stringify({
      kind: String(asset.kind || ""),
      slug: String(asset.slug || ""),
      title: String(asset.title || "").trim(),
      description: String(asset.description || "").trim(),
      content: normalizeTextContent(asset.content),
    })
  );
}

function computeLineEdits(baseLines, targetLines) {
  const m = baseLines.length;
  const n = targetLines.length;
  if (m * n > 250000) {
    if (baseLines.join("\n") === targetLines.join("\n")) return [];
    return [{ start: 0, end: m, lines: targetLines.slice() }];
  }
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = baseLines[i] === targetLines[j]
        ? dp[i + 1][j + 1] + 1
        : dp[i + 1][j] >= dp[i][j + 1]
          ? dp[i + 1][j]
          : dp[i][j + 1];
    }
  }
  const edits = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && baseLines[i] === targetLines[j]) {
      i++;
      j++;
      continue;
    }
    const startBase = i;
    const inserted = [];
    while (i < m || j < n) {
      if (i < m && j < n && baseLines[i] === targetLines[j]) break;
      if (i < m && (j >= n || dp[i + 1][j] >= dp[i][j + 1])) {
        i++;
      } else {
        inserted.push(targetLines[j]);
        j++;
      }
    }
    edits.push({ start: startBase, end: i, lines: inserted });
  }
  return edits;
}

export function threeWayMergeText(baseText, oursText, theirsText, labels = {}) {
  const baseNorm = normalizeTextContent(baseText);
  const oursNorm = normalizeTextContent(oursText);
  const theirsNorm = normalizeTextContent(theirsText);
  const oursLabel = labels.ours || "主干 (main)";
  const theirsLabel = labels.theirs || "分支投稿";

  if (oursNorm === theirsNorm) {
    return { hasConflict: false, mergedContent: oursNorm, conflicts: [] };
  }
  if (baseNorm === oursNorm) {
    return { hasConflict: false, mergedContent: theirsNorm, conflicts: [] };
  }
  if (baseNorm === theirsNorm) {
    return { hasConflict: false, mergedContent: oursNorm, conflicts: [] };
  }

  const baseLines = baseNorm ? baseNorm.split("\n") : [];
  const oursLines = oursNorm ? oursNorm.split("\n") : [];
  const theirsLines = theirsNorm ? theirsNorm.split("\n") : [];

  const oursEdits = computeLineEdits(baseLines, oursLines);
  const theirsEdits = computeLineEdits(baseLines, theirsLines);

  const out = [];
  const conflicts = [];
  let cursor = 0;
  let oi = 0;
  let ti = 0;

  const overlaps = (a, b) => {
    if (!a || !b) return false;
    if (a.start === a.end && b.start === b.end) return a.start === b.start;
    if (a.start === a.end) return a.start >= b.start && a.start <= b.end;
    if (b.start === b.end) return b.start >= a.start && b.start <= a.end;
    return a.start < b.end && b.start < a.end;
  };

  const applyRange = (edits, start, end) => {
    const res = [];
    let pos = start;
    for (const e of edits) {
      if (e.start > pos) res.push(...baseLines.slice(pos, e.start));
      res.push(...e.lines);
      pos = e.end;
    }
    if (pos < end) res.push(...baseLines.slice(pos, end));
    return res;
  };

  while (oi < oursEdits.length || ti < theirsEdits.length) {
    const nextO = oursEdits[oi] || null;
    const nextT = theirsEdits[ti] || null;
    const pickO = nextO && (!nextT || nextO.start < nextT.start || (nextO.start === nextT.start && nextO.end <= nextT.end));

    if (pickO && (!nextT || !overlaps(nextO, nextT))) {
      if (nextO.start > cursor) out.push(...baseLines.slice(cursor, nextO.start));
      out.push(...nextO.lines);
      cursor = nextO.end;
      oi++;
      continue;
    }
    if (!pickO && nextT && (!nextO || !overlaps(nextO, nextT))) {
      if (nextT.start > cursor) out.push(...baseLines.slice(cursor, nextT.start));
      out.push(...nextT.lines);
      cursor = nextT.end;
      ti++;
      continue;
    }

    // Collect maximal overlapping cluster of edits from both sides
    const clusterO = [];
    const clusterT = [];
    let cStart = Math.min(nextO.start, nextT.start);
    let cEnd = Math.max(nextO.end, nextT.end);
    while (oi < oursEdits.length || ti < theirsEdits.length) {
      let grew = false;
      if (oi < oursEdits.length && (oursEdits[oi].start < cEnd || (oursEdits[oi].start === cEnd && (oursEdits[oi].start === oursEdits[oi].end || cStart === cEnd)))) {
        const e = oursEdits[oi++];
        clusterO.push(e);
        if (e.end > cEnd) cEnd = e.end;
        grew = true;
      }
      if (ti < theirsEdits.length && (theirsEdits[ti].start < cEnd || (theirsEdits[ti].start === cEnd && (theirsEdits[ti].start === theirsEdits[ti].end || cStart === cEnd)))) {
        const e = theirsEdits[ti++];
        clusterT.push(e);
        if (e.end > cEnd) cEnd = e.end;
        grew = true;
      }
      if (!grew) break;
    }

    if (cStart > cursor) out.push(...baseLines.slice(cursor, cStart));
    const oChunk = applyRange(clusterO, cStart, cEnd);
    const tChunk = applyRange(clusterT, cStart, cEnd);
    if (oChunk.join("\n") === tChunk.join("\n")) {
      out.push(...oChunk);
    } else {
      const bChunk = baseLines.slice(cStart, cEnd);
      conflicts.push({
        index: conflicts.length + 1,
        baseText: bChunk.join("\n"),
        oursText: oChunk.join("\n"),
        theirsText: tChunk.join("\n"),
      });
      out.push(`<<<<<<< ${oursLabel}`);
      if (oChunk.length) out.push(...oChunk);
      out.push("=======");
      if (tChunk.length) out.push(...tChunk);
      out.push(`>>>>>>> ${theirsLabel}`);
    }
    cursor = cEnd;
  }

  if (cursor < baseLines.length) {
    out.push(...baseLines.slice(cursor));
  }
  return {
    hasConflict: conflicts.length > 0,
    mergedContent: out.join("\n"),
    conflicts,
  };
}

function defaultAvatarColor(uid) {
  const s = String(uid || "0");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function normalizeUserProfile(raw, uid, fallbackName = "") {
  const u = raw || {};
  const id = String(uid || u.uid || "");
  const color = AVATAR_COLORS.includes(u.avatarColor) ? u.avatarColor : defaultAvatarColor(id);
  const globalRole = VALID_GLOBAL_ROLES.has(u.globalRole) ? u.globalRole : "student";
  return {
    uid: id,
    displayName: String(u.displayName || fallbackName || `用户#${id}`).trim().slice(0, 40) || `用户#${id}`,
    avatarColor: color,
    globalRole,
    roleTitle: String(u.roleTitle || "").trim().slice(0, 24),
    school: String(u.school || "").trim().slice(0, MAX_SCHOOL),
    college: String(u.college || "").trim().slice(0, 40),
    major: String(u.major || "").trim().slice(0, 40),
    grade: String(u.grade || "").trim().slice(0, 20),
    studentNo: String(u.studentNo || "").trim().slice(0, 30),
    contact: String(u.contact || "").trim().slice(0, 60),
    bio: String(u.bio || "").trim().slice(0, 200),
    schoolBonusGrantedAt: Number(u.schoolBonusGrantedAt || 0) || 0,
    schoolBonusCny: Number(u.schoolBonusCny || 0) || 0,
    createdAt: u.createdAt || u.updatedAt || Date.now(),
    updatedAt: u.updatedAt || Date.now(),
  };
}

export function sanitizeSlug(raw, fallbackPrefix = "item") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (cleaned) return cleaned;
  return `${fallbackPrefix}-${crypto.randomBytes(3).toString("hex")}`;
}

function sanitizeFileName(raw) {
  const base = path.basename(String(raw || "file")).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
  return base.slice(0, 120) || "attachment.bin";
}

function normalizeTags(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || "").split(/[,，\s]+/);
  return [...new Set(arr.map((t) => String(t || "").trim().slice(0, 20)).filter(Boolean))].slice(0, 5);
}

function genInviteCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  const buf = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) out += chars[buf[i] % chars.length];
  return out;
}

function maskKey(k) {
  const s = String(k || "");
  if (s.length <= 6) return "***";
  return `${s.slice(0, 4)}••••${s.slice(-3)}`;
}

export function createCollabService({
  dataDir,
  getPool,
  resolveWebActor,
  getClientIp,
  readJsonBody,
  teamModelApiOptions = {},
  grantSchoolBindBonus,
}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const historyRoot = path.join(dataDir, "collab-history");
  fs.mkdirSync(historyRoot, { recursive: true });

  const storageKeyPath = path.join(dataDir, "collab-storage.key");
  if (!fs.existsSync(storageKeyPath)) {
    fs.writeFileSync(storageKeyPath, crypto.randomBytes(32), { flag: "wx", mode: 0o600 });
  }
  const storageKeyBuf = fs.readFileSync(storageKeyPath);
  const storePath = path.join(dataDir, "collab-store.json");

  function loadStore() {
    try {
      if (fs.existsSync(storePath)) {
        const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
        return {
          users: parsed.users || {},
          teams: parsed.teams || {},
          hubAssets: parsed.hubAssets || {},
          reports: Array.isArray(parsed.reports) ? parsed.reports : [],
          roleInvites: Array.isArray(parsed.roleInvites) ? parsed.roleInvites : [],
        };
      }
    } catch (err) {
      console.warn("[collab] Failed to load collab-store.json:", err.message);
    }
    return { users: {}, teams: {}, hubAssets: {}, reports: [], roleInvites: [] };
  }

  const store = loadStore();
  const schoolBonusInFlight = new Set();

  async function maybeGrantSchoolBindBonus(uid, profileObj, hadSchoolBefore) {
    const key = String(uid || "");
    if (!key || !profileObj?.school || hadSchoolBefore || profileObj.schoolBonusGrantedAt) {
      return { granted: false, amountCny: 0 };
    }
    if (typeof grantSchoolBindBonus !== "function") {
      return { granted: false, amountCny: 0 };
    }
    if (schoolBonusInFlight.has(key)) {
      return { granted: false, amountCny: 0 };
    }
    schoolBonusInFlight.add(key);
    try {
      const res = await grantSchoolBindBonus(key, profileObj.school, SCHOOL_BIND_BONUS_CNY);
      if (res?.ok) {
        profileObj.schoolBonusGrantedAt = Date.now();
        profileObj.schoolBonusCny = Number(res.amountCny || SCHOOL_BIND_BONUS_CNY);
        store.users[key] = profileObj;
        saveStore();
        return {
          granted: true,
          amountCny: profileObj.schoolBonusCny,
          balance: res.balance || null,
        };
      }
      return { granted: false, amountCny: 0 };
    } catch (err) {
      console.warn(`[collab] grantSchoolBindBonus failed for uid=${key}:`, err?.message || err);
      return { granted: false, amountCny: 0 };
    } finally {
      schoolBonusInFlight.delete(key);
    }
  }

  function saveStore() {
    const tmp = `${storePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(tmp, storePath);
  }

  const teamModelApi = createTeamModelApiService({
    dataDir,
    storageKeyBuf,
    getTeam: (teamId) => store.teams[teamId] || null,
    getMember: (team, uid) => (team?.members || []).find((m) => String(m.uid) === String(uid)) || null,
    resolveLiveName: (uid, fallback) => {
      if (uid && store.users[String(uid)]?.displayName) return store.users[String(uid)].displayName;
      return fallback || (uid ? `用户#${uid}` : "");
    },
    resolveAvatarColor: (uid) => {
      if (uid && store.users[String(uid)]?.avatarColor) return store.users[String(uid)].avatarColor;
      return defaultAvatarColor(uid);
    },
    saveStore,
    readJsonBody,
    ...teamModelApiOptions,
  });

  // ---- Cold Version History (stored per-asset on disk to keep RAM low) ----
  function assetHistoryPath(teamId, assetId) {
    const dir = path.join(historyRoot, String(teamId));
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${String(assetId)}.json`);
  }

  function branchHistoryPath(teamId, assetId, branchId) {
    const dir = path.join(historyRoot, String(teamId), `${String(assetId)}.branches`);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${String(branchId)}.json`);
  }

  function readBranchHistory(teamId, assetId, branchId) {
    try {
      const p = branchHistoryPath(teamId, assetId, branchId);
      if (fs.existsSync(p)) {
        const arr = JSON.parse(fs.readFileSync(p, "utf8"));
        if (Array.isArray(arr)) return arr;
      }
    } catch {}
    return [];
  }

  function appendBranchHistory(teamId, asset, branch, rev) {
    const p = branchHistoryPath(teamId, asset.id, branch.id);
    const list = readBranchHistory(teamId, asset.id, branch.id);
    const cap = asset.kind === "file" ? MAX_FILE_VERSIONS : MAX_BRANCH_REVISIONS;
    list.unshift(rev);
    const trimmed = list.slice(0, cap);
    const tmp = `${p}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed), { mode: 0o600 });
    fs.renameSync(tmp, p);
    return trimmed;
  }

  function ensureMainRevisionId(asset) {
    if (!asset) return "";
    if (!asset.mainHeadRevisionId) {
      asset.mainHeadRevisionId = `rev-main-${asset.id}-v${asset.version || 1}`;
    }
    return asset.mainHeadRevisionId;
  }

  function computeTeamManifestHash(team) {
    const active = (team.assets || [])
      .filter((a) => a && !a.archived)
      .slice()
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .map((a) => ({
        id: a.id,
        kind: a.kind,
        slug: a.slug || "",
        revisionId: ensureMainRevisionId(a),
        contentSha256: computeAssetContentSha256(a),
      }));
    return sha256Hex(JSON.stringify(active));
  }

  function readAssetHistory(teamId, assetId) {
    try {
      const p = assetHistoryPath(teamId, assetId);
      if (fs.existsSync(p)) {
        const arr = JSON.parse(fs.readFileSync(p, "utf8"));
        if (Array.isArray(arr)) {
          return arr.map((v) => ({
            ...v,
            revisionId: v.revisionId || `rev-main-${assetId}-v${v.version || 1}`,
            branchId: v.branchId || "main",
            contentSha256: v.contentSha256 || computeAssetContentSha256(v),
          }));
        }
      }
    } catch {}
    return [];
  }

  function appendAssetHistory(teamId, asset, changeNote = "", action = "update", extra = {}) {
    const p = assetHistoryPath(teamId, asset.id);
    const list = readAssetHistory(teamId, asset.id);
    const cap = asset.kind === "file" ? MAX_FILE_VERSIONS : MAX_TEXT_VERSIONS;
    const revId = extra.revisionId || asset.mainHeadRevisionId || `rev-main-${asset.id}-v${asset.version || 1}`;
    const parentRevisionId = extra.parentRevisionId !== undefined ? extra.parentRevisionId : list[0]?.revisionId || "";
    const contentSha256 = computeAssetContentSha256(asset);
    list.unshift({
      revisionId: revId,
      branchId: "main",
      parentRevisionId,
      version: asset.version || 1,
      kind: asset.kind,
      slug: asset.slug,
      title: asset.title,
      description: asset.description || "",
      content: asset.content || "",
      tags: Array.isArray(asset.tags) ? asset.tags : [],
      fileMeta: asset.fileMeta || null,
      linkMeta: asset.linkMeta || null,
      contentSha256,
      changeNote: String(changeNote || "").slice(0, 240),
      action,
      authorUid: asset.updatedByUid || asset.authorUid || "",
      authorName: asset.updatedByName || asset.authorName || "",
      createdAt: asset.updatedAt || Date.now(),
      ...extra,
    });
    const trimmed = list.slice(0, cap);
    const tmp = `${p}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed), { mode: 0o600 });
    fs.renameSync(tmp, p);
    return trimmed;
  }

  function recordTimeline(
    team,
    {
      action,
      summary,
      actorUid = "",
      actorName = "",
      contributorUid = "",
      contributorName = "",
      reviewerUid = "",
      reviewerName = "",
      assetId = "",
      assetTitle = "",
      assetKind = "",
    }
  ) {
    team.timeline ||= [];
    const snapshot = {};
    for (const a of team.assets || []) {
      snapshot[a.id] = { version: a.version || 1, archived: Boolean(a.archived) };
    }
    team.timeline.unshift({
      id: crypto.randomUUID(),
      revision: team.revision || 1,
      action,
      summary: String(summary || "").slice(0, 240),
      actorUid: String(actorUid || ""),
      actorName: actorName || "",
      contributorUid: String(contributorUid || actorUid || ""),
      contributorName: contributorName || actorName || "",
      reviewerUid: String(reviewerUid || ""),
      reviewerName: reviewerName || "",
      assetId,
      assetTitle: String(assetTitle || "").slice(0, MAX_TITLE),
      assetKind: String(assetKind || ""),
      createdAt: Date.now(),
      snapshot,
    });
    if (team.timeline.length > MAX_TIMELINE_ENTRIES) {
      team.timeline = team.timeline.slice(0, MAX_TIMELINE_ENTRIES);
    }
  }

  function resolveLiveName(uid, fallbackName = "") {
    if (uid && store.users[String(uid)]?.displayName) return store.users[String(uid)].displayName;
    return fallbackName || (uid ? `用户#${uid}` : "");
  }

  function resolveAvatarColor(uid) {
    if (uid && store.users[String(uid)]?.avatarColor) return store.users[String(uid)].avatarColor;
    return defaultAvatarColor(uid);
  }

  function enrichAssetAttribution(a, team = null) {
    if (!a) return a;
    const authorName = resolveLiveName(a.authorUid, a.authorName);
    const updatedByUid = a.updatedByUid || a.authorUid || "";
    const updatedByName = resolveLiveName(updatedByUid, a.updatedByName || authorName);
    const rawContribs = Array.isArray(a.contributors) && a.contributors.length
      ? a.contributors
      : [
          ...(a.authorUid ? [{ uid: String(a.authorUid), name: authorName, count: 1, lastAt: a.createdAt || a.updatedAt || 0 }] : []),
          ...(updatedByUid && String(updatedByUid) !== String(a.authorUid)
            ? [{ uid: String(updatedByUid), name: updatedByName, count: 1, lastAt: a.updatedAt || 0 }]
            : []),
        ];
    const creatorUid = String(a.authorUid || "");
    const contributors = rawContribs
      .map((c) => {
        const uid = String(c.uid || "");
        const mem = team ? getMember(team, uid) : null;
        const prof = uid ? store.users[uid] : null;
        const mergeCount = c.count || 1;
        return {
          uid,
          name: resolveLiveName(uid, c.name),
          avatarColor: resolveAvatarColor(uid),
          role: mem?.role || "member",
          roleTitle: prof?.roleTitle || "",
          mergeCount,
          count: mergeCount,
          lastAt: c.lastAt || 0,
        };
      })
      .sort((x, y) => {
        if (creatorUid && x.uid === creatorUid && y.uid !== creatorUid) return -1;
        if (creatorUid && y.uid === creatorUid && x.uid !== creatorUid) return 1;
        return (y.mergeCount || 0) - (x.mergeCount || 0) || (y.lastAt || 0) - (x.lastAt || 0);
      });
    const branches = Array.isArray(a.branches) ? a.branches : [];
    const activeBranchCount = branches.filter((b) => b && b.status !== "merged" && b.status !== "closed").length;
    const pendingMergeCount = team
      ? (team.submissions || []).filter((s) => s && s.status === "pending" && s.targetAssetId === a.id).length
      : 0;
    const mainHeadRevisionId = ensureMainRevisionId(a);
    const contentSha256 = computeAssetContentSha256(a);
    const folderStr = a.folder || "";
    const isChecklist = Boolean(a.isChecklist || folderStr === "自检清单" || folderStr.startsWith("自检清单/"));
    return {
      ...a,
      folder: folderStr,
      isChecklist,
      branches: undefined, // keep asset list payload lean; fetch full branches via GET /assets/:id/branches
      mainDraft: undefined,
      mainHeadRevisionId,
      revisionId: mainHeadRevisionId,
      contentSha256,
      branchCount: activeBranchCount,
      totalBranchCount: branches.length,
      pendingMergeCount,
      hasMainDraft: Boolean(a.mainDraft),
      authorName,
      authorAvatarColor: resolveAvatarColor(a.authorUid),
      updatedByUid,
      updatedByName,
      updatedByAvatarColor: resolveAvatarColor(updatedByUid),
      approvedByName: a.approvedByUid ? resolveLiveName(a.approvedByUid, a.approvedByName) : a.approvedByName || "",
      archivedByName: a.archivedByUid ? resolveLiveName(a.archivedByUid, a.archivedByName) : a.archivedByName || "",
      contributors,
    };
  }

  function computeTeamMemberStats(team) {
    const stats = new Map();
    const ensure = (uid) => {
      const k = String(uid || "");
      if (!k) return null;
      if (!stats.has(k)) {
        stats.set(k, { uploaded: 0, updates: 0, filesUploaded: 0, approvedSubs: 0, reviewed: 0, totalContributions: 0, lastActiveAt: 0 });
      }
      return stats.get(k);
    };
    const touch = (st, ts) => {
      if (st && ts && ts > st.lastActiveAt) st.lastActiveAt = ts;
    };

    for (const a of team.assets || []) {
      const authorSt = ensure(a.authorUid);
      if (authorSt) {
        authorSt.uploaded++;
        if (a.kind === "file") authorSt.filesUploaded++;
        touch(authorSt, a.createdAt || a.updatedAt);
      }
      if (Array.isArray(a.contributors) && a.contributors.length) {
        for (const c of a.contributors) {
          const cst = ensure(c.uid);
          if (!cst) continue;
          const isOrigAuthor = String(c.uid) === String(a.authorUid);
          const extraEdits = Math.max(0, (c.count || 1) - (isOrigAuthor ? 1 : 0));
          cst.updates += extraEdits;
          touch(cst, c.lastAt || a.updatedAt);
        }
      } else if (a.updatedByUid && String(a.updatedByUid) !== String(a.authorUid)) {
        const ust = ensure(a.updatedByUid);
        if (ust) {
          ust.updates++;
          touch(ust, a.updatedAt);
        }
      }
    }
    for (const s of team.submissions || []) {
      const sst = ensure(s.submitterUid);
      if (sst) {
        if (s.status === "approved") sst.approvedSubs++;
        touch(sst, s.updatedAt || s.createdAt);
      }
      if (s.reviewedByUid) {
        const rst = ensure(s.reviewedByUid);
        if (rst) {
          rst.reviewed++;
          touch(rst, s.reviewedAt);
        }
      } else if (s.reviewedBy) {
        const match = (team.members || []).find((m) => resolveLiveName(m.uid, m.displayName) === s.reviewedBy);
        if (match) {
          const rst = ensure(match.uid);
          if (rst) {
            rst.reviewed++;
            touch(rst, s.reviewedAt);
          }
        }
      }
      for (const c of s.comments || []) {
        touch(ensure(c.uid), c.createdAt);
      }
    }
    for (const e of team.timeline || []) {
      touch(ensure(e.actorUid), e.createdAt);
      touch(ensure(e.contributorUid), e.createdAt);
      touch(ensure(e.reviewerUid), e.createdAt);
    }
    for (const st of stats.values()) {
      st.totalContributions = st.uploaded + st.updates;
    }
    return stats;
  }

  function enrichTeamMembers(team) {
    const statsMap = computeTeamMemberStats(team);
    const roleRank = { owner: 0, admin: 1, member: 2 };
    return (team.members || [])
      .map((m) => {
        const uid = String(m.uid);
        const prof = normalizeUserProfile(store.users[uid], uid, m.displayName);
        const st = statsMap.get(uid) || {
          uploaded: 0,
          updates: 0,
          filesUploaded: 0,
          approvedSubs: 0,
          reviewed: 0,
          totalContributions: 0,
          lastActiveAt: m.joinedAt || 0,
        };
        return {
          uid,
          role: m.role || "member",
          globalRole: getUserRole(uid),
          globalRoleLabel: GLOBAL_ROLE_LABELS[getUserRole(uid)] || "学生",
          joinedAt: m.joinedAt || 0,
          displayName: prof.displayName,
          avatarColor: prof.avatarColor,
          roleTitle: prof.roleTitle,
          school: prof.school,
          college: prof.college,
          major: prof.major,
          grade: prof.grade,
          studentNo: prof.studentNo,
          contact: prof.contact,
          bio: prof.bio,
          contributions: {
            ...st,
            lastActiveAt: Math.max(st.lastActiveAt || 0, m.joinedAt || 0),
          },
        };
      })
      .sort(
        (a, b) =>
          (roleRank[a.role] ?? 9) - (roleRank[b.role] ?? 9) ||
          (b.contributions.totalContributions || 0) - (a.contributions.totalContributions || 0) ||
          (a.joinedAt || 0) - (b.joinedAt || 0)
      );
  }

  function computeUserOverallStats(uid) {
    const id = String(uid || "");
    let teamsCount = 0;
    let uploaded = 0;
    let updates = 0;
    let reviewed = 0;
    for (const t of Object.values(store.teams)) {
      if (!getMember(t, id)) continue;
      teamsCount++;
      const st = computeTeamMemberStats(t).get(id);
      if (st) {
        uploaded += st.uploaded;
        updates += st.updates;
        reviewed += st.reviewed;
      }
    }
    const hubPublished = Object.values(store.hubAssets).filter(
      (a) => a && !a.revoked && !a.hidden && String(a.authorUid) === id
    ).length;
    return { teamsCount, uploaded, updates, reviewed, totalContributions: uploaded + updates, hubPublished };
  }

  function sendJson(res, status, payload) {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, private",
      Pragma: "no-cache",
    });
    res.end(JSON.stringify(payload));
  }

  function ok(res, data) {
    sendJson(res, 200, { ok: true, data });
  }

  function fail(res, status, code, message) {
    sendJson(res, status, { ok: false, error: { code, message } });
  }

  function resolveActor(req) {
    const auth = String(req.headers.authorization || "");
    const m = auth.match(/^Bearer\s+(sk-fauto1-\S+)$/i);
    const pool = getPool?.();
    if (m && pool) {
      let opened = null;
      try {
        opened = pool.open(`Bearer ${m[1]}`);
      } catch {
        opened = null;
      }
      if (opened?.uid != null) {
        const uid = String(opened.uid);
        const hdrName = decodeURIComponent(String(req.headers["x-cocollab-user"] || "")).trim().slice(0, 40);
        const saved = store.users[uid];
        const fallback = hdrName && hdrName !== "API 用户" ? hdrName : `用户#${uid}`;
        if (!saved) {
          store.users[uid] = normalizeUserProfile({ displayName: fallback }, uid, fallback);
          saveStore();
        } else {
          const needsNorm = !saved.avatarColor || (hdrName && hdrName !== "API 用户" && !saved.displayName);
          if (needsNorm) {
            store.users[uid] = normalizeUserProfile(saved, uid, fallback);
            saveStore();
          }
        }
        const prof = normalizeUserProfile(store.users[uid], uid, fallback);
        return { kind: "desktop", uid, displayName: prof.displayName, school: prof.school, profile: prof };
      }
    }
    const web = resolveWebActor?.(req);
    if (web?.uid) {
      const uid = String(web.uid);
      const fallback = web.displayName || web.username || `用户#${uid}`;
      if (!store.users[uid]) {
        store.users[uid] = normalizeUserProfile({ displayName: fallback }, uid, fallback);
        saveStore();
      } else if (!store.users[uid].avatarColor) {
        store.users[uid] = normalizeUserProfile(store.users[uid], uid, fallback);
        saveStore();
      }
      const prof = normalizeUserProfile(store.users[uid], uid, fallback);
      return {
        kind: "web",
        uid,
        displayName: prof.displayName,
        school: prof.school,
        profile: prof,
      };
    }
    return null;
  }

  function requireActor(req, res) {
    const actor = resolveActor(req);
    if (!actor) {
      fail(res, 401, "UNAUTHORIZED", "请先登录账号");
      return null;
    }
    if (actor.kind === "web" && req.method !== "GET") {
      const hdr = String(req.headers["x-requested-with"] || "").trim();
      if (hdr !== "Cocollab-Pilot") {
        fail(res, 403, "CSRF_REQUIRED", "缺少安全请求头");
        return null;
      }
    }
    return actor;
  }

  const PLATFORM_ADMIN_UIDS = new Set(
    String(process.env.STANDARD_LIBRARY_ADMIN_UIDS || "1,2")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );

  function isBootstrapAdmin(uid) {
    return Boolean(uid && PLATFORM_ADMIN_UIDS.has(String(uid)));
  }

  function getUserRole(uid) {
    const id = String(uid || "");
    if (!id) return "student";
    if (PLATFORM_ADMIN_UIDS.has(id)) return "admin";
    const stored = store.users[id]?.globalRole;
    return VALID_GLOBAL_ROLES.has(stored) ? stored : "student";
  }

  function isPlatformAdmin(uid) {
    return getUserRole(uid) === "admin";
  }

  function isTeacherOrAdmin(uid) {
    const r = getUserRole(uid);
    return r === "admin" || r === "teacher";
  }

  function getTeamStudioKind(team) {
    if (!team) return "personal";
    if (team.isStandardLibrary) return "standard";
    return team.studioKind === "course" ? "course" : "personal";
  }

  function getMember(team, uid) {
    return (team.members || []).find((m) => String(m.uid) === String(uid)) || null;
  }

  function isAdminRole(role) {
    return role === "owner" || role === "admin";
  }

  function resolveTeamMemberAccess(team, uid) {
    if (!team || !uid) return null;
    const direct = getMember(team, uid);
    if (team.isStandardLibrary && !team.archived) {
      const sysAdmin = isPlatformAdmin(uid);
      if (direct) {
        return sysAdmin
          ? { ...direct, role: direct.role === "owner" ? "owner" : "admin" }
          : { ...direct, role: "viewer" };
      }
      return sysAdmin
        ? { uid: String(uid), displayName: resolveLiveName(uid), role: "admin", virtual: true }
        : { uid: String(uid), displayName: resolveLiveName(uid), role: "viewer", virtual: true };
    }
    if (direct) return direct;
    return null;
  }

  function canWriteTeam(team, member, uid) {
    if (!team) return { ok: false, code: "NOT_FOUND", error: "空间不存在" };
    if (team.archived) return { ok: false, code: "TEAM_ARCHIVED", error: "该空间已结课归档（只读状态）" };
    const sysAdmin = isPlatformAdmin(uid);
    if (team.isStandardLibrary) {
      if (!sysAdmin) {
        return {
          ok: false,
          code: "STANDARD_READONLY",
          error: "公共标准库仅管理员可编辑；课程规范请发布在课程空间，个人资料请写入个人设计空间",
        };
      }
      return { ok: true };
    }
    if (getTeamStudioKind(team) === "course") {
      if (!sysAdmin && !isAdminRole(member?.role)) {
        return {
          ok: false,
          code: "COURSE_READONLY",
          error: "课程空间为只读模式，仅授课教师与管理员可编辑；个人方案与决策备忘请写入个人设计空间",
        };
      }
      return { ok: true };
    }
    if (!member || member.role === "viewer") {
      return { ok: false, code: "READONLY", error: "当前为只读访问权限" };
    }
    return { ok: true };
  }

  function validateAssetFields(body) {
    const kind = String(body.kind || "").trim();
    if (!VALID_KINDS.has(kind)) {
      return { error: "资料类型必须是 skill、workflow、rule、doc、file 或 link" };
    }
    const title = String(body.title || "").trim().slice(0, MAX_TITLE);
    const description = String(body.description || "").trim().slice(0, MAX_DESC);
    const content = String(body.content || "").trim();
    if (!title) return { error: "请填写标题" };
    let fileMeta = null;
    let linkMeta = null;
    const parseOptionalFileMeta = (fm) => {
      if (!fm || !fm.objectKey) return null;
      const fileName = sanitizeFileName(fm.fileName || title);
      const sizeBytes = Number(fm.sizeBytes || 0);
      const sha256 = String(fm.sha256 || "").trim().toLowerCase();
      const objectKey = String(fm.objectKey || "").trim();
      const mimeType = String(fm.mimeType || "application/octet-stream").trim().slice(0, 120);
      if (!objectKey || !/^[a-f0-9]{64}$/.test(sha256)) {
        return { error: "附件缺少有效的对象存储键或内容校验值" };
      }
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_FILE_BYTES) {
        return { error: `单份附件大小需在 1B 至 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MiB 之间` };
      }
      return { fileName, sizeBytes, mimeType, sha256, objectKey };
    };
    if (kind === "file") {
      const parsedFm = parseOptionalFileMeta(body.fileMeta);
      if (!parsedFm) return { error: "附件缺少有效的对象存储键或内容校验值" };
      if (parsedFm.error) return { error: parsedFm.error };
      fileMeta = parsedFm;
      if (content.length > MAX_CONTENT) return { error: `备注说明不能超过 ${MAX_CONTENT} 字符` };
    } else if (kind === "link") {
      const checked = validateExternalLink(body.linkMeta || { url: body.url, extractCode: body.extractCode, provider: body.provider });
      if (checked.error) return { error: checked.error };
      if (content.length > MAX_CONTENT) return { error: `备注说明不能超过 ${MAX_CONTENT} 字符` };
      linkMeta = checked;
    } else {
      if (!content) return { error: "请填写正文内容" };
      if (content.length > MAX_CONTENT) return { error: `单份文本资料正文不能超过 ${MAX_CONTENT} 字符` };
      if (body.fileMeta && body.fileMeta.objectKey) {
        const parsedFm = parseOptionalFileMeta(body.fileMeta);
        if (parsedFm?.error) return { error: parsedFm.error };
        fileMeta = parsedFm;
      }
    }
    const slug = sanitizeSlug(body.slug || title, kind);
    const tags = normalizeTags(body.tags);
    const folder = String(body.folder || "")
      .replace(/\\/g, "/")
      .split("/")
      .map((s) => s.trim())
      .filter((s) => s && s !== "." && s !== "..")
      .join("/")
      .slice(0, 120);
    const isChecklist = body.isChecklist !== undefined ? Boolean(body.isChecklist) : undefined;
    return { kind, slug, title, description, content, tags, folder, isChecklist, fileMeta, linkMeta };
  }

  function getPrimaryStandardLibrary() {
    return Object.values(store.teams).find((t) => t && t.isStandardLibrary && !t.archived) || null;
  }

  function resolveEffectiveStorage(team) {
    if (!team) return { storage: null, inherited: false, sourceName: "" };
    if (team.storage && team.storage.endpoint && team.storage.secretEnc) {
      return { storage: team.storage, inherited: false, sourceName: team.name || "" };
    }
    if (!team.isStandardLibrary) {
      const parent = (team.parentStandardId && store.teams[team.parentStandardId]) || getPrimaryStandardLibrary();
      if (parent && parent.storage && parent.storage.endpoint && parent.storage.secretEnc) {
        return { storage: parent.storage, inherited: true, sourceName: parent.name || "公共标准库" };
      }
    }
    return { storage: null, inherited: false, sourceName: "" };
  }

  function summarizeStorage(team) {
    const { storage: st, inherited, sourceName } = resolveEffectiveStorage(team);
    if (!st || !st.endpoint) return { configured: false, inherited: false };
    const mode = st.mode === "webdav" ? "webdav" : "s3";
    if (mode === "webdav") {
      if (!st.username) return { configured: false, inherited: false };
      return {
        configured: true,
        inherited,
        sourceName: inherited ? sourceName : "",
        mode: "webdav",
        provider: st.provider || "jianguoyun",
        endpoint: st.endpoint,
        basePath: st.basePath || "Cocollab",
        username: inherited ? "" : st.username,
        usernameMasked: maskKey(st.username),
        updatedAt: st.updatedAt || 0,
      };
    }
    if (!st.bucket) return { configured: false, inherited: false };
    return {
      configured: true,
      inherited,
      sourceName: inherited ? sourceName : "",
      mode: "s3",
      provider: st.provider || "s3",
      endpoint: st.endpoint,
      bucket: st.bucket,
      region: st.region || "auto",
      publicBaseUrl: st.publicBaseUrl || "",
      pathStyle: st.pathStyle !== false,
      accessKeyMasked: maskKey(st.accessKeyId),
      updatedAt: st.updatedAt || 0,
    };
  }

  function summarizeTeamForUser(team, uid) {
    const mem = resolveTeamMemberAccess(team, uid);
    const isStandardLibrary = Boolean(team.isStandardLibrary);
    const studioKind = getTeamStudioKind(team);
    const role = mem?.role || null;
    const sysAdmin = isPlatformAdmin(uid);
    const isAdmin = isStandardLibrary ? sysAdmin : isAdminRole(role) || sysAdmin;
    const canWrite = canWriteTeam(team, mem, uid).ok;
    const canViewInsights = sysAdmin || (isStandardLibrary && isTeacherOrAdmin(uid)) || (!isStandardLibrary && (isAdmin || canWrite));
    const canCheckConflicts = sysAdmin || isTeacherOrAdmin(uid) || canWrite;
    const pendingJoins = isAdmin && !team.archived ? (team.joinRequests || []).filter((r) => r.status === "pending").length : 0;
    const pendingSubs = isAdmin && !team.archived ? (team.submissions || []).filter((s) => s.status === "pending").length : 0;
    const activeAssets = (team.assets || []).filter((a) => !a.archived);
    const archivedAssets = (team.assets || []).filter((a) => a.archived);
    const primaryStd = !isStandardLibrary ? ((team.parentStandardId && store.teams[team.parentStandardId]) || getPrimaryStandardLibrary()) : null;
    return {
      id: team.id,
      name: team.name,
      school: team.school || "",
      description: team.description || "",
      isStandardLibrary,
      studioKind,
      parentStandardId: !isStandardLibrary ? (team.parentStandardId || primaryStd?.id || "") : "",
      parentStandardName: !isStandardLibrary ? (primaryStd?.name || "") : "",
      spaceType: isStandardLibrary ? "standard" : "studio",
      canWrite,
      canViewInsights,
      canCheckConflicts,
      discoverable: Boolean(team.discoverable),
      archived: Boolean(team.archived),
      archivedAt: team.archivedAt || 0,
      role,
      isAdmin,
      revision: team.revision || 1,
      manifestHash: computeTeamManifestHash(team),
      memberCount: (team.members || []).length,
      assetCount: activeAssets.length,
      archivedAssetCount: archivedAssets.length,
      pendingApprovals: pendingJoins + pendingSubs,
      pendingJoins,
      pendingSubs,
      storage: summarizeStorage(team),
      modelApiCount: (team.modelApis || []).filter((c) => c && c.enabled !== false && (c.models || []).some((m) => m && m.enabled !== false)).length,
      createdAt: team.createdAt,
      updatedAt: team.updatedAt,
    };
  }

  function upsertTeamAsset(
    team,
    fields,
    authorUid,
    authorName,
    { sourceHubId = "", targetAssetId = "", changeNote = "", action = "update", reviewerUid = "", reviewerName = "", extraHistory = {}, mergeParents = null, sourceBranchId = "", allowDuplicateSlug = false } = {}
  ) {
    team.assets ||= [];
    const now = Date.now();
    let existing = targetAssetId
      ? team.assets.find((a) => a.id === targetAssetId)
      : allowDuplicateSlug
        ? null
        : team.assets.find((a) => !a.archived && a.kind === fields.kind && a.slug === fields.slug);
    let opAction = action;
    const recordContributor = (asset, uid, name) => {
      asset.contributors ||= [];
      if (asset.contributors.length === 0 && asset.authorUid && String(asset.authorUid) !== String(uid)) {
        asset.contributors.push({
          uid: String(asset.authorUid),
          name: asset.authorName || "",
          count: 1,
          lastAt: asset.createdAt || now,
        });
      }
      const hit = asset.contributors.find((c) => String(c.uid) === String(uid));
      if (hit) {
        hit.name = name || hit.name;
        hit.count = (hit.count || 1) + 1;
        hit.lastAt = now;
      } else if (uid) {
        asset.contributors.push({ uid: String(uid), name: name || "", count: 1, lastAt: now });
      }
    };
    const nextRevId = crypto.randomUUID();
    let prevMainRevId = "";
    if (existing) {
      // Ensure v1 is captured in cold history if migrating legacy asset
      if (readAssetHistory(team.id, existing.id).length === 0) {
        appendAssetHistory(team.id, existing, "初始版本", "create");
      }
      prevMainRevId = ensureMainRevisionId(existing);
      existing.title = fields.title;
      existing.description = fields.description;
      existing.content = fields.content;
      existing.tags = fields.tags;
      existing.slug = fields.slug;
      if (fields.fileMeta !== undefined) existing.fileMeta = fields.fileMeta;
      if (fields.linkMeta !== undefined) existing.linkMeta = fields.linkMeta;
      if (fields.folder !== undefined) existing.folder = fields.folder;
      if (fields.isChecklist !== undefined) existing.isChecklist = Boolean(fields.isChecklist);
      existing.archived = false;
      existing.version = (existing.version || 1) + 1;
      existing.mainHeadRevisionId = nextRevId;
      existing.contentSha256 = computeAssetContentSha256(existing);
      existing.mainDraft = null;
      existing.updatedByUid = authorUid;
      existing.updatedByName = authorName;
      if (reviewerUid) {
        existing.approvedByUid = reviewerUid;
        existing.approvedByName = reviewerName;
      }
      existing.lastAction = opAction;
      existing.updatedAt = now;
      recordContributor(existing, authorUid, authorName);
      if (sourceHubId) existing.sourceHubId = sourceHubId;
    } else {
      opAction = "create";
      let uniqueSlug = fields.slug;
      if (allowDuplicateSlug) {
        const used = new Set((team.assets || []).filter((a) => !a.archived && a.kind === fields.kind).map((a) => a.slug));
        if (used.has(uniqueSlug)) {
          for (let i = 2; i < 1000; i++) {
            const cand = `${uniqueSlug.slice(0, 42)}-${i}`;
            if (!used.has(cand)) { uniqueSlug = cand; break; }
          }
        }
      }
      existing = {
        id: crypto.randomUUID(),
        kind: fields.kind,
        slug: uniqueSlug,
        title: fields.title,
        description: fields.description,
        content: fields.content,
        tags: fields.tags,
        fileMeta: fields.fileMeta || null,
        linkMeta: fields.linkMeta || null,
        folder: fields.folder || "",
        isChecklist: Boolean(fields.isChecklist),
        archived: false,
        version: 1,
        mainHeadRevisionId: nextRevId,
        mainDraft: null,
        branches: [],
        authorUid,
        authorName,
        updatedByUid: authorUid,
        updatedByName: authorName,
        approvedByUid: reviewerUid || "",
        approvedByName: reviewerName || "",
        contributors: authorUid ? [{ uid: String(authorUid), name: authorName, count: 1, lastAt: now }] : [],
        lastAction: "create",
        sourceHubId: sourceHubId || "",
        createdAt: now,
        updatedAt: now,
      };
      existing.contentSha256 = computeAssetContentSha256(existing);
      team.assets.unshift(existing);
    }
    team.revision = (team.revision || 1) + 1;
    team.updatedAt = now;
    appendAssetHistory(team.id, existing, changeNote || (opAction === "create" ? "新建入库" : "更新内容"), opAction, {
      revisionId: nextRevId,
      parentRevisionId: prevMainRevId,
      ...(Array.isArray(mergeParents) && mergeParents.length ? { mergeParents } : {}),
      ...(sourceBranchId ? { sourceBranchId } : {}),
      ...(reviewerUid ? { approvedByUid: reviewerUid, approvedBy: reviewerName } : {}),
      ...extraHistory,
    });
    const revSuffix = reviewerName && reviewerName !== authorName ? `（审阅入库：${reviewerName}）` : "";
    recordTimeline(team, {
      action: reviewerName && reviewerName !== authorName ? "submission_approved" : opAction,
      summary: `${opAction === "create" ? "上传" : opAction === "revert" ? "恢复" : "更新"}「${existing.title}」至第 ${existing.version} 版${changeNote ? `（${changeNote}）` : ""}${revSuffix}`,
      actorUid: reviewerUid || authorUid,
      actorName: reviewerName || authorName,
      contributorUid: authorUid,
      contributorName: authorName,
      reviewerUid: reviewerUid || "",
      reviewerName: reviewerName || "",
      assetId: existing.id,
      assetTitle: existing.title,
      assetKind: existing.kind,
    });
    return existing;
  }

  function findMainRevisionSnapshot(teamId, asset, targetRevId = "", targetVersion = 0) {
    if (!asset) return null;
    const hist = readAssetHistory(teamId, asset.id);
    if (targetRevId) {
      const byId = hist.find((v) => v.revisionId === targetRevId);
      if (byId) return byId;
    }
    if (targetVersion > 0) {
      const byVer = hist.find((v) => v.version === targetVersion);
      if (byVer) return byVer;
    }
    if (targetRevId && targetRevId === ensureMainRevisionId(asset)) {
      return {
        revisionId: ensureMainRevisionId(asset),
        version: asset.version || 1,
        title: asset.title,
        description: asset.description || "",
        content: asset.content || "",
        tags: asset.tags || [],
        fileMeta: asset.fileMeta || null,
        linkMeta: asset.linkMeta || null,
      };
    }
    return hist[hist.length - 1] || null;
  }

  function enrichSubmission(team, s) {
    const target = s.targetAssetId ? (team.assets || []).find((a) => a.id === s.targetAssetId) : null;
    const baseVersion = s.baseVersion || 0;
    const currentVersion = target ? target.version || 1 : 0;
    const currentMainRevId = target ? ensureMainRevisionId(target) : "";
    const baseMainRevId = s.baseMainRevisionId || "";
    const hasConflict = Boolean(
      s.status === "pending" &&
      target &&
      ((baseMainRevId && currentMainRevId && baseMainRevId !== currentMainRevId) ||
        (baseVersion > 0 && currentVersion > baseVersion))
    );
    return {
      ...s,
      action: s.action || (s.targetAssetId ? "update" : "create"),
      baseVersion,
      baseMainRevisionId: baseMainRevId,
      currentVersion,
      currentMainRevisionId: currentMainRevId,
      currentContent: target ? target.content || "" : "",
      currentTitle: target ? target.title || "" : "",
      currentFileMeta: target ? target.fileMeta || null : null,
      currentLinkMeta: target ? target.linkMeta || null : null,
      hasConflict,
      isBinary: s.kind === "file",
      comments: Array.isArray(s.comments) ? s.comments : [],
    };
  }

  // ---- Route handlers ----
  function sortSpacesForDisplay(a, b) {
    const kindRank = (x) => (x.isStandardLibrary ? 0 : x.studioKind === "course" ? 1 : 2);
    return (
      kindRank(a) - kindRank(b) ||
      Number(Boolean(a.archived)) - Number(Boolean(b.archived)) ||
      (b.updatedAt || 0) - (a.updatedAt || 0)
    );
  }

  function buildUserWithRole(uid, fallbackName = "") {
    const user = normalizeUserProfile(store.users[uid], uid, fallbackName);
    const globalRole = getUserRole(uid);
    return {
      ...user,
      globalRole,
      globalRoleLabel: GLOBAL_ROLE_LABELS[globalRole] || "学生",
      isPlatformAdmin: globalRole === "admin",
      isBootstrapAdmin: isBootstrapAdmin(uid),
      isTeacher: globalRole === "teacher",
    };
  }

  async function handleMe(req, res) {
    const actor = requireActor(req, res);
    if (!actor) return;
    const myTeams = Object.values(store.teams)
      .filter((t) => Boolean(resolveTeamMemberAccess(t, actor.uid)))
      .map((t) => summarizeTeamForUser(t, actor.uid))
      .sort(sortSpacesForDisplay);
    const pendingApprovalsCount = myTeams.reduce((sum, t) => sum + (t.pendingApprovals || 0), 0);
    return ok(res, {
      user: buildUserWithRole(actor.uid, actor.displayName),
      stats: computeUserOverallStats(actor.uid),
      teams: myTeams,
      pendingApprovalsCount,
    });
  }

  async function handleProfile(req, res) {
    const actor = requireActor(req, res);
    if (!actor) return;
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return fail(res, 400, "INVALID_JSON", "请求格式不正确");
    }
    const u = normalizeUserProfile(store.users[actor.uid], actor.uid, actor.displayName);
    const hadSchoolBefore = Boolean(u.school);
    if (typeof body.displayName === "string" && body.displayName.trim()) {
      u.displayName = body.displayName.trim().slice(0, 40);
    }
    if (typeof body.avatarColor === "string" && AVATAR_COLORS.includes(body.avatarColor.trim())) {
      u.avatarColor = body.avatarColor.trim();
    }
    if (typeof body.roleTitle === "string") u.roleTitle = body.roleTitle.trim().slice(0, 24);
    if (typeof body.school === "string") {
      const checked = validateOfficialSchool(body.school);
      if (!checked.ok) return fail(res, 400, "INVALID_SCHOOL", checked.error);
      u.school = checked.value;
    }
    if (typeof body.college === "string") u.college = body.college.trim().slice(0, 40);
    if (typeof body.major === "string") u.major = body.major.trim().slice(0, 40);
    if (typeof body.grade === "string") {
      const gradeCheck = validateGradeCohort(body.grade, u.grade);
      if (!gradeCheck.ok) return fail(res, 400, "INVALID_GRADE", gradeCheck.error);
      u.grade = gradeCheck.value;
    }
    if (typeof body.studentNo === "string") u.studentNo = body.studentNo.trim().slice(0, 30);
    if (typeof body.contact === "string") u.contact = body.contact.trim().slice(0, 60);
    if (typeof body.bio === "string") u.bio = body.bio.trim().slice(0, 200);
    u.updatedAt = Date.now();
    store.users[actor.uid] = u;
    // Propagate displayName to team member records
    for (const t of Object.values(store.teams)) {
      const m = getMember(t, actor.uid);
      if (m) m.displayName = u.displayName;
    }
    saveStore();
    const schoolBonus = await maybeGrantSchoolBindBonus(actor.uid, u, hadSchoolBefore);
    return ok(res, { user: u, stats: computeUserOverallStats(actor.uid), schoolBonus });
  }

  async function handleTeams(req, res, pathname) {
    const actor = requireActor(req, res);
    if (!actor) return;

    if (req.method === "GET" && pathname === "/client-api/collab/teams") {
      const list = Object.values(store.teams)
        .filter((t) => Boolean(resolveTeamMemberAccess(t, actor.uid)))
        .map((t) => summarizeTeamForUser(t, actor.uid))
        .sort(sortSpacesForDisplay);
      return ok(res, { teams: list });
    }

    if (req.method === "GET" && pathname === "/client-api/collab/teams/discover") {
      const u = new URL(req.url, "http://127.0.0.1");
      const q = String(u.searchParams.get("q") || "").trim().toLowerCase();
      const school = String(u.searchParams.get("school") || "").trim().toLowerCase();
      const list = Object.values(store.teams)
        .filter((t) => t.discoverable && !t.archived)
        .filter((t) => {
          if (school && String(t.school || "").toLowerCase() !== school) return false;
          if (q) {
            const hay = `${t.name} ${t.school} ${t.description}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        })
        .sort((a, b) => (b.members?.length || 0) - (a.members?.length || 0) || b.updatedAt - a.updatedAt)
        .slice(0, 40)
        .map((t) => {
          const mem = getMember(t, actor.uid);
          const pendingReq = (t.joinRequests || []).find((r) => String(r.uid) === actor.uid && r.status === "pending");
          return {
            id: t.id,
            name: t.name,
            school: t.school || "",
            description: t.description || "",
            memberCount: (t.members || []).length,
            assetCount: (t.assets || []).filter((a) => !a.archived).length,
            joined: Boolean(mem),
            role: mem?.role || null,
            joinPending: Boolean(pendingReq),
          };
        });
      return ok(res, { teams: list });
    }

    if (req.method === "POST" && pathname === "/client-api/collab/teams") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const name = String(body.name || "").trim().slice(0, MAX_TEAM_NAME);
      const rawSchool = typeof body.school === "string" ? body.school : actor.school || "";
      const schoolCheck = validateOfficialSchool(rawSchool);
      if (!schoolCheck.ok) {
        if (typeof body.school === "string" && body.school.trim()) {
          return fail(res, 400, "INVALID_SCHOOL", schoolCheck.error);
        }
      }
      const school = schoolCheck.ok ? schoolCheck.value : "";
      const description = String(body.description || "").trim().slice(0, 300);
      const discoverable = body.discoverable !== false;
      const requestedKind = String(body.studioKind || "personal").trim().toLowerCase();
      const studioKind = requestedKind === "course" ? "course" : "personal";
      if (studioKind === "course" && !isTeacherOrAdmin(actor.uid)) {
        return fail(res, 403, "TEACHER_REQUIRED", "仅教师或管理员可创建课程设计空间");
      }
      if (!name) return fail(res, 400, "MISSING_NAME", "请填写空间名称");
      const activeOwned = Object.values(store.teams).filter((t) => String(t.createdByUid) === actor.uid && !t.archived).length;
      if (activeOwned >= 50) return fail(res, 400, "TEAM_LIMIT", "活跃空间数量已达上限（50 个），可先将往届空间归档");

      const now = Date.now();
      const parentStd = getPrimaryStandardLibrary();
      const team = {
        id: crypto.randomUUID(),
        name,
        school,
        description,
        isStandardLibrary: false,
        studioKind,
        parentStandardId: String(body.parentStandardId || parentStd?.id || "").trim(),
        discoverable,
        archived: false,
        archivedAt: 0,
        inviteCode: genInviteCode(),
        createdByUid: actor.uid,
        revision: 1,
        storage: null,
        folders: [],
        members: [{ uid: actor.uid, displayName: actor.displayName, role: "owner", joinedAt: now }],
        joinRequests: [],
        assets: [],
        submissions: [],
        timeline: [],
        createdAt: now,
        updatedAt: now,
      };
      recordTimeline(team, { action: "team_created", summary: `新建设计空间「${name}」`, actorUid: actor.uid, actorName: actor.displayName });
      store.teams[team.id] = team;
      let schoolBonus = { granted: false, amountCny: 0 };
      if (school && !store.users[actor.uid]?.school) {
        const nextU = normalizeUserProfile(
          { ...(store.users[actor.uid] || { uid: actor.uid, displayName: actor.displayName }), school, updatedAt: now },
          actor.uid,
          actor.displayName
        );
        store.users[actor.uid] = nextU;
        saveStore();
        schoolBonus = await maybeGrantSchoolBindBonus(actor.uid, nextU, false);
      } else {
        saveStore();
      }
      return ok(res, { team: { ...summarizeTeamForUser(team, actor.uid), inviteCode: team.inviteCode }, schoolBonus });
    }

    if (req.method === "POST" && pathname === "/client-api/collab/teams/join-by-code") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const code = String(body.inviteCode || "").trim().toUpperCase();
      if (!code) return fail(res, 400, "MISSING_CODE", "请输入邀请码");
      const team = Object.values(store.teams).find((t) => t.inviteCode === code);
      if (!team) return fail(res, 404, "INVALID_CODE", "邀请码无效或已重置");
      if (team.archived) return fail(res, 403, "TEAM_ARCHIVED", "该团队已结题归档，暂停新成员加入");
      if (!getMember(team, actor.uid)) {
        team.members.push({ uid: actor.uid, displayName: actor.displayName, role: "member", joinedAt: Date.now() });
        for (const r of team.joinRequests || []) {
          if (String(r.uid) === actor.uid && r.status === "pending") {
            r.status = "approved";
            r.reviewedAt = Date.now();
            r.reviewedBy = "invite_code";
          }
        }
        recordTimeline(team, {
          action: "member_joined",
          summary: `${actor.displayName} 通过邀请码加入团队`,
          actorUid: actor.uid,
          actorName: actor.displayName,
        });
        team.updatedAt = Date.now();
        saveStore();
      }
      return ok(res, { team: summarizeTeamForUser(team, actor.uid) });
    }

    const tm = pathname.match(/^\/client-api\/collab\/teams\/([a-zA-Z0-9-]+)(?:\/(.*))?$/);
    if (!tm) return fail(res, 404, "NOT_FOUND", "团队接口不存在");
    const [, teamId, rest = ""] = tm;
    const team = store.teams[teamId];
    if (!team) return fail(res, 404, "TEAM_NOT_FOUND", "团队不存在");

    // Non-members can submit join request
    if (req.method === "POST" && rest === "join-request") {
      if (team.archived) return fail(res, 403, "TEAM_ARCHIVED", "该团队已结题归档，暂停新成员加入");
      if (!team.discoverable) return fail(res, 403, "NOT_DISCOVERABLE", "该团队仅支持邀请码加入");
      if (getMember(team, actor.uid)) return ok(res, { alreadyMember: true });
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const message = String(body.message || "").trim().slice(0, 200);
      team.joinRequests ||= [];
      const existing = team.joinRequests.find((r) => String(r.uid) === actor.uid && r.status === "pending");
      if (existing) {
        existing.message = message || existing.message;
        saveStore();
        return ok(res, { request: existing });
      }
      const joinReq = {
        id: crypto.randomUUID(),
        uid: actor.uid,
        displayName: actor.displayName,
        message,
        status: "pending",
        createdAt: Date.now(),
      };
      team.joinRequests.unshift(joinReq);
      saveStore();
      return ok(res, { request: joinReq });
    }

    const member = resolveTeamMemberAccess(team, actor.uid);
    if (!member) return fail(res, 403, "NOT_MEMBER", "你还不是该空间成员");
    const isAdmin = team.isStandardLibrary
      ? isPlatformAdmin(actor.uid)
      : isAdminRole(member.role) || isPlatformAdmin(actor.uid);

    // POST /teams/:teamId/standard-library (platform admin promotes/demotes a space as global Public Standard Library)
    if (req.method === "POST" && rest === "standard-library") {
      if (!isPlatformAdmin(actor.uid)) {
        return fail(res, 403, "PLATFORM_ADMIN_REQUIRED", "仅平台管理员可将空间设为全员公共标准库");
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const nextStd = body.isStandardLibrary !== false;
      team.isStandardLibrary = nextStd;
      if (nextStd) team.archived = false;
      team.updatedAt = Date.now();
      recordTimeline(team, {
        action: nextStd ? "standard_library_enabled" : "standard_library_disabled",
        summary: nextStd ? "设为全员公共标准库（自动挂载 · 普通成员只读）" : "取消公共标准库属性（恢复为普通设计空间）",
        actorUid: actor.uid,
        actorName: actor.displayName,
      });
      saveStore();
      return ok(res, { team: summarizeTeamForUser(team, actor.uid) });
    }

    const isReadOnlyPost = rest === "files/presign-download";
    if (req.method !== "GET" && !isReadOnlyPost) {
      const wr = canWriteTeam(team, member, actor.uid);
      if (!wr.ok && rest !== "archive" && rest !== "clone") {
        return fail(res, 403, wr.code || "FORBIDDEN", wr.error);
      }
    }

    const ensureNotArchived = () => {
      if (team.archived) {
        fail(res, 403, "TEAM_ARCHIVED", "该团队已结题归档（只读状态），如需修改请先由负责人解除归档");
        return false;
      }
      return true;
    };

    // GET /teams/:teamId
    if (req.method === "GET" && !rest) {
      const mySubs = (team.submissions || [])
        .filter((s) => isAdmin || String(s.submitterUid) === actor.uid)
        .slice(0, 60)
        .map((s) => {
          const en = enrichSubmission(team, s);
          return {
            ...en,
            submitterName: resolveLiveName(s.submitterUid, s.submitterName),
            submitterAvatarColor: resolveAvatarColor(s.submitterUid),
            reviewedBy: s.reviewedByUid ? resolveLiveName(s.reviewedByUid, s.reviewedBy) : s.reviewedBy || "",
          };
        });
      const enrichedJoinReqs = isAdmin
        ? (team.joinRequests || [])
            .filter((r) => r.status === "pending")
            .map((r) => {
              const p = normalizeUserProfile(store.users[String(r.uid)], r.uid, r.displayName);
              return {
                ...r,
                displayName: p.displayName,
                avatarColor: p.avatarColor,
                roleTitle: p.roleTitle,
                school: p.school,
                college: p.college,
                major: p.major,
                grade: p.grade,
              };
            })
        : [];
      return ok(res, {
        team: {
          ...summarizeTeamForUser(team, actor.uid),
          inviteCode: isAdmin ? team.inviteCode : undefined,
          modelApis: teamModelApi.summarizeTeamModelApis(team, { isOwner: member.role === "owner" }),
          modelApiLimits: teamModelApi.getTeamLimits(team),
          modelApiBudgetDisclaimer: BUDGET_DISCLAIMER,
          folders: Array.isArray(team.folders) ? team.folders : [],
          members: enrichTeamMembers(team),
          assets: (team.assets || []).filter((a) => !a.archived).map((a) => enrichAssetAttribution(a, team)),
          archivedAssets: (team.assets || []).filter((a) => a.archived).map((a) => enrichAssetAttribution(a, team)),
          joinRequests: enrichedJoinReqs,
          submissions: mySubs,
          timeline: (team.timeline || []).slice(0, 50).map((e) => ({
            id: e.id,
            revision: e.revision,
            action: e.action,
            summary: e.summary,
            actorUid: e.actorUid || "",
            actorName: resolveLiveName(e.actorUid, e.actorName),
            actorAvatarColor: resolveAvatarColor(e.actorUid),
            contributorUid: e.contributorUid || e.actorUid || "",
            contributorName: resolveLiveName(e.contributorUid || e.actorUid, e.contributorName || e.actorName),
            reviewerUid: e.reviewerUid || "",
            reviewerName: e.reviewerUid ? resolveLiveName(e.reviewerUid, e.reviewerName) : e.reviewerName || "",
            assetId: e.assetId,
            assetTitle: e.assetTitle || "",
            assetKind: e.assetKind || "",
            createdAt: e.createdAt,
            assetCount: Object.values(e.snapshot || {}).filter((x) => !x.archived).length,
          })),
        },
      });
    }

    // GET /teams/:teamId/sync?sinceRevision=0
    if (req.method === "GET" && rest === "sync") {
      const u = new URL(req.url, "http://127.0.0.1");
      const sinceRev = Number.parseInt(u.searchParams.get("sinceRevision") || "0", 10) || 0;
      const sinceHash = String(u.searchParams.get("sinceManifestHash") || "").trim();
      const currentRev = team.revision || 1;
      const manifestHash = computeTeamManifestHash(team);
      if ((sinceHash && sinceHash === manifestHash) || (sinceRev > 0 && sinceRev >= currentRev && !sinceHash)) {
        return ok(res, {
          teamId: team.id,
          teamName: team.name,
          school: team.school || "",
          archived: Boolean(team.archived),
          revision: currentRev,
          manifestHash,
          unchanged: true,
        });
      }
      const activeAssets = (team.assets || []).filter((a) => !a.archived).map((a) => enrichAssetAttribution(a, team));
      return ok(res, {
        teamId: team.id,
        teamName: team.name,
        school: team.school || "",
        archived: Boolean(team.archived),
        revision: currentRev,
        manifestHash,
        unchanged: false,
        storageConfigured: Boolean(team.storage?.endpoint),
        assets: activeAssets,
      });
    }

    // POST /teams/:teamId/update (owner or standard-library admin updates space name / school / description / discoverable)
    if (req.method === "POST" && rest === "update") {
      if (member.role !== "owner" && !(team.isStandardLibrary && isAdmin)) {
        return fail(res, 403, "OWNER_REQUIRED", "仅空间负责人或管理员可修改空间信息");
      }
      if (!ensureNotArchived()) return;
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const changes = [];
      if (typeof body.name === "string") {
        const nextName = body.name.trim().slice(0, MAX_TEAM_NAME);
        if (!nextName) return fail(res, 400, "MISSING_NAME", "团队名称不能为空");
        if (nextName !== team.name) changes.push(`名称改为「${nextName}」`);
        team.name = nextName;
      }
      if (typeof body.school === "string") {
        const schoolCheck = validateOfficialSchool(body.school);
        if (!schoolCheck.ok) return fail(res, 400, "INVALID_SCHOOL", schoolCheck.error);
        if (schoolCheck.value !== (team.school || "")) {
          changes.push(schoolCheck.value ? `所属学校改为「${schoolCheck.value}」` : "清空所属学校");
        }
        team.school = schoolCheck.value;
      }
      if (typeof body.description === "string") {
        team.description = body.description.trim().slice(0, 300);
      }
      if (typeof body.discoverable === "boolean") {
        if (body.discoverable !== Boolean(team.discoverable)) {
          changes.push(body.discoverable ? "开启团队搜索可见" : "关闭团队搜索可见（仅邀请码加入）");
        }
        team.discoverable = body.discoverable;
      }
      if (changes.length) {
        recordTimeline(team, {
          action: "team_updated",
          summary: `更新团队设置：${changes.join("；")}`,
          actorUid: actor.uid,
          actorName: actor.displayName,
        });
      }
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { team: summarizeTeamForUser(team, actor.uid) });
    }

    // ---- Team Model APIs (owner management + member runtime token issuance) ----
    if (rest === "model-apis" || rest.startsWith("model-apis/")) {
      const handled = await teamModelApi.handleTeamManagement(req, res, {
        team,
        actor,
        member,
        rest,
        ensureNotArchived,
      });
      if (handled !== false) return;
    }

    // POST /teams/:teamId/archive (owner freezes or unfreezes team)
    if (req.method === "POST" && rest === "archive") {
      if (member.role !== "owner") return fail(res, 403, "OWNER_REQUIRED", "仅团队负责人/导师可归档或解除归档团队");
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const nextArchived = body.archived !== false;
      team.archived = nextArchived;
      team.archivedAt = nextArchived ? Date.now() : 0;
      team.updatedAt = Date.now();
      if (nextArchived) {
        teamModelApi.abortStreamsFor({ teamId: team.id });
      }
      recordTimeline(team, {
        action: nextArchived ? "team_archived" : "team_unarchived",
        summary: nextArchived ? "将团队结题归档（转为只读封存）" : "解除团队归档（恢复协作）",
        actorUid: actor.uid,
        actorName: actor.displayName,
      });
      saveStore();
      return ok(res, { team: summarizeTeamForUser(team, actor.uid) });
    }

    // POST /teams/:teamId/clone (owner/admin reuses all active assets to spin up next-cohort team!)
    if (req.method === "POST" && rest === "clone") {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅负责人或管理员可复用本组资料新建下一届团队");
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const name = String(body.name || `${team.name}（新届）`).trim().slice(0, MAX_TEAM_NAME);
      const rawCloneSchool = typeof body.school === "string" ? body.school : team.school || "";
      const cloneSchoolCheck = validateOfficialSchool(rawCloneSchool);
      if (!cloneSchoolCheck.ok && typeof body.school === "string" && body.school.trim()) {
        return fail(res, 400, "INVALID_SCHOOL", cloneSchoolCheck.error);
      }
      const school = cloneSchoolCheck.ok ? cloneSchoolCheck.value : "";
      const description = String(body.description ?? team.description ?? "").trim().slice(0, 300);
      const now = Date.now();
      const newTeamId = crypto.randomUUID();
      const clonedAssets = (team.assets || [])
        .filter((a) => !a.archived && a.kind !== "file") // text skills/workflows/rules/docs always carry over cleanly
        .map((a) => ({
          id: crypto.randomUUID(),
          kind: a.kind,
          slug: a.slug,
          title: a.title,
          description: a.description || "",
          content: a.content || "",
          tags: [...(a.tags || [])],
          fileMeta: null,
          linkMeta: a.linkMeta ? { ...a.linkMeta } : null,
          archived: false,
          version: 1,
          authorUid: actor.uid,
          authorName: actor.displayName,
          updatedByUid: actor.uid,
          updatedByName: actor.displayName,
          sourceHubId: a.sourceHubId || "",
          createdAt: now,
          updatedAt: now,
        }));
      const newTeam = {
        id: newTeamId,
        name,
        school,
        description,
        isStandardLibrary: false,
        studioKind: team.studioKind === "course" && isTeacherOrAdmin(actor.uid) ? "course" : "personal",
        parentStandardId: team.parentStandardId || getPrimaryStandardLibrary()?.id || "",
        discoverable: Boolean(team.discoverable),
        archived: false,
        archivedAt: 0,
        inviteCode: genInviteCode(),
        createdByUid: actor.uid,
        revision: 1,
        storage: null, // fresh storage config (or owner can bind same bucket)
        modelApis: [], // never copy team model APIs or upstream keys across cohorts
        modelApiLimits: null,
        members: [{ uid: actor.uid, displayName: actor.displayName, role: "owner", joinedAt: now }],
        joinRequests: [],
        assets: clonedAssets,
        submissions: [],
        timeline: [],
        clonedFromTeamId: team.id,
        clonedFromTeamName: team.name,
        createdAt: now,
        updatedAt: now,
      };
      for (const a of clonedAssets) {
        appendAssetHistory(newTeamId, a, `继承自往届团队「${team.name}」`, "create");
      }
      recordTimeline(newTeam, {
        action: "team_cloned",
        summary: `复用「${team.name}」的 ${clonedAssets.length} 份核心资料创建新团队`,
        actorUid: actor.uid,
        actorName: actor.displayName,
      });
      store.teams[newTeamId] = newTeam;
      saveStore();
      return ok(res, { team: { ...summarizeTeamForUser(newTeam, actor.uid), inviteCode: newTeam.inviteCode }, copiedCount: clonedAssets.length });
    }

    // ---- Per-Team BYOS (S3 / WebDAV) Configuration, Connection Test & Direct Upload/Download ----
    if (req.method === "POST" && rest === "storage") {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅负责人或管理员可配置团队自有存储");
      if (!ensureNotArchived()) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const isWebDav = body.mode === "webdav" || ["jianguoyun", "webdav"].includes(String(body.provider || ""));
      if (isWebDav) {
        const checked = validateWebDavConfig(body);
        if (checked.error) return fail(res, 400, "INVALID_STORAGE", checked.error);
        let secretEnc = team.storage?.mode === "webdav" ? team.storage.secretEnc || "" : "";
        if (checked.password) {
          secretEnc = encryptSecret(checked.password, storageKeyBuf);
        }
        if (!secretEnc) return fail(res, 400, "MISSING_SECRET", "请填写 WebDAV 应用密码（坚果云需在安全选项中生成第三方应用密码）");
        team.storage = {
          mode: "webdav",
          provider: checked.provider,
          endpoint: checked.endpoint,
          username: checked.username,
          basePath: checked.basePath,
          secretEnc,
          updatedAt: Date.now(),
          updatedBy: actor.displayName,
        };
      } else {
        const checked = validateS3Config(body);
        if (checked.error) return fail(res, 400, "INVALID_STORAGE", checked.error);
        let secretEnc = team.storage && team.storage.mode !== "webdav" ? team.storage.secretEnc || "" : "";
        if (checked.secretAccessKey) {
          secretEnc = encryptSecret(checked.secretAccessKey, storageKeyBuf);
        }
        if (!secretEnc) return fail(res, 400, "MISSING_SECRET", "请填写 Secret Access Key");
        team.storage = {
          mode: "s3",
          provider: checked.provider,
          endpoint: checked.endpoint,
          bucket: checked.bucket,
          region: checked.region,
          accessKeyId: checked.accessKeyId,
          secretEnc,
          publicBaseUrl: checked.publicBaseUrl,
          pathStyle: checked.pathStyle,
          updatedAt: Date.now(),
          updatedBy: actor.displayName,
        };
      }
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { storage: summarizeStorage(team) });
    }

    if (req.method === "POST" && rest === "storage/test") {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅负责人或管理员可测试存储连接");
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const hasInput = Boolean(body && (body.endpoint || body.username || body.bucket || body.provider));
      const mode = hasInput
        ? body.mode === "webdav" || ["jianguoyun", "webdav"].includes(String(body.provider || ""))
          ? "webdav"
          : "s3"
        : team.storage?.mode === "webdav"
          ? "webdav"
          : "s3";

      if (mode === "webdav") {
        const cfg = hasInput ? validateWebDavConfig(body) : team.storage;
        if (!cfg || cfg.error) return fail(res, 400, "INVALID_STORAGE", cfg?.error || "尚未配置 WebDAV 存储");
        const password = hasInput
          ? cfg.password || (team.storage?.mode === "webdav" && team.storage?.secretEnc ? decryptSecret(team.storage.secretEnc, storageKeyBuf) : "")
          : team.storage?.secretEnc
            ? decryptSecret(team.storage.secretEnc, storageKeyBuf)
            : "";
        if (!password) return fail(res, 400, "MISSING_SECRET", "请先填写 WebDAV 应用密码再测试");
        const dnsCheck = await assertPublicStorageEndpoint(cfg.endpoint);
        if (!dnsCheck.ok) return fail(res, 400, "UNSAFE_STORAGE_ENDPOINT", dnsCheck.error);
        try {
          const authHeader = buildWebDavAuthHeader(cfg.username, password);
          const resp = await fetch(cfg.endpoint.replace(/\/+$/, "") + "/", {
            method: "PROPFIND",
            headers: { Authorization: authHeader, Depth: "0" },
            redirect: "error",
            signal: AbortSignal.timeout(10000),
          });
          if (resp.status === 207 || resp.status === 200 || resp.status === 204) {
            return ok(res, { reachable: true, status: resp.status, message: "WebDAV 连接成功，账号与应用密码验证通过！" });
          }
          if (resp.status === 401 || resp.status === 403) {
            return fail(res, 400, "WEBDAV_AUTH_FAILED", "账号或应用密码错误（坚果云请在网页端「账户信息 → 安全选项 → 第三方应用管理」生成应用密码，不能填登录密码）");
          }
          return fail(res, 400, "WEBDAV_TEST_FAILED", `WebDAV 服务返回异常状态码（HTTP ${resp.status}），请检查地址是否正确`);
        } catch (err) {
          return fail(res, 400, "WEBDAV_UNREACHABLE", `无法连接 WebDAV 服务器：${err.message}`);
        }
      } else {
        const cfg = hasInput ? validateS3Config(body) : team.storage;
        if (!cfg || cfg.error) return fail(res, 400, "INVALID_STORAGE", cfg?.error || "尚未配置 S3 对象存储");
        const secretAccessKey = hasInput
          ? cfg.secretAccessKey || (team.storage && team.storage.mode !== "webdav" && team.storage.secretEnc ? decryptSecret(team.storage.secretEnc, storageKeyBuf) : "")
          : team.storage?.secretEnc
            ? decryptSecret(team.storage.secretEnc, storageKeyBuf)
            : "";
        if (!secretAccessKey) return fail(res, 400, "MISSING_SECRET", "请先填写 Secret Access Key 再测试");
        const dnsCheck = await assertPublicStorageEndpoint(cfg.endpoint);
        if (!dnsCheck.ok) return fail(res, 400, "UNSAFE_STORAGE_ENDPOINT", dnsCheck.error);
        try {
          const testUrl = presignS3Url({
            method: "HEAD",
            endpoint: cfg.endpoint,
            bucket: cfg.bucket,
            region: cfg.region || "auto",
            accessKeyId: cfg.accessKeyId,
            secretAccessKey,
            objectKey: "",
            expiresSec: 120,
            pathStyle: cfg.pathStyle !== false,
          });
          const resp = await fetch(testUrl, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(10000) });
          if (resp.status === 200) {
            return ok(res, { reachable: true, status: resp.status, message: "S3 对象存储连接成功，存储桶与密钥验证通过！" });
          }
          if (resp.status === 403) {
            return fail(res, 400, "S3_AUTH_FAILED", "存储桶访问被拒绝（HTTP 403），请核对 Access Key、Secret Key、Region 及路径风格设置");
          }
          if (resp.status === 404) {
            return fail(res, 400, "S3_BUCKET_NOT_FOUND", "未找到对应存储桶（HTTP 404），请核对 Bucket 名称与 Endpoint 区域是否一致");
          }
          return fail(res, 400, "S3_TEST_FAILED", `对象存储返回异常状态码（HTTP ${resp.status}），请核对 Endpoint 与路径风格`);
        } catch (err) {
          return fail(res, 400, "S3_UNREACHABLE", `无法连接对象存储：${err.message}`);
        }
      }
    }

    if (req.method === "DELETE" && rest === "storage") {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅负责人或管理员可解绑团队存储");
      if (!ensureNotArchived()) return;
      team.storage = null;
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { storage: summarizeStorage(team) });
    }

    if (req.method === "POST" && rest === "files/presign-upload") {
      if (!ensureNotArchived()) return;
      const { storage: effStorage } = resolveEffectiveStorage(team);
      if (!effStorage?.endpoint || !effStorage?.secretEnc) {
        return fail(res, 400, "STORAGE_NOT_CONFIGURED", "尚未配置总存储，请由管理员在公共标准库的「总存储设置」中配置");
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const fileName = sanitizeFileName(body.fileName || "file");
      const sizeBytes = Number(body.sizeBytes || 0);
      const sha256 = String(body.sha256 || "").trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(sha256)) return fail(res, 400, "INVALID_HASH", "缺少有效的 SHA-256 文件校验值");
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_FILE_BYTES) {
        return fail(res, 400, "FILE_TOO_LARGE", `单个附件不能超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MiB`);
      }
      const objectKey = `cocollab/teams/${team.id}/${sha256}/${fileName}`;
      const secret = decryptSecret(effStorage.secretEnc, storageKeyBuf);
      if (effStorage.mode === "webdav") {
        const { fileUrl, mkcolUrls } = buildWebDavTarget({
          endpoint: effStorage.endpoint,
          basePath: effStorage.basePath || "Cocollab",
          objectKey,
        });
        const authHeader = buildWebDavAuthHeader(effStorage.username, secret);
        return ok(res, { mode: "webdav", uploadUrl: fileUrl, mkcolUrls, authHeader, objectKey, fileName, sha256, expiresInSec: 300 });
      }
      const uploadUrl = presignS3Url({
        method: "PUT",
        endpoint: effStorage.endpoint,
        bucket: effStorage.bucket,
        region: effStorage.region,
        accessKeyId: effStorage.accessKeyId,
        secretAccessKey: secret,
        objectKey,
        expiresSec: 300,
        pathStyle: effStorage.pathStyle !== false,
      });
      return ok(res, { mode: "s3", uploadUrl, objectKey, fileName, sha256, expiresInSec: 300 });
    }

    if (req.method === "POST" && rest === "files/presign-download") {
      const { storage: effStorage } = resolveEffectiveStorage(team);
      if (!effStorage?.endpoint || !effStorage?.secretEnc) {
        return fail(res, 400, "STORAGE_NOT_CONFIGURED", "尚未配置存储服务");
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const objectKey = String(body.objectKey || "").trim();
      const expectedPrefix = `cocollab/teams/${team.id}/`;
      if (!objectKey.startsWith(expectedPrefix)) {
        return fail(res, 403, "INVALID_KEY", "无权访问该对象键");
      }
      const fileName = sanitizeFileName(body.fileName || path.basename(objectKey));
      if (effStorage.mode === "webdav") {
        if (actor.kind === "desktop") {
          const secret = decryptSecret(effStorage.secretEnc, storageKeyBuf);
          const { fileUrl } = buildWebDavTarget({
            endpoint: effStorage.endpoint,
            basePath: effStorage.basePath || "Cocollab",
            objectKey,
          });
          const authHeader = buildWebDavAuthHeader(effStorage.username, secret);
          return ok(res, { mode: "webdav", downloadUrl: fileUrl, authHeader, expiresInSec: 300 });
        }
        const proxyUrl = `/client-api/collab/teams/${encodeURIComponent(team.id)}/files/webdav-download?key=${encodeURIComponent(objectKey)}&name=${encodeURIComponent(fileName)}`;
        return ok(res, { mode: "webdav_proxy", downloadUrl: proxyUrl, expiresInSec: 300 });
      }
      if (effStorage.publicBaseUrl) {
        const cleanKey = objectKey.split("/").map(encodeURIComponent).join("/");
        return ok(res, { mode: "s3", downloadUrl: `${effStorage.publicBaseUrl}/${cleanKey}`, expiresInSec: 300 });
      }
      const secretAccessKey = decryptSecret(effStorage.secretEnc, storageKeyBuf);
      const downloadUrl = presignS3Url({
        method: "GET",
        endpoint: effStorage.endpoint,
        bucket: effStorage.bucket,
        region: effStorage.region,
        accessKeyId: effStorage.accessKeyId,
        secretAccessKey,
        objectKey,
        expiresSec: 300,
        pathStyle: effStorage.pathStyle !== false,
        responseDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      });
      return ok(res, { mode: "s3", downloadUrl, expiresInSec: 300 });
    }

    if (req.method === "GET" && rest === "files/webdav-download") {
      const { storage: effStorage } = resolveEffectiveStorage(team);
      if (effStorage?.mode !== "webdav" || !effStorage?.endpoint || !effStorage?.secretEnc) {
        return fail(res, 400, "STORAGE_NOT_CONFIGURED", "未配置 WebDAV 存储");
      }
      const u = new URL(req.url, "http://127.0.0.1");
      const objectKey = String(u.searchParams.get("key") || "").trim();
      const expectedPrefix = `cocollab/teams/${team.id}/`;
      if (!objectKey.startsWith(expectedPrefix)) {
        return fail(res, 403, "INVALID_KEY", "无权访问该文件");
      }
      const fileName = sanitizeFileName(u.searchParams.get("name") || path.basename(objectKey));
      const secret = decryptSecret(effStorage.secretEnc, storageKeyBuf);
      const { fileUrl } = buildWebDavTarget({
        endpoint: effStorage.endpoint,
        basePath: effStorage.basePath || "Cocollab",
        objectKey,
      });
      const authHeader = buildWebDavAuthHeader(team.storage.username, secret);
      const dnsCheck = await assertPublicStorageEndpoint(fileUrl);
      if (!dnsCheck.ok) return fail(res, 400, "UNSAFE_STORAGE_ENDPOINT", dnsCheck.error);
      try {
        const up = await fetch(fileUrl, {
          headers: { Authorization: authHeader },
          redirect: "error",
          signal: AbortSignal.timeout(45000),
        });
        if (!up.ok) return fail(res, 502, "WEBDAV_DOWNLOAD_FAILED", `从 WebDAV 拉取文件失败（HTTP ${up.status}）`);
        const buf = Buffer.from(await up.arrayBuffer());
        if (buf.length > MAX_FILE_BYTES) return fail(res, 413, "FILE_TOO_LARGE", "文件体积超出限制");
        res.writeHead(200, {
          "Content-Type": up.headers.get("content-type") || "application/octet-stream",
          "Content-Length": String(buf.length),
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
          "Cache-Control": "no-store, private",
        });
        return res.end(buf);
      } catch (err) {
        return fail(res, 502, "WEBDAV_UNREACHABLE", `无法连接 WebDAV 存储：${err.message}`);
      }
    }

    // ---- Team Timeline & Full-Team Rollback ----
    if (req.method === "GET" && rest === "timeline") {
      return ok(res, {
        revision: team.revision || 1,
        timeline: (team.timeline || []).slice(0, 60).map((e) => ({
          id: e.id,
          revision: e.revision,
          action: e.action,
          summary: e.summary,
          actorUid: e.actorUid || "",
          actorName: resolveLiveName(e.actorUid, e.actorName),
          actorAvatarColor: resolveAvatarColor(e.actorUid),
          contributorUid: e.contributorUid || e.actorUid || "",
          contributorName: resolveLiveName(e.contributorUid || e.actorUid, e.contributorName || e.actorName),
          reviewerUid: e.reviewerUid || "",
          reviewerName: e.reviewerUid ? resolveLiveName(e.reviewerUid, e.reviewerName) : e.reviewerName || "",
          assetId: e.assetId,
          assetTitle: e.assetTitle || "",
          assetKind: e.assetKind || "",
          createdAt: e.createdAt,
          assetCount: Object.values(e.snapshot || {}).filter((x) => !x.archived).length,
        })),
      });
    }

    if (req.method === "POST" && rest === "rollback") {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅负责人或管理员可执行团队整库回档");
      if (!ensureNotArchived()) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const targetRev = Number.parseInt(String(body.targetRevision || "0"), 10);
      const note = String(body.note || "").trim().slice(0, 200);
      const entry = (team.timeline || []).find((e) => e.revision === targetRev);
      if (!entry || !entry.snapshot) return fail(res, 404, "REVISION_NOT_FOUND", "未找到对应的历史时间点");

      const now = Date.now();
      let changedCount = 0;
      for (const asset of team.assets || []) {
        const snap = entry.snapshot[asset.id];
        if (!snap) {
          if (!asset.archived) {
            asset.archived = true;
            asset.updatedAt = now;
            changedCount++;
          }
          continue;
        }
        const hist = readAssetHistory(team.id, asset.id);
        const verRec = hist.find((v) => v.version === snap.version);
        const needContentRestore = verRec && asset.version !== snap.version;
        if (needContentRestore) {
          asset.title = verRec.title;
          asset.description = verRec.description || "";
          asset.content = verRec.content || "";
          asset.tags = [...(verRec.tags || [])];
          asset.fileMeta = verRec.fileMeta || null;
          asset.linkMeta = verRec.linkMeta || null;
          asset.version = (asset.version || 1) + 1;
          asset.updatedByUid = actor.uid;
          asset.updatedByName = actor.displayName;
          asset.updatedAt = now;
          appendAssetHistory(team.id, asset, `随团队整库恢复至第 ${targetRev} 次变更（原第 ${snap.version} 版）`, "revert", { revertedFrom: snap.version });
          changedCount++;
        }
        if (Boolean(asset.archived) !== Boolean(snap.archived)) {
          asset.archived = Boolean(snap.archived);
          asset.updatedAt = now;
          changedCount++;
        }
      }
      team.revision = (team.revision || 1) + 1;
      team.updatedAt = now;
      recordTimeline(team, {
        action: "team_rollback",
        summary: `整组资料恢复到历史记录 #${targetRev}（影响 ${changedCount} 份资料）${note ? `：${note}` : ""}`,
        actorUid: actor.uid,
        actorName: actor.displayName,
      });
      saveStore();
      return ok(res, { revision: team.revision, manifestHash: computeTeamManifestHash(team), changedCount });
    }

    // ---- Membership Actions ----
    if (req.method === "POST" && rest === "leave") {
      if (member.role === "owner") return fail(res, 400, "OWNER_CANNOT_LEAVE", "团队负责人暂不可直接退出");
      team.members = team.members.filter((m) => String(m.uid) !== actor.uid);
      team.updatedAt = Date.now();
      teamModelApi.abortStreamsFor({ teamId: team.id, uid: actor.uid });
      saveStore();
      return ok(res, { left: true });
    }

    if (req.method === "POST" && rest === "invite-code/reset") {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅管理员可重置邀请码");
      if (!ensureNotArchived()) return;
      team.inviteCode = genInviteCode();
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { inviteCode: team.inviteCode });
    }

    const jrMatch = rest.match(/^join-requests\/([a-zA-Z0-9-]+)\/review$/);
    if (req.method === "POST" && jrMatch) {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅管理员可审核加入申请");
      if (!ensureNotArchived()) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const decision = String(body.decision || "").trim();
      if (!["approve", "reject"].includes(decision)) return fail(res, 400, "INVALID_DECISION", "decision 必须是 approve 或 reject");
      const reqItem = (team.joinRequests || []).find((r) => r.id === jrMatch[1] && r.status === "pending");
      if (!reqItem) return fail(res, 404, "REQUEST_NOT_FOUND", "申请不存在或已处理");
      reqItem.status = decision === "approve" ? "approved" : "rejected";
      reqItem.reviewedAt = Date.now();
      reqItem.reviewedByUid = actor.uid;
      reqItem.reviewedBy = actor.displayName;
      if (decision === "approve" && !getMember(team, reqItem.uid)) {
        const joinedName = resolveLiveName(reqItem.uid, reqItem.displayName);
        team.members.push({ uid: reqItem.uid, displayName: joinedName, role: "member", joinedAt: Date.now() });
        recordTimeline(team, {
          action: "member_joined",
          summary: `批准 ${joinedName} 加入团队`,
          actorUid: actor.uid,
          actorName: actor.displayName,
          contributorUid: reqItem.uid,
          contributorName: joinedName,
          reviewerUid: actor.uid,
          reviewerName: actor.displayName,
        });
      }
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { request: reqItem });
    }

    const memMatch = rest.match(/^members\/([^/]+)\/role$/);
    if (req.method === "POST" && memMatch) {
      if (member.role !== "owner") return fail(res, 403, "OWNER_REQUIRED", "仅团队负责人可调整成员权限");
      if (!ensureNotArchived()) return;
      const targetUid = decodeURIComponent(memMatch[1]);
      if (targetUid === actor.uid) return fail(res, 400, "SELF_ACTION", "不能修改自己的负责人角色");
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const nextRole = String(body.role || "").trim();
      if (nextRole === "remove") {
        team.members = team.members.filter((m) => String(m.uid) !== targetUid);
        team.updatedAt = Date.now();
        teamModelApi.abortStreamsFor({ teamId: team.id, uid: targetUid });
        saveStore();
        return ok(res, { removed: true });
      }
      if (!["admin", "member"].includes(nextRole)) return fail(res, 400, "INVALID_ROLE", "角色必须是 admin、member 或 remove");
      const target = getMember(team, targetUid);
      if (!target) return fail(res, 404, "MEMBER_NOT_FOUND", "成员不存在");
      target.role = nextRole;
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { member: target });
    }

    // ---- Team Assets: Create/Update, History, Revert, Archive ----
    if (req.method === "POST" && rest === "assets") {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅管理员可直接入库；成员请提交投稿或修订建议");
      if (!ensureNotArchived()) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const fields = validateAssetFields(body);
      if (fields.error) return fail(res, 400, "INVALID_ASSET", fields.error);
      if ((team.assets || []).filter((a) => !a.archived).length >= 150 && !body.targetAssetId) {
        return fail(res, 400, "ASSET_LIMIT", "活跃资料已达上限（150 份），可先归档过时资料");
      }
      const changeNote = String(body.changeNote || "").trim().slice(0, 240);
      const asset = upsertTeamAsset(team, fields, actor.uid, actor.displayName, {
        sourceHubId: String(body.sourceHubId || ""),
        targetAssetId: String(body.targetAssetId || ""),
        changeNote,
      });
      saveStore();
      return ok(res, { asset: enrichAssetAttribution(asset, team), revision: team.revision, manifestHash: computeTeamManifestHash(team) });
    }

    const histMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/history$/);
    if (req.method === "GET" && histMatch) {
      const asset = (team.assets || []).find((a) => a.id === histMatch[1]);
      if (!asset) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在");
      let versions = readAssetHistory(team.id, asset.id);
      if (versions.length === 0) {
        versions = appendAssetHistory(team.id, asset, "当前版本", "create");
      }
      const enrichedVersions = versions.map((v) => ({
        ...v,
        authorName: resolveLiveName(v.authorUid, v.authorName),
        authorAvatarColor: resolveAvatarColor(v.authorUid),
        approvedBy: v.approvedByUid ? resolveLiveName(v.approvedByUid, v.approvedBy) : v.approvedBy || "",
      }));
      return ok(res, { asset: enrichAssetAttribution(asset, team), versions: enrichedVersions });
    }

    const revAssetMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/revert$/);
    if (req.method === "POST" && revAssetMatch) {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅负责人或管理员可恢复历史版本");
      if (!ensureNotArchived()) return;
      const asset = (team.assets || []).find((a) => a.id === revAssetMatch[1]);
      if (!asset) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在");
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const targetVersion = Number.parseInt(String(body.targetVersion || "0"), 10);
      const note = String(body.note || "").trim().slice(0, 200);
      const versions = readAssetHistory(team.id, asset.id);
      const old = versions.find((v) => v.version === targetVersion);
      if (!old) return fail(res, 404, "VERSION_NOT_FOUND", "未找到该历史版本");

      const updated = upsertTeamAsset(
        team,
        {
          kind: old.kind || asset.kind,
          slug: old.slug || asset.slug,
          title: old.title,
          description: old.description || "",
          content: old.content || "",
          tags: old.tags || [],
          fileMeta: old.fileMeta || null,
          linkMeta: old.linkMeta || null,
        },
        actor.uid,
        actor.displayName,
        {
          targetAssetId: asset.id,
          changeNote: note || `恢复到第 ${targetVersion} 版`,
          action: "revert",
          extraHistory: { revertedFrom: targetVersion },
        }
      );
      saveStore();
      return ok(res, { asset: enrichAssetAttribution(updated, team), revision: team.revision, manifestHash: computeTeamManifestHash(team) });
    }

    const archAssetMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/archive$/);
    if (req.method === "POST" && archAssetMatch) {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅负责人或管理员可归档或恢复资料");
      if (!ensureNotArchived()) return;
      const asset = (team.assets || []).find((a) => a.id === archAssetMatch[1]);
      if (!asset) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在");
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const nextArchived = body.archived !== false;
      asset.archived = nextArchived;
      asset.archivedAt = nextArchived ? Date.now() : 0;
      asset.archivedByUid = actor.uid;
      asset.archivedByName = actor.displayName;
      asset.updatedAt = Date.now();
      team.revision = (team.revision || 1) + 1;
      team.updatedAt = Date.now();
      recordTimeline(team, {
        action: nextArchived ? "asset_archived" : "asset_restored",
        summary: `${nextArchived ? "归档下架" : "恢复启用"}「${asset.title}」`,
        actorUid: actor.uid,
        actorName: actor.displayName,
        assetId: asset.id,
        assetTitle: asset.title,
        assetKind: asset.kind,
      });
      saveStore();
      return ok(res, { asset: enrichAssetAttribution(asset, team), revision: team.revision, manifestHash: computeTeamManifestHash(team) });
    }

    // Legacy DELETE /assets/:assetId now soft-archives to protect history (unless permanent=1)
    const delAssetMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)$/);
    if (req.method === "DELETE" && delAssetMatch) {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅管理员可移除团队资料");
      if (!ensureNotArchived()) return;
      const asset = (team.assets || []).find((a) => a.id === delAssetMatch[1]);
      if (!asset) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在");
      asset.archived = true;
      asset.archivedAt = Date.now();
      asset.archivedByUid = actor.uid;
      asset.archivedByName = actor.displayName;
      asset.updatedAt = Date.now();
      team.revision = (team.revision || 1) + 1;
      team.updatedAt = Date.now();
      recordTimeline(team, {
        action: "asset_archived",
        summary: `归档下架「${asset.title}」`,
        actorUid: actor.uid,
        actorName: actor.displayName,
        assetId: asset.id,
        assetTitle: asset.title,
        assetKind: asset.kind,
      });
      saveStore();
      return ok(res, { deleted: true, archived: true, revision: team.revision, manifestHash: computeTeamManifestHash(team) });
    }

    // ---- Two-Layer Branch Model (Plan A: main + flat member forks, admin-only merge) ----
    const enrichBranch = (asset, b) => {
      const now = Date.now();
      const mainRevId = ensureMainRevisionId(asset);
      const revs = readBranchHistory(team.id, asset.id, b.id);
      const headRev = revs.find((r) => r.revisionId === b.headRevisionId) || revs[0] || null;
      const ownerMem = getMember(team, b.ownerUid);
      const isMerged = b.status === "merged";
      const isStale30d = !isMerged && b.status !== "closed" && now - (b.updatedAt || b.createdAt || now) > STALE_BRANCH_MS;
      const pendingSub = b.submissionId
        ? (team.submissions || []).find((s) => s.id === b.submissionId && s.status === "pending")
        : null;
      return {
        ...b,
        parentBranchId: "main",
        ownerName: resolveLiveName(b.ownerUid, b.ownerName),
        ownerAvatarColor: resolveAvatarColor(b.ownerUid),
        ownerRole: ownerMem?.role || "member",
        derivedFromAuthorName: b.derivedFromAuthorUid
          ? resolveLiveName(b.derivedFromAuthorUid, b.derivedFromAuthorName)
          : b.derivedFromAuthorName || "",
        isMine: String(b.ownerUid) === String(actor.uid),
        isMerged,
        isStale30d,
        behindMain: Boolean(b.baseMainRevisionId && mainRevId && b.baseMainRevisionId !== mainRevId),
        hasPendingMerge: Boolean(pendingSub),
        pendingSubmissionId: pendingSub?.id || "",
        headRevision: headRev,
        revisions: revs.slice(0, 20).map((r) => ({
          ...r,
          authorName: resolveLiveName(r.authorUid, r.authorName),
          authorAvatarColor: resolveAvatarColor(r.authorUid),
        })),
      };
    };

    const mainDraftMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/main\/draft$/);
    if (req.method === "PUT" && mainDraftMatch) {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅管理员可编辑主干草稿；成员请 Fork 自己的分支进行修改");
      if (!ensureNotArchived()) return;
      const asset = (team.assets || []).find((a) => a.id === mainDraftMatch[1]);
      if (!asset) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在");
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      if (body.clear) {
        asset.mainDraft = null;
        saveStore();
        return ok(res, { mainDraft: null, asset: enrichAssetAttribution(asset, team) });
      }
      asset.mainDraft = {
        title: String(body.title ?? asset.title).trim().slice(0, MAX_TITLE),
        description: String(body.description ?? asset.description ?? "").trim().slice(0, MAX_DESC),
        content: String(body.content ?? asset.content ?? "").slice(0, MAX_CONTENT),
        tags: body.tags !== undefined ? normalizeTags(body.tags) : asset.tags || [],
        fileMeta: body.fileMeta !== undefined ? body.fileMeta : asset.fileMeta || null,
        linkMeta: body.linkMeta !== undefined ? body.linkMeta : asset.linkMeta || null,
        updatedAt: Date.now(),
        updatedByUid: actor.uid,
        updatedByName: actor.displayName,
      };
      saveStore();
      return ok(res, { mainDraft: asset.mainDraft, asset: enrichAssetAttribution(asset, team) });
    }

    const branchesMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/branches$/);
    if (req.method === "GET" && branchesMatch) {
      const asset = (team.assets || []).find((a) => a.id === branchesMatch[1]);
      if (!asset) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在");
      let versions = readAssetHistory(team.id, asset.id);
      if (versions.length === 0) {
        versions = appendAssetHistory(team.id, asset, "当前版本", "create");
      }
      const mainRevisions = versions.map((v) => ({
        ...v,
        authorName: resolveLiveName(v.authorUid, v.authorName),
        authorAvatarColor: resolveAvatarColor(v.authorUid),
        approvedBy: v.approvedByUid ? resolveLiveName(v.approvedByUid, v.approvedBy) : v.approvedBy || "",
      }));
      const enrichedBranches = (asset.branches || [])
        .map((b) => enrichBranch(asset, b))
        .sort((a, b) => Number(a.isMerged) - Number(b.isMerged) || Number(a.isStale30d) - Number(b.isStale30d) || (b.updatedAt || 0) - (a.updatedAt || 0));
      const pendingMerges = (team.submissions || [])
        .filter((s) => s.targetAssetId === asset.id && s.status === "pending" && (isAdmin || String(s.submitterUid) === actor.uid))
        .map((s) => ({
          ...enrichSubmission(team, s),
          submitterName: resolveLiveName(s.submitterUid, s.submitterName),
          submitterAvatarColor: resolveAvatarColor(s.submitterUid),
        }));
      return ok(res, {
        asset: enrichAssetAttribution(asset, team),
        main: {
          branchId: "main",
          headRevisionId: ensureMainRevisionId(asset),
          version: asset.version || 1,
          draft: isAdmin ? asset.mainDraft || null : null,
          revisions: mainRevisions,
        },
        branches: enrichedBranches,
        pendingMerges,
        staleDays: 30,
      });
    }

    if (req.method === "POST" && branchesMatch) {
      if (!ensureNotArchived()) return;
      const asset = (team.assets || []).find((a) => a.id === branchesMatch[1]);
      if (!asset || asset.archived) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在或已归档");
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      asset.branches ||= [];
      const mainRevId = ensureMainRevisionId(asset);
      if (readAssetHistory(team.id, asset.id).length === 0) {
        appendAssetHistory(team.id, asset, "当前版本", "create");
      }

      let seed = {
        title: asset.title,
        description: asset.description || "",
        tags: [...(asset.tags || [])],
        content: asset.content || "",
        fileMeta: asset.fileMeta ? { ...asset.fileMeta } : null,
        linkMeta: asset.linkMeta ? { ...asset.linkMeta } : null,
      };
      let derivedFromRevisionId = "";
      let derivedFromBranchId = "";
      let derivedFromAuthorUid = "";
      let derivedFromAuthorName = "";

      const srcBranchId = String(body.derivedFromBranchId || "").trim();
      const srcRevId = String(body.derivedFromRevisionId || "").trim();
      if (srcBranchId || srcRevId) {
        let srcBranch = srcBranchId ? asset.branches.find((b) => b.id === srcBranchId) : null;
        let srcRev = null;
        if (srcBranch) {
          const hist = readBranchHistory(team.id, asset.id, srcBranch.id);
          srcRev = srcRevId ? hist.find((r) => r.revisionId === srcRevId) : hist[0];
        } else if (srcRevId) {
          for (const b of asset.branches) {
            const hit = readBranchHistory(team.id, asset.id, b.id).find((r) => r.revisionId === srcRevId);
            if (hit) {
              srcBranch = b;
              srcRev = hit;
              break;
            }
          }
        }
        if (srcBranch) {
          const snap = srcRev || srcBranch.draft || seed;
          seed = {
            title: snap.title || asset.title,
            description: snap.description || "",
            tags: Array.isArray(snap.tags) ? [...snap.tags] : [],
            content: snap.content || "",
            fileMeta: snap.fileMeta ? { ...snap.fileMeta } : null,
            linkMeta: snap.linkMeta ? { ...snap.linkMeta } : null,
          };
          derivedFromBranchId = srcBranch.id;
          derivedFromRevisionId = srcRev?.revisionId || srcBranch.headRevisionId || "";
          derivedFromAuthorUid = srcBranch.ownerUid || "";
          derivedFromAuthorName = resolveLiveName(srcBranch.ownerUid, srcBranch.ownerName);
        }
      }

      const now = Date.now();
      const myCount = asset.branches.filter((b) => String(b.ownerUid) === String(actor.uid)).length;
      const defaultName = myCount === 0 ? `${actor.displayName} 的分支` : `${actor.displayName} 的分支 #${myCount + 1}`;
      const branchName = String(body.name || defaultName).trim().slice(0, 60) || defaultName;
      const branch = {
        id: crypto.randomUUID(),
        assetId: asset.id,
        parentBranchId: "main", // Strictly 2-layer: every fork attaches directly to main
        name: branchName,
        ownerUid: actor.uid,
        ownerName: actor.displayName,
        status: "active",
        baseMainRevisionId: mainRevId,
        baseMainVersion: asset.version || 1,
        headRevisionId: mainRevId,
        revisionCount: 0,
        derivedFromRevisionId,
        derivedFromBranchId,
        derivedFromAuthorUid,
        derivedFromAuthorName,
        draft: { ...seed, updatedAt: now },
        draftDirty: false,
        mergedIntoRevisionId: "",
        mergedAt: 0,
        promotedAssetId: "",
        submissionId: "",
        createdAt: now,
        updatedAt: now,
      };
      asset.branches.unshift(branch);
      saveStore();
      return ok(res, { branch: enrichBranch(asset, branch), asset: enrichAssetAttribution(asset, team) });
    }

    // Zero-approval provenance-matched branch upload: any active team member can push a branch
    // directly as long as the origin asset still exists (active, non-archived) in team storage.
    // Only merging back into main (submit-merge) requires admin review.
    const branchPushMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/branch-push$/);
    if (req.method === "POST" && branchPushMatch) {
      if (!ensureNotArchived()) return;
      const asset = (team.assets || []).find((a) => a.id === branchPushMatch[1]);
      if (!asset || asset.archived) {
        return fail(res, 404, "ORIGIN_NOT_FOUND", "源条目在团队存储中已不存在或已归档，请作为新条目上传");
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      asset.branches ||= [];
      const mainRevId = ensureMainRevisionId(asset);
      const mainHist = readAssetHistory(team.id, asset.id);
      if (mainHist.length === 0) {
        appendAssetHistory(team.id, asset, "当前版本", "create");
      }

      const candidate = {
        kind: asset.kind,
        slug: asset.slug,
        title: body.title ?? asset.title,
        description: body.description ?? asset.description ?? "",
        content: body.content ?? (asset.kind === "file" ? "" : asset.content || ""),
        tags: body.tags !== undefined ? body.tags : asset.tags || [],
        fileMeta: body.fileMeta !== undefined ? body.fileMeta : asset.fileMeta || null,
        linkMeta: body.linkMeta !== undefined ? body.linkMeta : asset.linkMeta || null,
      };
      const v = validateAssetFields(candidate);
      if (v.error) return fail(res, 400, "INVALID_ASSET", v.error);

      const now = Date.now();
      let branch = asset.branches.find(
        (b) => String(b.ownerUid) === String(actor.uid) && b.status !== "merged" && !b.mergedAt
      );
      if (!branch) {
        // Resolve exact base main revision from provenance if still present in main history
        const reqBaseRevId = String(body.baseMainRevisionId || "").trim();
        const reqBaseVer = Number(body.baseMainVersion || 0);
        const matchedMainSnap =
          (reqBaseRevId && mainHist.find((r) => r.revisionId === reqBaseRevId)) ||
          (reqBaseVer && mainHist.find((r) => r.version === reqBaseVer)) ||
          null;
        const baseMainRevisionId = matchedMainSnap?.revisionId || mainRevId;
        const baseMainVersion = matchedMainSnap?.version || asset.version || 1;

        let derivedFromBranchId = "";
        let derivedFromRevisionId = "";
        let derivedFromAuthorUid = "";
        let derivedFromAuthorName = "";
        const reqDerivedBrId = String(body.derivedFromBranchId || "").trim();
        const reqDerivedRevId = String(body.derivedFromRevisionId || "").trim();
        if (reqDerivedBrId) {
          const srcBr = asset.branches.find((b) => b.id === reqDerivedBrId);
          if (srcBr) {
            derivedFromBranchId = srcBr.id;
            derivedFromRevisionId = reqDerivedRevId || srcBr.headRevisionId || "";
            derivedFromAuthorUid = srcBr.ownerUid || "";
            derivedFromAuthorName = resolveLiveName(srcBr.ownerUid, srcBr.ownerName);
          }
        }

        const myCount = asset.branches.filter((b) => String(b.ownerUid) === String(actor.uid)).length;
        const defaultName = myCount === 0 ? `${actor.displayName} 的分支` : `${actor.displayName} 的分支 #${myCount + 1}`;
        const branchName = String(body.branchName || body.name || defaultName).trim().slice(0, 60) || defaultName;
        branch = {
          id: crypto.randomUUID(),
          assetId: asset.id,
          parentBranchId: "main",
          name: branchName,
          ownerUid: actor.uid,
          ownerName: actor.displayName,
          status: "active",
          baseMainRevisionId,
          baseMainVersion,
          headRevisionId: baseMainRevisionId,
          revisionCount: 0,
          derivedFromRevisionId,
          derivedFromBranchId,
          derivedFromAuthorUid,
          derivedFromAuthorName,
          draft: { ...v.value, updatedAt: now },
          draftDirty: false,
          mergedIntoRevisionId: "",
          mergedAt: 0,
          promotedAssetId: "",
          submissionId: "",
          createdAt: now,
          updatedAt: now,
        };
        asset.branches.unshift(branch);
      }

      const nextSeq = Number(branch.revisionCount || 0) + 1;
      const revId = `brev-${crypto.randomBytes(6).toString("hex")}`;
      const rev = {
        revisionId: revId,
        seq: nextSeq,
        branchId: branch.id,
        assetId: asset.id,
        baseMainRevisionId: branch.baseMainRevisionId,
        baseMainVersion: branch.baseMainVersion,
        title: v.value.title,
        description: v.value.description,
        tags: v.value.tags,
        content: v.value.content,
        fileMeta: v.value.fileMeta || null,
        linkMeta: v.value.linkMeta || null,
        note: String(body.note || `本地上传分支版本 r${nextSeq}`).trim().slice(0, 240),
        authorUid: actor.uid,
        authorName: actor.displayName,
        createdAt: now,
      };
      appendBranchHistory(team.id, asset, branch, rev);
      branch.draft = {
        title: v.value.title,
        description: v.value.description,
        tags: v.value.tags,
        content: v.value.content,
        fileMeta: v.value.fileMeta || null,
        linkMeta: v.value.linkMeta || null,
        updatedAt: now,
      };
      branch.headRevisionId = revId;
      branch.revisionCount = nextSeq;
      branch.draftDirty = false;
      branch.status = branch.submissionId ? "pending_merge" : "active";
      branch.updatedAt = now;
      saveStore();
      return ok(res, {
        mode: "branch",
        branch: enrichBranch(asset, branch),
        revision: rev,
        asset: enrichAssetAttribution(asset, team),
      });
    }

    const branchDraftMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/branches\/([a-zA-Z0-9-]+)\/draft$/);
    if (req.method === "PUT" && branchDraftMatch) {
      if (!ensureNotArchived()) return;
      const asset = (team.assets || []).find((a) => a.id === branchDraftMatch[1]);
      if (!asset) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在");
      const branch = (asset.branches || []).find((b) => b.id === branchDraftMatch[2]);
      if (!branch) return fail(res, 404, "BRANCH_NOT_FOUND", "分支不存在");
      if (String(branch.ownerUid) !== String(actor.uid)) {
        return fail(res, 403, "BRANCH_OWNER_REQUIRED", "仅分支创建者可编辑该分支草稿；你可以参考此分支另起自己的平行分支");
      }
      if (branch.status === "merged") {
        return fail(res, 400, "BRANCH_MERGED", "该分支已合并入主干，请新建平行分支继续修改");
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const now = Date.now();
      const prevDraft = branch.draft || {};
      branch.draft = {
        title: String(body.title ?? prevDraft.title ?? asset.title).trim().slice(0, MAX_TITLE),
        description: String(body.description ?? prevDraft.description ?? "").trim().slice(0, MAX_DESC),
        content: String(body.content ?? prevDraft.content ?? "").slice(0, MAX_CONTENT),
        tags: body.tags !== undefined ? normalizeTags(body.tags) : prevDraft.tags || [],
        fileMeta: body.fileMeta !== undefined ? body.fileMeta : prevDraft.fileMeta || null,
        linkMeta: body.linkMeta !== undefined ? body.linkMeta : prevDraft.linkMeta || null,
        updatedAt: now,
      };
      branch.draftDirty = true;
      branch.updatedAt = now;
      saveStore();
      return ok(res, { branch: enrichBranch(asset, branch) });
    }

    const branchRevMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/branches\/([a-zA-Z0-9-]+)\/revisions$/);
    if (req.method === "POST" && branchRevMatch) {
      if (!ensureNotArchived()) return;
      const asset = (team.assets || []).find((a) => a.id === branchRevMatch[1]);
      if (!asset) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在");
      const branch = (asset.branches || []).find((b) => b.id === branchRevMatch[2]);
      if (!branch) return fail(res, 404, "BRANCH_NOT_FOUND", "分支不存在");
      if (String(branch.ownerUid) !== String(actor.uid)) {
        return fail(res, 403, "BRANCH_OWNER_REQUIRED", "仅分支创建者可在该分支提交版本");
      }
      if (branch.status === "merged") {
        return fail(res, 400, "BRANCH_MERGED", "该分支已合并入主干，请新建平行分支");
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const d = branch.draft || {};
      const candidate = {
        kind: asset.kind,
        slug: asset.slug,
        title: body.title ?? d.title ?? asset.title,
        description: body.description ?? d.description ?? asset.description ?? "",
        content: body.content ?? d.content ?? "",
        tags: body.tags !== undefined ? body.tags : d.tags || asset.tags || [],
        fileMeta: body.fileMeta !== undefined ? body.fileMeta : d.fileMeta || null,
        linkMeta: body.linkMeta !== undefined ? body.linkMeta : d.linkMeta || null,
      };
      const fields = validateAssetFields(candidate);
      if (fields.error) return fail(res, 400, "INVALID_ASSET", fields.error);

      const now = Date.now();
      const nextSeq = (branch.revisionCount || 0) + 1;
      const revId = crypto.randomUUID();
      const rev = {
        revisionId: revId,
        branchId: branch.id,
        parentRevisionId: branch.headRevisionId || branch.baseMainRevisionId || "",
        derivedFromRevisionId: nextSeq === 1 ? branch.derivedFromRevisionId || "" : "",
        seq: nextSeq,
        kind: fields.kind,
        slug: fields.slug,
        title: fields.title,
        description: fields.description,
        content: fields.content,
        tags: fields.tags,
        fileMeta: fields.fileMeta,
        linkMeta: fields.linkMeta,
        contentSha256: computeAssetContentSha256(fields),
        note: String(body.note || "").trim().slice(0, 240) || `分支版本 r${nextSeq}`,
        authorUid: actor.uid,
        authorName: actor.displayName,
        createdAt: now,
      };
      appendBranchHistory(team.id, asset, branch, rev);
      branch.headRevisionId = revId;
      branch.revisionCount = nextSeq;
      branch.draft = {
        title: fields.title,
        description: fields.description,
        content: fields.content,
        tags: fields.tags,
        fileMeta: fields.fileMeta,
        linkMeta: fields.linkMeta,
        updatedAt: now,
      };
      branch.draftDirty = false;
      branch.updatedAt = now;
      saveStore();
      return ok(res, { revision: rev, branch: enrichBranch(asset, branch) });
    }

    const branchSyncMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/branches\/([a-zA-Z0-9-]+)\/sync-main$/);
    if (req.method === "POST" && branchSyncMatch) {
      if (!ensureNotArchived()) return;
      const asset = (team.assets || []).find((a) => a.id === branchSyncMatch[1]);
      if (!asset) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在");
      const branch = (asset.branches || []).find((b) => b.id === branchSyncMatch[2]);
      if (!branch) return fail(res, 404, "BRANCH_NOT_FOUND", "分支不存在");
      if (String(branch.ownerUid) !== String(actor.uid)) {
        return fail(res, 403, "BRANCH_OWNER_REQUIRED", "仅分支创建者可将主干改动同步到自己的分支");
      }
      if (branch.status === "merged") {
        return fail(res, 400, "BRANCH_MERGED", "该分支已合并入主干");
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const mode = String(body.mode || "apply").trim();
      const mainRevId = ensureMainRevisionId(asset);
      const baseSnap = findMainRevisionSnapshot(team.id, asset, branch.baseMainRevisionId, branch.baseMainVersion);
      const branchContent = String(branch.draft?.content ?? "");
      const mainContent = String(asset.content ?? "");
      const baseContent = String(baseSnap?.content ?? "");

      if (asset.kind === "file") {
        if (mode === "preview") {
          return ok(res, {
            synced: false,
            isBinary: true,
            hasConflict: Boolean(branch.draft?.fileMeta?.sha256 && asset.fileMeta?.sha256 && branch.draft.fileMeta.sha256 !== asset.fileMeta.sha256),
            mainFileMeta: asset.fileMeta || null,
            branchFileMeta: branch.draft?.fileMeta || null,
            mainVersion: asset.version || 1,
            mainHeadRevisionId: mainRevId,
          });
        }
        const now = Date.now();
        if (body.useMainFile) {
          branch.draft = { ...(branch.draft || {}), fileMeta: asset.fileMeta ? { ...asset.fileMeta } : null, updatedAt: now };
          branch.draftDirty = true;
        }
        branch.baseMainRevisionId = mainRevId;
        branch.baseMainVersion = asset.version || 1;
        branch.updatedAt = now;
        saveStore();
        return ok(res, { synced: true, isBinary: true, branch: enrichBranch(asset, branch) });
      }

      const merged = threeWayMergeText(baseContent, mainContent, branchContent, {
        ours: `主干 main (v${asset.version || 1})`,
        theirs: `我的分支 (${branch.name})`,
      });
      if (mode === "preview" || (merged.hasConflict && typeof body.resolvedContent !== "string")) {
        return ok(res, {
          synced: false,
          isBinary: false,
          hasConflict: merged.hasConflict,
          mergedContent: merged.mergedContent,
          conflicts: merged.conflicts,
          baseContent,
          mainContent,
          branchContent,
          mainVersion: asset.version || 1,
          mainHeadRevisionId: mainRevId,
        });
      }
      const finalContent = typeof body.resolvedContent === "string" ? body.resolvedContent : merged.mergedContent;
      const now = Date.now();
      branch.draft = {
        ...(branch.draft || {}),
        title: branch.draft?.title || asset.title,
        description: branch.draft?.description || asset.description || "",
        tags: branch.draft?.tags || asset.tags || [],
        content: finalContent,
        linkMeta: branch.draft?.linkMeta || asset.linkMeta || null,
        updatedAt: now,
      };
      branch.draftDirty = true;
      branch.baseMainRevisionId = mainRevId;
      branch.baseMainVersion = asset.version || 1;
      branch.updatedAt = now;
      saveStore();
      return ok(res, {
        synced: true,
        hasConflict: false,
        mergedContent: finalContent,
        branch: enrichBranch(asset, branch),
      });
    }

    const branchSubmitMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/branches\/([a-zA-Z0-9-]+)\/submit-merge$/);
    if (req.method === "POST" && branchSubmitMatch) {
      if (!ensureNotArchived()) return;
      const asset = (team.assets || []).find((a) => a.id === branchSubmitMatch[1]);
      if (!asset || asset.archived) return fail(res, 404, "ASSET_NOT_FOUND", "资料不存在或已归档");
      const branch = (asset.branches || []).find((b) => b.id === branchSubmitMatch[2]);
      if (!branch) return fail(res, 404, "BRANCH_NOT_FOUND", "分支不存在");
      if (String(branch.ownerUid) !== String(actor.uid)) {
        return fail(res, 403, "BRANCH_OWNER_REQUIRED", "仅分支创建者可发起合并申请");
      }
      if (branch.status === "merged") {
        return fail(res, 400, "BRANCH_MERGED", "该分支已合并入主干");
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      let hist = readBranchHistory(team.id, asset.id, branch.id);
      if (hist.length === 0 || (branch.draftDirty && body.autoCommit)) {
        if (!body.autoCommit && hist.length === 0) {
          return fail(res, 400, "NO_COMMITTED_REVISION", "请先在分支中点击「提交版本/发布」生成不可变节点，再发起合并申请");
        }
        const d = branch.draft || {};
        const fields = validateAssetFields({
          kind: asset.kind,
          slug: asset.slug,
          title: d.title || asset.title,
          description: d.description || "",
          content: d.content || "",
          tags: d.tags || [],
          fileMeta: d.fileMeta || null,
          linkMeta: d.linkMeta || null,
        });
        if (fields.error) return fail(res, 400, "INVALID_ASSET", fields.error);
        const now = Date.now();
        const nextSeq = (branch.revisionCount || 0) + 1;
        const revId = crypto.randomUUID();
        const rev = {
          revisionId: revId,
          branchId: branch.id,
          parentRevisionId: branch.headRevisionId || branch.baseMainRevisionId || "",
          derivedFromRevisionId: nextSeq === 1 ? branch.derivedFromRevisionId || "" : "",
          seq: nextSeq,
          ...fields,
          contentSha256: computeAssetContentSha256(fields),
          note: String(body.note || "").trim().slice(0, 240) || `分支版本 r${nextSeq}`,
          authorUid: actor.uid,
          authorName: actor.displayName,
          createdAt: now,
        };
        hist = appendBranchHistory(team.id, asset, branch, rev);
        branch.headRevisionId = revId;
        branch.revisionCount = nextSeq;
        branch.draftDirty = false;
        branch.updatedAt = now;
      }

      const headRev = hist.find((r) => r.revisionId === branch.headRevisionId) || hist[0];
      const note = String(body.note || headRev.note || "").trim().slice(0, 300);
      const now = Date.now();
      team.submissions ||= [];
      let sub = branch.submissionId
        ? team.submissions.find((s) => s.id === branch.submissionId && s.status === "pending")
        : null;
      if (sub) {
        sub.title = headRev.title;
        sub.description = headRev.description || "";
        sub.content = headRev.content || "";
        sub.tags = headRev.tags || [];
        sub.fileMeta = headRev.fileMeta || null;
        sub.linkMeta = headRev.linkMeta || null;
        sub.sourceRevisionId = headRev.revisionId;
        sub.baseMainRevisionId = branch.baseMainRevisionId;
        sub.baseVersion = branch.baseMainVersion || 1;
        sub.note = note || sub.note;
        sub.updatedAt = now;
      } else {
        sub = {
          id: crypto.randomUUID(),
          teamId: team.id,
          action: "update",
          submitterUid: actor.uid,
          submitterName: actor.displayName,
          targetAssetId: asset.id,
          branchId: branch.id,
          branchName: branch.name,
          sourceRevisionId: headRev.revisionId,
          baseMainRevisionId: branch.baseMainRevisionId,
          baseVersion: branch.baseMainVersion || 1,
          derivedFromRevisionId: branch.derivedFromRevisionId || "",
          kind: headRev.kind || asset.kind,
          slug: headRev.slug || asset.slug,
          title: headRev.title,
          description: headRev.description || "",
          content: headRev.content || "",
          tags: headRev.tags || [],
          fileMeta: headRev.fileMeta || null,
          linkMeta: headRev.linkMeta || null,
          note: note || `合并分支「${branch.name}」到主干`,
          comments: [],
          status: "pending",
          reviewNote: "",
          createdAt: now,
          updatedAt: now,
        };
        team.submissions.unshift(sub);
        if (team.submissions.length > 200) team.submissions = team.submissions.slice(0, 200);
      }
      branch.status = "pending_merge";
      branch.submissionId = sub.id;
      branch.updatedAt = now;
      saveStore();
      return ok(res, { submission: enrichSubmission(team, sub), branch: enrichBranch(asset, branch) });
    }

    // ---- Member Submissions (Create / Update / Archive + Conflict Check + Comments + Resubmit) ----
    if (req.method === "POST" && rest === "submissions") {
      if (!ensureNotArchived()) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const subAction = ["create", "update", "archive"].includes(body.action)
        ? body.action
        : body.targetAssetId
          ? "update"
          : "create";
      const targetAssetId = String(body.targetAssetId || "").trim();
      const targetAsset = targetAssetId ? (team.assets || []).find((a) => a.id === targetAssetId) : null;
      if ((subAction === "update" || subAction === "archive") && !targetAsset) {
        return fail(res, 404, "TARGET_NOT_FOUND", "要修改或归档的目标资料不存在");
      }

      let fields;
      if (subAction === "archive") {
        fields = {
          kind: targetAsset.kind,
          slug: targetAsset.slug,
          title: targetAsset.title,
          description: targetAsset.description || "",
          content: targetAsset.content || "",
          tags: targetAsset.tags || [],
          fileMeta: targetAsset.fileMeta || null,
          linkMeta: targetAsset.linkMeta || null,
        };
      } else {
        fields = validateAssetFields(body);
        if (fields.error) return fail(res, 400, "INVALID_ASSET", fields.error);
      }

      const note = String(body.note || "").trim().slice(0, 300);
      const baseVersion = targetAsset ? Number(body.baseVersion || targetAsset.version || 1) : 0;
      const baseMainRevisionId = targetAsset ? String(body.baseMainRevisionId || ensureMainRevisionId(targetAsset)) : "";
      team.submissions ||= [];
      const sub = {
        id: crypto.randomUUID(),
        teamId: team.id,
        action: subAction,
        submitterUid: actor.uid,
        submitterName: actor.displayName,
        targetAssetId,
        baseVersion,
        baseMainRevisionId,
        ...fields,
        note,
        comments: [],
        status: "pending",
        reviewNote: "",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      team.submissions.unshift(sub);
      if (team.submissions.length > 200) team.submissions = team.submissions.slice(0, 200);
      saveStore();
      return ok(res, { submission: enrichSubmission(team, sub) });
    }

    const subCommentMatch = rest.match(/^submissions\/([a-zA-Z0-9-]+)\/comment$/);
    if (req.method === "POST" && subCommentMatch) {
      if (!ensureNotArchived()) return;
      const sub = (team.submissions || []).find((s) => s.id === subCommentMatch[1]);
      if (!sub) return fail(res, 404, "SUBMISSION_NOT_FOUND", "建议单不存在");
      if (!isAdmin && String(sub.submitterUid) !== actor.uid) {
        return fail(res, 403, "FORBIDDEN", "无权评论此建议单");
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const text = String(body.text || "").trim().slice(0, 500);
      if (!text) return fail(res, 400, "EMPTY_COMMENT", "请填写留言内容");
      sub.comments ||= [];
      const cmt = { id: crypto.randomUUID(), uid: actor.uid, authorName: actor.displayName, isAdmin, text, createdAt: Date.now() };
      sub.comments.push(cmt);
      sub.updatedAt = Date.now();
      saveStore();
      return ok(res, { comment: cmt, submission: enrichSubmission(team, sub) });
    }

    const subResubmitMatch = rest.match(/^submissions\/([a-zA-Z0-9-]+)\/resubmit$/);
    if (req.method === "POST" && subResubmitMatch) {
      if (!ensureNotArchived()) return;
      const sub = (team.submissions || []).find((s) => s.id === subResubmitMatch[1] && String(s.submitterUid) === actor.uid);
      if (!sub) return fail(res, 404, "SUBMISSION_NOT_FOUND", "建议单不存在或无权修改");
      if (sub.status === "approved") return fail(res, 400, "ALREADY_APPROVED", "该建议已被采纳");
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const fields = validateAssetFields({ ...sub, ...body, kind: sub.kind });
      if (fields.error) return fail(res, 400, "INVALID_ASSET", fields.error);
      const targetAsset = sub.targetAssetId ? (team.assets || []).find((a) => a.id === sub.targetAssetId) : null;
      sub.title = fields.title;
      sub.description = fields.description;
      sub.content = fields.content;
      sub.tags = fields.tags;
      sub.fileMeta = fields.fileMeta;
      sub.linkMeta = fields.linkMeta;
      sub.baseVersion = targetAsset ? targetAsset.version || 1 : 0;
      sub.baseMainRevisionId = targetAsset ? ensureMainRevisionId(targetAsset) : "";
      if (typeof body.note === "string") sub.note = body.note.trim().slice(0, 300);
      sub.status = "pending";
      sub.updatedAt = Date.now();
      saveStore();
      return ok(res, { submission: enrichSubmission(team, sub) });
    }

    const subMergePreviewMatch = rest.match(/^submissions\/([a-zA-Z0-9-]+)\/merge-preview$/);
    if (req.method === "POST" && subMergePreviewMatch) {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅负责人或管理员可预览合并结果");
      const sub = (team.submissions || []).find((s) => s.id === subMergePreviewMatch[1]);
      if (!sub) return fail(res, 404, "SUBMISSION_NOT_FOUND", "建议单不存在");
      const enriched = enrichSubmission(team, sub);
      const target = sub.targetAssetId ? (team.assets || []).find((a) => a.id === sub.targetAssetId) : null;
      if (!target || sub.action === "create") {
        return ok(res, {
          kind: sub.kind,
          isBinary: sub.kind === "file",
          hasConflict: false,
          mergedContent: sub.content || "",
          conflicts: [],
          baseContent: "",
          oursContent: "",
          theirsContent: sub.content || "",
          theirsFileMeta: sub.fileMeta || null,
          theirsLinkMeta: sub.linkMeta || null,
          strategies: sub.kind === "file" ? ["overwrite_main", "keep_main", "promote_new"] : [],
        });
      }
      if (sub.kind === "file") {
        return ok(res, {
          kind: "file",
          isBinary: true,
          hasConflict: enriched.hasConflict,
          baseVersion: enriched.baseVersion,
          currentVersion: enriched.currentVersion,
          oursTitle: target.title,
          theirsTitle: sub.title,
          oursFileMeta: target.fileMeta || null,
          theirsFileMeta: sub.fileMeta || null,
          strategies: ["overwrite_main", "keep_main", "promote_new"],
        });
      }
      const baseSnap = findMainRevisionSnapshot(team.id, target, sub.baseMainRevisionId, sub.baseVersion);
      const baseContent = String(baseSnap?.content ?? "");
      const oursContent = String(target.content ?? "");
      const theirsContent = String(sub.content ?? "");
      const merged = threeWayMergeText(baseContent, oursContent, theirsContent, {
        ours: `主干 main (v${target.version || 1})`,
        theirs: sub.branchName ? `分支 ${sub.branchName}` : `${resolveLiveName(sub.submitterUid, sub.submitterName)} 的投稿`,
      });
      return ok(res, {
        kind: sub.kind,
        isBinary: false,
        hasConflict: merged.hasConflict,
        mergedContent: merged.mergedContent,
        conflicts: merged.conflicts,
        baseVersion: enriched.baseVersion,
        currentVersion: enriched.currentVersion,
        baseContent,
        oursContent,
        theirsContent,
        oursLinkMeta: target.linkMeta || null,
        theirsLinkMeta: sub.linkMeta || null,
      });
    }

    const subRevMatch = rest.match(/^submissions\/([a-zA-Z0-9-]+)\/review$/);
    if (req.method === "POST" && subRevMatch) {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅负责人或管理员可审批投稿与修订建议");
      if (!ensureNotArchived()) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const mergeStrategy = String(body.mergeStrategy || "").trim(); // "overwrite_main" | "keep_main" | "promote_new"
      const decision = mergeStrategy === "keep_main"
        ? "reject"
        : mergeStrategy === "overwrite_main" || mergeStrategy === "promote_new"
          ? "approve"
          : String(body.decision || "").trim();
      const reviewNote = String(body.reviewNote || "").trim().slice(0, 240);
      const forceOverwrite = Boolean(body.forceOverwrite);
      const hasMergedContent = typeof body.mergedContent === "string";
      if (!["approve", "reject"].includes(decision)) return fail(res, 400, "INVALID_DECISION", "decision 必须是 approve 或 reject");
      const sub = (team.submissions || []).find((s) => s.id === subRevMatch[1] && s.status === "pending");
      if (!sub) return fail(res, 404, "SUBMISSION_NOT_FOUND", "建议单不存在或已处理");

      const enriched = enrichSubmission(team, sub);
      const targetAsset = sub.targetAssetId ? (team.assets || []).find((a) => a.id === sub.targetAssetId) : null;
      const linkedBranch = targetAsset && sub.branchId
        ? (targetAsset.branches || []).find((b) => b.id === sub.branchId)
        : null;

      if (decision === "approve" && enriched.hasConflict && !forceOverwrite && !hasMergedContent && mergeStrategy !== "promote_new") {
        return fail(
          res,
          409,
          "VERSION_CONFLICT",
          `此期间该资料已更新至第 ${enriched.currentVersion} 版（建议基于第 ${enriched.baseVersion} 版），请核对最新版差异或执行三方合并后再确认`
        );
      }

      const now = Date.now();
      sub.status = decision === "approve" ? "approved" : "rejected";
      sub.mergeStrategy = mergeStrategy || (decision === "approve" ? "overwrite_main" : "reject");
      sub.reviewNote = reviewNote || (mergeStrategy === "keep_main" ? "管理员选择保留主干版本" : mergeStrategy === "promote_new" ? "管理员已将此投稿转正为独立条目" : "");
      sub.reviewedAt = now;
      sub.reviewedByUid = actor.uid;
      sub.reviewedBy = actor.displayName;
      if (sub.reviewNote) {
        sub.comments ||= [];
        sub.comments.push({ id: crypto.randomUUID(), uid: actor.uid, authorName: actor.displayName, isAdmin: true, text: `${decision === "approve" ? "【采纳】" : "【退回】"}${sub.reviewNote}`, createdAt: now });
      }
      let asset = null;
      if (decision === "approve") {
        const subName = resolveLiveName(sub.submitterUid, sub.submitterName);
        if (sub.action === "archive" && sub.targetAssetId) {
          asset = targetAsset;
          if (asset) {
            asset.archived = true;
            asset.archivedAt = now;
            asset.archivedByUid = actor.uid;
            asset.archivedByName = actor.displayName;
            asset.updatedAt = now;
            team.revision = (team.revision || 1) + 1;
            team.updatedAt = now;
            recordTimeline(team, {
              action: "asset_archived",
              summary: `采纳 ${subName} 的建议，归档下架「${asset.title}」`,
              actorUid: actor.uid,
              actorName: actor.displayName,
              contributorUid: sub.submitterUid,
              contributorName: subName,
              reviewerUid: actor.uid,
              reviewerName: actor.displayName,
              assetId: asset.id,
              assetTitle: asset.title,
              assetKind: asset.kind,
            });
          }
        } else if (mergeStrategy === "promote_new") {
          const promoteTitle = String(body.promoteTitle || sub.title || "独立条目").trim().slice(0, MAX_TITLE);
          const promoteSlug = sanitizeSlug(body.promoteSlug || `${sub.slug || promoteTitle}-copy`, sub.kind);
          asset = upsertTeamAsset(
            team,
            {
              kind: sub.kind,
              slug: promoteSlug,
              title: promoteTitle,
              description: sub.description,
              content: hasMergedContent ? body.mergedContent : sub.content,
              tags: sub.tags,
              fileMeta: sub.fileMeta,
              linkMeta: sub.linkMeta,
            },
            sub.submitterUid,
            subName,
            {
              targetAssetId: "",
              allowDuplicateSlug: true,
              changeNote: sub.note || `由 ${subName} 的投稿转正为独立条目`,
              action: "create",
              reviewerUid: actor.uid,
              reviewerName: actor.displayName,
              sourceBranchId: sub.branchId || "",
              extraHistory: { approvedByUid: actor.uid, approvedBy: actor.displayName, submissionId: sub.id, promotedFromAssetId: sub.targetAssetId || "" },
            }
          );
          sub.promotedAssetId = asset.id;
          if (linkedBranch) {
            linkedBranch.status = "merged";
            linkedBranch.promotedAssetId = asset.id;
            linkedBranch.mergedIntoRevisionId = ensureMainRevisionId(asset);
            linkedBranch.mergedAt = now;
            linkedBranch.updatedAt = now;
          }
        } else {
          const prevMainRevId = targetAsset ? ensureMainRevisionId(targetAsset) : "";
          const finalContent = hasMergedContent ? body.mergedContent : sub.content;
          if (sub.kind !== "file" && sub.kind !== "link" && !String(finalContent || "").trim()) {
            return fail(res, 400, "INVALID_ASSET", "合并后的正文内容不能为空");
          }
          asset = upsertTeamAsset(
            team,
            {
              kind: sub.kind,
              slug: sub.slug,
              title: body.mergedTitle ? String(body.mergedTitle).trim().slice(0, MAX_TITLE) : sub.title,
              description: sub.description,
              content: finalContent,
              tags: sub.tags,
              fileMeta: sub.fileMeta,
              linkMeta: sub.linkMeta,
            },
            sub.submitterUid,
            subName,
            {
              targetAssetId: sub.targetAssetId,
              changeNote: sub.note || (sub.branchName ? `合并分支「${sub.branchName}」（${subName}）` : `采纳自 ${subName} 的建议`),
              action: sub.targetAssetId ? "update" : "create",
              reviewerUid: actor.uid,
              reviewerName: actor.displayName,
              mergeParents: [prevMainRevId, sub.sourceRevisionId || ""].filter(Boolean),
              sourceBranchId: sub.branchId || "",
              extraHistory: { approvedByUid: actor.uid, approvedBy: actor.displayName, submissionId: sub.id, sourceRevisionId: sub.sourceRevisionId || "" },
            }
          );
          if (linkedBranch) {
            linkedBranch.status = "merged";
            linkedBranch.mergedIntoRevisionId = ensureMainRevisionId(asset);
            linkedBranch.mergedAt = now;
            linkedBranch.updatedAt = now;
          }
        }
      } else if (linkedBranch) {
        linkedBranch.status = "active";
        linkedBranch.updatedAt = now;
      }
      saveStore();
      return ok(res, {
        submission: enrichSubmission(team, sub),
        asset: asset ? enrichAssetAttribution(asset, team) : null,
        revision: team.revision,
        manifestHash: computeTeamManifestHash(team),
      });
    }

    return fail(res, 404, "NOT_FOUND", "团队接口不存在");
  }

  // ---- School Public Hub ----
  async function handleHub(req, res, pathname) {
    if (req.method === "GET" && pathname === "/client-api/collab/hub") {
      const u = new URL(req.url, "http://127.0.0.1");
      const q = String(u.searchParams.get("q") || "").trim().toLowerCase();
      const school = String(u.searchParams.get("school") || "").trim().toLowerCase();
      const kind = String(u.searchParams.get("kind") || "").trim().toLowerCase();
      const sort = String(u.searchParams.get("sort") || "latest").trim();

      const active = Object.values(store.hubAssets).filter((a) => a && !a.revoked && !a.hidden);
      const schoolCounts = new Map();
      const kindCounts = { skill: 0, workflow: 0, rule: 0, doc: 0 };
      for (const a of active) {
        if (a.school) schoolCounts.set(a.school, (schoolCounts.get(a.school) || 0) + 1);
        if (kindCounts[a.kind] !== undefined) kindCounts[a.kind]++;
      }
      const schools = [...schoolCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 15)
        .map(([name, count]) => ({ name, count }));

      let filtered = active.filter((a) => {
        if (school && String(a.school || "").toLowerCase() !== school) return false;
        if (kind === "method" || kind === "skill") {
          if (a.kind !== "skill" && a.kind !== "workflow") return false;
        } else if (kind === "material") {
          if (a.kind !== "doc" && a.kind !== "file" && a.kind !== "link") return false;
        } else if (kind && VALID_KINDS.has(kind) && a.kind !== kind) {
          return false;
        }
        if (q) {
          const hay = `${a.title} ${a.description} ${a.school} ${a.authorName} ${(a.tags || []).join(" ")} ${a.content}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (sort === "popular") {
        filtered.sort((a, b) => (b.downloadCount || 0) - (a.downloadCount || 0) || b.createdAt - a.createdAt);
      } else {
        filtered.sort((a, b) => b.createdAt - a.createdAt);
      }

      const items = filtered.slice(0, 50).map((a) => ({
        id: a.id,
        kind: a.kind,
        slug: a.slug,
        title: a.title,
        description: a.description,
        school: a.school || "",
        tags: a.tags || [],
        authorUid: a.authorUid,
        authorName: a.authorName,
        sourceTeamName: a.sourceTeamName || "",
        excerpt: a.content.length > 200 ? `${a.content.slice(0, 200)}…` : a.content,
        downloadCount: a.downloadCount || 0,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      }));
      return ok(res, { items, total: filtered.length, facets: { schools, kinds: kindCounts } });
    }

    const detailMatch = pathname.match(/^\/client-api\/collab\/hub\/([a-zA-Z0-9-]+)$/);
    if (req.method === "GET" && detailMatch) {
      const item = store.hubAssets[detailMatch[1]];
      if (!item || item.revoked || item.hidden) return fail(res, 410, "HUB_GONE", "该公共资源已撤回或下架");
      return ok(res, { asset: item });
    }

    if (req.method === "POST" && pathname === "/client-api/collab/hub") {
      const actor = requireActor(req, res);
      if (!actor) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      if (body.kind === "file") return fail(res, 400, "UNSUPPORTED_HUB_KIND", "公共区首期仅支持发布文本类 Skill、工作流、规范与文档");
      const fields = validateAssetFields(body);
      if (fields.error) return fail(res, 400, "INVALID_ASSET", fields.error);
      const safety = scanPublicHubSafety(fields);
      if (!safety.ok) return fail(res, 400, safety.code, safety.error);
      const myActiveHub = Object.values(store.hubAssets).filter((x) => x && !x.revoked && !x.hidden && String(x.authorUid) === actor.uid);
      if (myActiveHub.length >= MAX_HUB_PER_USER) {
        return fail(res, 400, "HUB_LIMIT", `单个账号最多同时保留 ${MAX_HUB_PER_USER} 份公开分享，请先撤回旧条目`);
      }
      const recentPubCount = Object.values(store.hubAssets).filter(
        (x) => x && String(x.authorUid) === actor.uid && Date.now() - (x.createdAt || 0) < HUB_PUBLISH_WINDOW_MS
      ).length;
      if (recentPubCount >= MAX_HUB_PUBLISH_PER_HOUR) {
        return fail(res, 429, "RATE_LIMITED", `发布过于频繁（每小时最多 ${MAX_HUB_PUBLISH_PER_HOUR} 份），请稍后再试`);
      }
      const rawHubSchool = typeof body.school === "string" ? body.school : actor.school || "";
      const hubSchoolCheck = validateOfficialSchool(rawHubSchool);
      if (!hubSchoolCheck.ok && typeof body.school === "string" && body.school.trim()) {
        return fail(res, 400, "INVALID_SCHOOL", hubSchoolCheck.error);
      }
      const school = hubSchoolCheck.ok ? hubSchoolCheck.value : "";
      const sourceTeamName = String(body.sourceTeamName || "").trim().slice(0, MAX_TEAM_NAME);
      const now = Date.now();
      const item = {
        id: crypto.randomUUID(),
        ...fields,
        school,
        authorUid: actor.uid,
        authorName: actor.displayName,
        sourceTeamName,
        downloadCount: 0,
        reportCount: 0,
        hidden: false,
        revoked: false,
        createdAt: now,
        updatedAt: now,
      };
      store.hubAssets[item.id] = item;
      saveStore();
      return ok(res, { asset: item });
    }

    if (req.method === "DELETE" && detailMatch) {
      const actor = requireActor(req, res);
      if (!actor) return;
      const item = store.hubAssets[detailMatch[1]];
      if (!item || String(item.authorUid) !== actor.uid) {
        return fail(res, 404, "NOT_FOUND", "资源不存在或无权撤回");
      }
      item.revoked = true;
      item.updatedAt = Date.now();
      saveStore();
      return ok(res, { revoked: true });
    }

    const dlMatch = pathname.match(/^\/client-api\/collab\/hub\/([a-zA-Z0-9-]+)\/download$/);
    if (req.method === "POST" && dlMatch) {
      const actor = requireActor(req, res);
      if (!actor) return;
      const item = store.hubAssets[dlMatch[1]];
      if (!item || item.revoked || item.hidden) return fail(res, 410, "HUB_GONE", "该资源已撤回或下架");
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const target = String(body.target || "personal").trim();
      const teamId = String(body.teamId || "").trim();

      if (target === "team") {
        const team = store.teams[teamId];
        if (!team) return fail(res, 404, "TEAM_NOT_FOUND", "目标团队不存在");
        if (team.archived) return fail(res, 403, "TEAM_ARCHIVED", "该团队已归档，无法引入新资料");
        const mem = getMember(team, actor.uid);
        if (!mem) return fail(res, 403, "NOT_MEMBER", "你还不是该团队成员");
        const fields = {
          kind: item.kind,
          slug: item.slug,
          title: item.title,
          description: item.description,
          content: item.content,
          tags: item.tags || [],
          fileMeta: null,
        };
        if (isAdminRole(mem.role)) {
          const teamAsset = upsertTeamAsset(team, fields, actor.uid, actor.displayName, {
            sourceHubId: item.id,
            changeNote: `从学校公共区引入（原作者：${item.authorName}）`,
          });
          item.downloadCount = (item.downloadCount || 0) + 1;
          saveStore();
          return ok(res, { mode: "team_installed", asset: enrichAssetAttribution(teamAsset, team), revision: team.revision, manifestHash: computeTeamManifestHash(team), downloadCount: item.downloadCount });
        } else {
          team.submissions ||= [];
          const sub = {
            id: crypto.randomUUID(),
            teamId: team.id,
            action: "create",
            submitterUid: actor.uid,
            submitterName: actor.displayName,
            targetAssetId: "",
            baseVersion: 0,
            ...fields,
            note: `建议从学校公共区引入：${item.title}（原作者：${item.authorName}）`,
            comments: [],
            status: "pending",
            reviewNote: "",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          team.submissions.unshift(sub);
          item.downloadCount = (item.downloadCount || 0) + 1;
          saveStore();
          return ok(res, { mode: "team_submitted", submission: sub, downloadCount: item.downloadCount });
        }
      }

      item.downloadCount = (item.downloadCount || 0) + 1;
      saveStore();
      return ok(res, { mode: "personal", asset: item, downloadCount: item.downloadCount });
    }

    const repMatch = pathname.match(/^\/client-api\/collab\/hub\/([a-zA-Z0-9-]+)\/report$/);
    if (req.method === "POST" && repMatch) {
      const actor = requireActor(req, res);
      if (!actor) return;
      const item = store.hubAssets[repMatch[1]];
      if (!item || item.revoked || item.hidden) return fail(res, 410, "HUB_GONE", "资源已失效");
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const reason = String(body.reason || "").trim().slice(0, 300);
      if (!reason) return fail(res, 400, "EMPTY_REASON", "请填写举报原因");
      const reporterKey = `uid:${actor.uid}`;
      const alreadyReported = store.reports.some((r) => r.hubId === item.id && r.reporterKey === reporterKey);
      if (!alreadyReported) {
        store.reports.push({ id: crypto.randomUUID(), hubId: item.id, reporterKey, reason, createdAt: Date.now() });
      }
      const distinct = new Set(store.reports.filter((r) => r.hubId === item.id).map((r) => r.reporterKey));
      item.reportCount = distinct.size;
      if (item.reportCount >= AUTO_HIDE_REPORTS) item.hidden = true;
      saveStore();
      return ok(res, { reported: true, duplicate: alreadyReported, autoHidden: Boolean(item.hidden) });
    }

    return fail(res, 404, "NOT_FOUND", "公共区接口不存在");
  }

  function genTeacherInviteCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let body = "";
    const buf = crypto.randomBytes(8);
    for (let i = 0; i < 8; i++) body += chars[buf[i] % chars.length];
    return `TCH-${body}`;
  }

  function listAllKnownUsers() {
    const uidSet = new Set(Object.keys(store.users || {}));
    for (const uid of PLATFORM_ADMIN_UIDS) uidSet.add(String(uid));
    const teamCounts = new Map();
    for (const t of Object.values(store.teams || {})) {
      if (!t || t.isStandardLibrary) continue;
      for (const m of t.members || []) {
        const id = String(m.uid);
        uidSet.add(id);
        teamCounts.set(id, (teamCounts.get(id) || 0) + 1);
      }
    }
    const rank = { admin: 0, teacher: 1, student: 2 };
    return [...uidSet]
      .filter(Boolean)
      .map((uid) => {
        const info = buildUserWithRole(uid);
        return {
          uid: info.uid,
          displayName: info.displayName,
          globalRole: info.globalRole,
          globalRoleLabel: info.globalRoleLabel,
          isBootstrapAdmin: info.isBootstrapAdmin,
          school: info.school || "",
          teamCount: teamCounts.get(uid) || 0,
          updatedAt: info.updatedAt || info.createdAt || 0,
        };
      })
      .sort((a, b) => (rank[a.globalRole] ?? 9) - (rank[b.globalRole] ?? 9) || (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async function handleRoleGovernance(req, res, pathname) {
    const actor = requireActor(req, res);
    if (!actor) return;

    // POST /client-api/collab/roles/redeem-code (any student upgrades to teacher with valid invite code)
    if (req.method === "POST" && pathname === "/client-api/collab/roles/redeem-code") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const code = String(body.code || "").trim().toUpperCase();
      if (!code) return fail(res, 400, "MISSING_CODE", "请输入教师认证码");
      const currentRole = getUserRole(actor.uid);
      if (currentRole === "admin" || currentRole === "teacher") {
        return ok(res, {
          upgraded: false,
          message: currentRole === "admin" ? "你当前已是管理员身份" : "你当前已是教师身份",
          user: buildUserWithRole(actor.uid, actor.displayName),
        });
      }
      store.roleInvites ||= [];
      const inv = store.roleInvites.find((x) => x && !x.revoked && String(x.code || "").toUpperCase() === code);
      if (!inv) return fail(res, 404, "INVALID_CODE", "认证码无效或已失效");
      const now = Date.now();
      if (inv.expiresAt && now > inv.expiresAt) {
        return fail(res, 410, "CODE_EXPIRED", "该认证码已过期，请联系管理员重新生成");
      }
      if (inv.maxUses > 0 && (inv.usedCount || 0) >= inv.maxUses) {
        return fail(res, 410, "CODE_EXHAUSTED", "该认证码使用次数已满");
      }
      const u = normalizeUserProfile(store.users[actor.uid], actor.uid, actor.displayName);
      u.globalRole = inv.role === "admin" ? "admin" : "teacher";
      u.updatedAt = now;
      store.users[actor.uid] = u;
      inv.usedCount = (inv.usedCount || 0) + 1;
      inv.usedBy ||= [];
      inv.usedBy.unshift({ uid: actor.uid, displayName: u.displayName, at: now });
      if (inv.usedBy.length > 50) inv.usedBy = inv.usedBy.slice(0, 50);
      saveStore();
      return ok(res, {
        upgraded: true,
        message: "已认证为教师身份，现在可以创建课程设计空间",
        user: buildUserWithRole(actor.uid, actor.displayName),
      });
    }

    // Admin-only routes below
    if (!isPlatformAdmin(actor.uid)) {
      return fail(res, 403, "ADMIN_REQUIRED", "仅管理员可执行角色与权限管理");
    }

    if (req.method === "GET" && pathname === "/client-api/collab/admin/users") {
      store.roleInvites ||= [];
      const now = Date.now();
      const roleInvites = store.roleInvites
        .filter((x) => x && !x.revoked)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 20)
        .map((x) => ({
          id: x.id,
          code: x.code,
          role: x.role || "teacher",
          label: x.label || "",
          maxUses: Number(x.maxUses || 30),
          usedCount: Number(x.usedCount || 0),
          expired: Boolean(x.expiresAt && now > x.expiresAt),
          expiresAt: x.expiresAt || 0,
          createdAt: x.createdAt || 0,
        }));
      return ok(res, { users: listAllKnownUsers(), roleInvites });
    }

    const userRoleMatch = pathname.match(/^\/client-api\/collab\/admin\/users\/([^/]+)\/role$/);
    if (req.method === "POST" && userRoleMatch) {
      const targetUid = decodeURIComponent(userRoleMatch[1]);
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const nextRole = String(body.role || "").trim().toLowerCase();
      if (!VALID_GLOBAL_ROLES.has(nextRole)) {
        return fail(res, 400, "INVALID_ROLE", "角色必须为 admin、teacher 或 student");
      }
      if (isBootstrapAdmin(targetUid) && nextRole !== "admin") {
        return fail(res, 403, "PROTECTED_ADMIN", "系统初始管理员不可降级");
      }
      if (String(targetUid) === String(actor.uid) && nextRole !== "admin") {
        return fail(res, 400, "SELF_DEMOTE_FORBIDDEN", "不能取消自己的管理员身份");
      }
      const u = normalizeUserProfile(store.users[targetUid], targetUid);
      u.globalRole = nextRole;
      u.updatedAt = Date.now();
      store.users[targetUid] = u;
      saveStore();
      return ok(res, { user: buildUserWithRole(targetUid, u.displayName) });
    }

    if (req.method === "POST" && pathname === "/client-api/collab/admin/role-invites") {
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(res, 400, "INVALID_JSON", "请求格式不正确");
      }
      const label = String(body.label || "教师身份认证码").trim().slice(0, 40) || "教师身份认证码";
      const maxUses = Math.max(1, Math.min(500, Number.parseInt(body.maxUses ?? "30", 10) || 30));
      const expiresInDays = Math.max(1, Math.min(365, Number.parseInt(body.expiresInDays ?? "30", 10) || 30));
      const now = Date.now();
      const invite = {
        id: crypto.randomUUID(),
        code: genTeacherInviteCode(),
        role: "teacher",
        label,
        maxUses,
        usedCount: 0,
        usedBy: [],
        expiresAt: now + expiresInDays * 24 * 60 * 60 * 1000,
        createdByUid: actor.uid,
        createdAt: now,
        revoked: false,
      };
      store.roleInvites ||= [];
      store.roleInvites.unshift(invite);
      if (store.roleInvites.length > 50) store.roleInvites = store.roleInvites.slice(0, 50);
      saveStore();
      return ok(res, { invite });
    }

    const revokeInvMatch = pathname.match(/^\/client-api\/collab\/admin\/role-invites\/([a-zA-Z0-9-]+)\/revoke$/);
    if (req.method === "POST" && revokeInvMatch) {
      store.roleInvites ||= [];
      const inv = store.roleInvites.find((x) => x && x.id === revokeInvMatch[1]);
      if (!inv) return fail(res, 404, "NOT_FOUND", "认证码不存在");
      inv.revoked = true;
      inv.revokedAt = Date.now();
      saveStore();
      return ok(res, { revoked: true });
    }

    return fail(res, 404, "NOT_FOUND", "角色管理接口不存在");
  }

  async function handleRequest(req, res, pathname) {
    if (!pathname.startsWith("/client-api/collab")) return false;
    // Controlled team model gateway uses its own scoped Bearer token (sk-tapi1-...)
    if (await teamModelApi.handleGatewayRequest(req, res, pathname)) {
      return true;
    }
    if (pathname.startsWith("/client-api/collab/admin/") || pathname.startsWith("/client-api/collab/roles/")) {
      await handleRoleGovernance(req, res, pathname);
      return true;
    }
    if (req.method === "GET" && pathname === "/client-api/collab/schools") {
      const u = new URL(req.url, "http://127.0.0.1");
      const format = String(u.searchParams.get("format") || "").trim().toLowerCase();
      if (format === "rows") {
        const rows = getRawSchoolCatalogRows();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(JSON.stringify({ ok: true, data: { rows, total: rows.length } }));
        return true;
      }
      const q = String(u.searchParams.get("q") || "").trim();
      const limit = Number.parseInt(u.searchParams.get("limit") || "40", 10) || 40;
      const items = searchChinaSchools(q, limit);
      ok(res, { items, total: items.length });
      return true;
    }
    if (req.method === "GET" && pathname === "/client-api/collab/me") {
      await handleMe(req, res);
      return true;
    }
    if (req.method === "POST" && pathname === "/client-api/collab/profile") {
      await handleProfile(req, res);
      return true;
    }
    if (pathname.startsWith("/client-api/collab/teams")) {
      await handleTeams(req, res, pathname);
      return true;
    }
    if (pathname.startsWith("/client-api/collab/hub")) {
      await handleHub(req, res, pathname);
      return true;
    }
    fail(res, 404, "NOT_FOUND", "协作接口不存在");
    return true;
  }

  function listTeamsForActor(actor) {
    if (!actor?.uid) return [];
    return Object.values(store.teams)
      .filter((t) => Boolean(resolveTeamMemberAccess(t, actor.uid)))
      .map((t) => summarizeTeamForUser(t, actor.uid))
      .sort(sortSpacesForDisplay);
  }

  function listStandardTeamsRaw() {
    return Object.values(store.teams).filter((t) => t && t.isStandardLibrary && !t.archived);
  }

  function getTeamRawForActor(actor, teamId) {
    const team = store.teams[teamId];
    if (!team) return { error: "空间不存在" };
    const member = resolveTeamMemberAccess(team, actor?.uid);
    if (!member) return { error: "你不是该空间成员" };
    return { team, member };
  }

  function proposeAssetUpdateDirect(actor, { teamId, assetId, content, title, description, changeNote = "", branchName = "" }) {
    const { team, member, error } = getTeamRawForActor(actor, teamId);
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };
    const asset = (team.assets || []).find((a) => !a.archived && (a.id === assetId || a.slug === assetId));
    if (!asset) return { ok: false, error: "未找到目标资产" };
    if (asset.kind === "file") return { ok: false, error: "二进制文件请通过客户端上传" };

    const nextTitle = String(title || asset.title || "").trim().slice(0, MAX_TITLE);
    const nextDesc = String(description !== undefined ? description : asset.description || "").trim().slice(0, MAX_DESC);
    const nextContent = normalizeTextContent(content !== undefined ? content : asset.content || "").slice(0, MAX_CONTENT);
    const safety = scanPublicHubSafety({ title: nextTitle, description: nextDesc, content: nextContent });
    if (!safety.ok) return { ok: false, error: safety.error };

    const now = Date.now();
    const baseMainRevId = ensureMainRevisionId(asset);
    const baseVersion = asset.version || 1;
    const baseSnap = {
      title: asset.title,
      description: asset.description || "",
      content: asset.content || "",
      tags: Array.isArray(asset.tags) ? [...asset.tags] : [],
      fileMeta: asset.fileMeta || null,
      linkMeta: asset.linkMeta || null,
    };

    asset.branches ||= [];
    const desiredName = String(branchName || `mcp-${String(actor.uid).slice(0, 6)}-${new Date(now).toISOString().slice(5, 10).replace("-", "")}`).trim().slice(0, 40);
    let br = asset.branches.find((b) => b && b.status !== "merged" && b.status !== "closed" && b.name === desiredName && String(b.authorUid) === String(actor.uid));
    if (!br) {
      br = {
        id: crypto.randomUUID(),
        name: desiredName,
        status: "draft",
        authorUid: actor.uid,
        authorName: actor.displayName,
        baseMainRevisionId: baseMainRevId,
        baseVersion,
        headRevisionId: "",
        headVersion: 0,
        draft: {
          title: nextTitle,
          description: nextDesc,
          content: nextContent,
          tags: baseSnap.tags,
          fileMeta: null,
          linkMeta: asset.linkMeta || null,
          updatedAt: now,
        },
        createdAt: now,
        updatedAt: now,
      };
      asset.branches.unshift(br);
    } else {
      br.draft = { ...(br.draft || baseSnap), title: nextTitle, description: nextDesc, content: nextContent, updatedAt: now };
      br.updatedAt = now;
    }

    const revId = `br_${crypto.randomBytes(6).toString("hex")}`;
    const revNum = (br.headVersion || 0) + 1;
    const note = String(changeNote || "通过外部 Agent MCP 提交更新").trim().slice(0, 140);
    appendBranchHistory(team.id, asset, br, {
      revisionId: revId,
      version: revNum,
      branchId: br.id,
      parentRevisionId: br.headRevisionId || br.baseMainRevisionId,
      baseMainRevisionId: br.baseMainRevisionId,
      title: nextTitle,
      description: nextDesc,
      content: nextContent,
      tags: br.draft.tags || [],
      fileMeta: null,
      linkMeta: br.draft.linkMeta || null,
      changeNote: note,
      authorUid: actor.uid,
      authorName: actor.displayName,
      createdAt: now,
    });
    br.headRevisionId = revId;
    br.headVersion = revNum;
    br.status = "pending_merge";
    br.updatedAt = now;

    team.submissions ||= [];
    const sub = {
      id: crypto.randomUUID(),
      action: "update",
      targetAssetId: asset.id,
      branchId: br.id,
      branchName: br.name,
      branchRevisionId: revId,
      baseVersion: br.baseVersion,
      baseMainRevisionId: br.baseMainRevisionId,
      kind: asset.kind,
      slug: asset.slug,
      title: nextTitle,
      description: nextDesc,
      content: nextContent,
      tags: br.draft.tags || [],
      fileMeta: null,
      linkMeta: br.draft.linkMeta || null,
      changeNote: note,
      authorUid: actor.uid,
      authorName: actor.displayName,
      submitterUid: actor.uid,
      submitterName: actor.displayName,
      status: "pending",
      comments: [],
      createdAt: now,
      updatedAt: now,
    };
    team.submissions.unshift(sub);
    recordTimeline(team, {
      action: "branch_submitted",
      summary: `${actor.displayName} 通过 MCP 提交分支「${br.name}」待审核合并（${asset.title}）`,
      actorUid: actor.uid,
      actorName: actor.displayName,
      contributorUid: actor.uid,
      contributorName: actor.displayName,
      assetId: asset.id,
      assetTitle: asset.title,
      assetKind: asset.kind,
    });
    team.updatedAt = now;
    saveStore();
    return { ok: true, branchId: br.id, branchName: br.name, submissionId: sub.id, assetId: asset.id };
  }

  function proposeNewAssetDirect(actor, { teamId, kind = "skill", title, description = "", content = "", tags = [], changeNote = "" }) {
    const { team, member, error } = getTeamRawForActor(actor, teamId);
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };
    const cleanKind = VALID_KINDS.has(kind) && kind !== "file" ? kind : "skill";
    const cleanTitle = String(title || "").trim().slice(0, MAX_TITLE);
    if (!cleanTitle) return { ok: false, error: "标题不能为空" };
    const cleanDesc = String(description || "").trim().slice(0, MAX_DESC);
    const cleanContent = normalizeTextContent(content).slice(0, MAX_CONTENT);
    const safety = scanPublicHubSafety({ title: cleanTitle, description: cleanDesc, content: cleanContent });
    if (!safety.ok) return { ok: false, error: safety.error };

    const now = Date.now();
    const note = String(changeNote || "通过外部 Agent MCP 提议新增资产").trim().slice(0, 140);
    const sub = {
      id: crypto.randomUUID(),
      action: "create",
      targetAssetId: "",
      kind: cleanKind,
      slug: sanitizeSlug(cleanTitle, cleanKind),
      title: cleanTitle,
      description: cleanDesc,
      content: cleanContent,
      tags: normalizeTags(tags),
      fileMeta: null,
      linkMeta: null,
      changeNote: note,
      authorUid: actor.uid,
      authorName: actor.displayName,
      submitterUid: actor.uid,
      submitterName: actor.displayName,
      status: "pending",
      comments: [],
      createdAt: now,
      updatedAt: now,
    };
    team.submissions ||= [];
    team.submissions.unshift(sub);
    recordTimeline(team, {
      action: "submission_created",
      summary: `${actor.displayName} 通过 MCP 提交新条目「${cleanTitle}」待审核`,
      actorUid: actor.uid,
      actorName: actor.displayName,
      contributorUid: actor.uid,
      contributorName: actor.displayName,
      assetTitle: cleanTitle,
      assetKind: cleanKind,
    });
    team.updatedAt = now;
    saveStore();
    return { ok: true, submissionId: sub.id, slug: sub.slug, kind: cleanKind };
  }

  function normalizeFolderPath(raw) {
    return String(raw || "")
      .replace(/\\/g, "/")
      .split("/")
      .map((s) => s.trim())
      .filter((s) => s && s !== "." && s !== "..")
      .join("/")
      .slice(0, 120);
  }

  function ensureFolderRecorded(team, folderPath) {
    const clean = normalizeFolderPath(folderPath);
    if (!clean) return;
    team.folders = Array.isArray(team.folders) ? team.folders : [];
    const parts = clean.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      if (!team.folders.includes(p)) team.folders.push(p);
    }
    team.folders.sort((a, b) => a.localeCompare(b, "zh-CN"));
  }

  function upsertAssetDirect(actor, body = {}) {
    const { team, member, error } = getTeamRawForActor(actor, body.teamId);
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };
    const fields = validateAssetFields(body);
    if (fields.error) return { ok: false, error: fields.error };
    const targetAssetId = String(body.targetAssetId || body.id || "").trim();
    if ((team.assets || []).filter((a) => !a.archived).length >= 150 && !targetAssetId) {
      return { ok: false, error: "活跃条目已达上限（150 份），可先删除过时条目" };
    }
    const safety = scanPublicHubSafety({ title: fields.title, description: fields.description, content: fields.content });
    if (!safety.ok) return { ok: false, error: safety.error };
    const changeNote = String(body.changeNote || "").trim().slice(0, 240);
    const asset = upsertTeamAsset(team, fields, actor.uid, actor.displayName, {
      targetAssetId,
      changeNote,
    });
    if (fields.folder) ensureFolderRecorded(team, fields.folder);
    saveStore();
    return { ok: true, asset: enrichAssetAttribution(asset, team), revision: team.revision, team };
  }

  function updateAssetMetaDirect(actor, { teamId, assetId, title, folder, isChecklist } = {}) {
    const { team, member, error } = getTeamRawForActor(actor, teamId);
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };
    const asset = (team.assets || []).find((a) => !a.archived && a.id === assetId);
    if (!asset) return { ok: false, error: "条目不存在" };
    if (typeof title === "string") {
      const cleanTitle = title.trim().slice(0, MAX_TITLE);
      if (!cleanTitle) return { ok: false, error: "标题不能为空" };
      asset.title = cleanTitle;
    }
    if (folder !== undefined) {
      const cleanFolder = normalizeFolderPath(folder);
      asset.folder = cleanFolder;
      if (cleanFolder) ensureFolderRecorded(team, cleanFolder);
    }
    if (typeof isChecklist === "boolean") {
      asset.isChecklist = isChecklist;
    }
    asset.updatedAt = Date.now();
    team.revision = (team.revision || 1) + 1;
    team.updatedAt = Date.now();
    saveStore();
    return { ok: true, asset: enrichAssetAttribution(asset, team), revision: team.revision, team };
  }

  function batchAssetsDirect(actor, { teamId, action, assetIds = [], folder = "" } = {}) {
    const { team, member, error } = getTeamRawForActor(actor, teamId);
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };
    const isAdmin = isAdminRole(member?.role) || (Boolean(team.isStandardLibrary) && isPlatformAdmin(actor?.uid));
    const ids = new Set((Array.isArray(assetIds) ? assetIds : []).map(String));
    if (!ids.size) return { ok: false, error: "请先选择条目" };
    const now = Date.now();
    let affected = 0;

    if (action === "move") {
      const cleanFolder = normalizeFolderPath(folder);
      if (cleanFolder) ensureFolderRecorded(team, cleanFolder);
      for (const a of team.assets || []) {
        if (!a || a.archived || !ids.has(a.id)) continue;
        a.folder = cleanFolder;
        a.updatedAt = now;
        affected++;
      }
    } else if (action === "delete") {
      for (const a of team.assets || []) {
        if (!a || a.archived || !ids.has(a.id)) continue;
        const canDel = isAdmin || String(a.authorUid || "") === String(actor.uid);
        if (!canDel) continue;
        a.archived = true;
        a.archivedAt = now;
        a.archivedByUid = actor.uid;
        a.archivedByName = actor.displayName;
        a.updatedAt = now;
        affected++;
      }
    } else {
      return { ok: false, error: "不支持的批量操作" };
    }

    if (affected > 0) {
      team.revision = (team.revision || 1) + 1;
      team.updatedAt = now;
      saveStore();
    }
    return { ok: true, affected, revision: team.revision, team };
  }

  function manageFolderDirect(actor, { teamId, action, folder = "", path: folderAlias = "", newFolder = "", newPath = "" } = {}) {
    const { team, member, error } = getTeamRawForActor(actor, teamId);
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };
    team.folders = Array.isArray(team.folders) ? team.folders : [];
    const src = normalizeFolderPath(folder || folderAlias);
    const dst = normalizeFolderPath(newFolder || newPath);
    const now = Date.now();

    if (action === "create") {
      if (!src) return { ok: false, error: "请输入文件夹名称" };
      ensureFolderRecorded(team, src);
      team.updatedAt = now;
      saveStore();
      return { ok: true, folder: src, folders: team.folders, team };
    }

    if (action === "rename") {
      if (!src || !dst) return { ok: false, error: "请提供原文件夹名与新文件夹名" };
      if (src === dst) return { ok: true, folder: dst, folders: team.folders, team };
      if (dst.startsWith(src + "/")) return { ok: false, error: "不能将文件夹移动到自身子目录中" };
      const rewrite = (p) => (p === src ? dst : p.startsWith(src + "/") ? dst + p.slice(src.length) : p);
      team.folders = [...new Set(team.folders.map(rewrite))];
      ensureFolderRecorded(team, dst);
      for (const a of team.assets || []) {
        if (!a || a.archived || !a.folder) continue;
        const nextF = rewrite(normalizeFolderPath(a.folder));
        if (nextF !== a.folder) {
          a.folder = nextF;
          a.updatedAt = now;
        }
      }
      team.revision = (team.revision || 1) + 1;
      team.updatedAt = now;
      saveStore();
      return { ok: true, folder: dst, folders: team.folders, team };
    }

    if (action === "delete") {
      if (!src) return { ok: false, error: "请指定要删除的文件夹" };
      const parent = src.includes("/") ? src.slice(0, src.lastIndexOf("/")) : "";
      team.folders = team.folders.filter((f) => f !== src && !f.startsWith(src + "/"));
      for (const a of team.assets || []) {
        if (!a || a.archived || !a.folder) continue;
        const cur = normalizeFolderPath(a.folder);
        if (cur === src || cur.startsWith(src + "/")) {
          a.folder = parent;
          a.updatedAt = now;
        }
      }
      team.revision = (team.revision || 1) + 1;
      team.updatedAt = now;
      saveStore();
      return { ok: true, parent, folders: team.folders, team };
    }

    return { ok: false, error: "不支持的文件夹操作" };
  }

  function deleteAssetDirect(actor, { teamId, assetId } = {}) {
    const { team, member, error } = getTeamRawForActor(actor, teamId);
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };
    const asset = (team.assets || []).find((a) => !a.archived && a.id === assetId);
    if (!asset) return { ok: false, error: "条目不存在" };
    const isAdmin = isAdminRole(member?.role) || (Boolean(team.isStandardLibrary) && isPlatformAdmin(actor?.uid));
    const canDelete = isAdmin || String(asset.authorUid || "") === String(actor.uid);
    if (!canDelete) return { ok: false, error: "仅管理员或条目上传者可删除该条目" };
    asset.archived = true;
    asset.archivedAt = Date.now();
    asset.archivedByUid = actor.uid;
    asset.archivedByName = actor.displayName;
    asset.updatedAt = Date.now();
    team.revision = (team.revision || 1) + 1;
    team.updatedAt = Date.now();
    recordTimeline(team, {
      action: "asset_archived",
      summary: `移除条目「${asset.title}」`,
      actorUid: actor.uid,
      actorName: actor.displayName,
      assetId: asset.id,
      assetTitle: asset.title,
      assetKind: asset.kind,
    });
    saveStore();
    return { ok: true, deleted: true, revision: team.revision, team };
  }

  function presignAssetDownloadDirect(actor, { teamId, assetId } = {}) {
    const r = getTeamRawForActor(actor, String(teamId || "").trim());
    if (r.error || !r.team) return { ok: false, error: r.error || "无权访问该空间" };
    const team = r.team;
    const key = String(assetId || "").trim();
    const asset = (team.assets || []).find((a) => !a.archived && (a.id === key || a.slug === key));
    if (!asset) return { ok: false, error: "未找到该条目" };
    const fm = asset.fileMeta;
    const objectKey = String(fm?.objectKey || "").trim();
    if (!objectKey) return { ok: false, error: "该条目不包含可下载的实体附件" };
    const expectedPrefix = `cocollab/teams/${team.id}/`;
    if (!objectKey.startsWith(expectedPrefix)) return { ok: false, error: "无权访问该对象键" };

    const { storage: effStorage } = resolveEffectiveStorage(team);
    if (!effStorage?.endpoint || !effStorage?.secretEnc) {
      return { ok: false, error: "尚未配置对象存储服务" };
    }
    const fileName = sanitizeFileName(fm.fileName || path.basename(objectKey));
    const baseInfo = {
      ok: true,
      teamId: team.id,
      teamName: team.name,
      assetId: asset.id,
      title: asset.title,
      version: asset.version || 1,
      fileName,
      mimeType: fm.mimeType || "application/octet-stream",
      sizeBytes: Number(fm.sizeBytes || 0),
      sha256: fm.sha256 || "",
      expiresInSec: 300,
    };

    if (effStorage.mode === "webdav") {
      const proxyUrl = `/client-api/collab/teams/${encodeURIComponent(team.id)}/files/webdav-download?key=${encodeURIComponent(objectKey)}&name=${encodeURIComponent(fileName)}`;
      return { ...baseInfo, mode: "webdav_proxy", downloadUrl: proxyUrl };
    }
    if (effStorage.publicBaseUrl) {
      const cleanKey = objectKey.split("/").map(encodeURIComponent).join("/");
      return { ...baseInfo, mode: "s3", downloadUrl: `${effStorage.publicBaseUrl}/${cleanKey}` };
    }
    const secretAccessKey = decryptSecret(effStorage.secretEnc, storageKeyBuf);
    const downloadUrl = presignS3Url({
      method: "GET",
      endpoint: effStorage.endpoint,
      bucket: effStorage.bucket,
      region: effStorage.region,
      accessKeyId: effStorage.accessKeyId,
      secretAccessKey,
      objectKey,
      expiresSec: 300,
      pathStyle: effStorage.pathStyle !== false,
      responseDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    });
    return { ...baseInfo, mode: "s3", downloadUrl };
  }

  return {
    handleRequest,
    teamModelApi,
    resolveActor,
    getUserRole,
    isPlatformAdmin,
    isTeacherOrAdmin,
    canWriteTeam,
    getTeamStudioKind,
    listTeamsForActor,
    listStandardTeamsRaw,
    getTeamRawForActor,
    presignAssetDownloadDirect,
    proposeAssetUpdateDirect,
    proposeNewAssetDirect,
    upsertAssetDirect,
    updateAssetMetaDirect,
    batchAssetsDirect,
    manageFolderDirect,
    deleteAssetDirect,
  };
}
