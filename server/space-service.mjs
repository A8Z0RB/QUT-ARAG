/**
 * QUT-ARAG Standalone Space & 3-Role RBAC Governance Service
 *
 * Cleanly decoupled from legacy harness (no model gateway, no top-up/balance,
 * no university bonus, no Git branches/3-way merge/approval queues).
 *
 * Capabilities:
 * - 3 Global Roles: admin | teacher | student (plus teacher invite code redemption)
 * - 3 Space Tiers: Public Standard Library (standard) -> Course Spaces (course, read-only for students) -> Personal/Group Spaces (personal)
 * - Storage-Compute Split (BYOS): AES-256-GCM encrypted S3 / WebDAV credentials inherited from Public Standard Library
 * - Cold per-asset version history & lossless rollback
 */

import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";
import {
  isBlockedHost,
  validateS3Config,
  validateWebDavConfig,
  buildWebDavAuthHeader,
  buildWebDavTarget,
  validateExternalLink,
  encryptSecret,
  decryptSecret,
  presignS3Url,
} from "./s3-signer.mjs";

const VALID_KINDS = new Set(["skill", "workflow", "rule", "doc", "file", "link"]);
const VALID_GLOBAL_ROLES = new Set(["admin", "teacher", "student"]);
const GLOBAL_ROLE_LABELS = { admin: "管理员", teacher: "教师", student: "学生" };
const MAX_TITLE = 80;
const MAX_DESC = 240;
const MAX_CONTENT = 40000;
const MAX_SPACE_NAME = 60;
const MAX_TEXT_VERSIONS = 30;
const MAX_FILE_VERSIONS = 5;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const AVATAR_COLORS = ["#365d93", "#1b6a4d", "#6d4c9c", "#b55d2b", "#2a7b88", "#9c3d54"];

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

function ok(res, data) {
  sendJson(res, 200, { ok: true, data });
}

function fail(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message } });
}

function normalizeTextContent(raw) {
  return String(raw || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

function sanitizeSlug(raw, fallbackPrefix = "item") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `${fallbackPrefix}-${crypto.randomBytes(3).toString("hex")}`;
}

function sanitizeFileName(raw) {
  const base = path.basename(String(raw || "file")).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
  return base.slice(0, 120) || "attachment.bin";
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

function genInviteCode(prefix = "") {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  const buf = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) out += chars[buf[i] % chars.length];
  return prefix ? `${prefix}-${out}` : out;
}

function maskKey(k) {
  const s = String(k || "");
  if (s.length <= 6) return "***";
  return `${s.slice(0, 4)}••••${s.slice(-3)}`;
}

function defaultAvatarColor(uid) {
  const s = String(uid || "0");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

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
  if (isBlockedHost(host)) {
    return { ok: false, error: "不允许使用本机或内网地址作为存储 Endpoint" };
  }
  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (!records?.length) return { ok: false, error: "存储服务域名无法解析" };
    for (const r of records) {
      if (isBlockedHost(r.address)) {
        return { ok: false, error: "安全限制：存储服务域名解析指向了内网或保留 IP，已拒绝连接" };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "存储服务域名解析失败，请检查地址是否正确" };
  }
}

export function createSpaceService({
  dataDir,
  resolveActor,
  listAuthAccounts = null,
  readJsonBody,
  bootstrapAdminUids = process.env.STANDARD_LIBRARY_ADMIN_UIDS || "1,2",
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const historyRoot = path.join(dataDir, "history");
  const legacyHistoryRoot = path.join(dataDir, "collab-history");
  fs.mkdirSync(historyRoot, { recursive: true });

  // Reuse existing storage key seamlessly when migrating from legacy dataDir
  const storageKeyPath = path.join(dataDir, "storage.key");
  const legacyStorageKeyPath = path.join(dataDir, "collab-storage.key");
  if (!fs.existsSync(storageKeyPath)) {
    if (fs.existsSync(legacyStorageKeyPath)) {
      fs.copyFileSync(legacyStorageKeyPath, storageKeyPath);
    } else {
      fs.writeFileSync(storageKeyPath, crypto.randomBytes(32), { flag: "wx", mode: 0o600 });
    }
  }
  const storageKeyBuf = fs.readFileSync(storageKeyPath);

  const storePath = path.join(dataDir, "spaces-store.json");
  const legacyStorePath = path.join(dataDir, "collab-store.json");

  function loadStore() {
    const srcPath = fs.existsSync(storePath) ? storePath : fs.existsSync(legacyStorePath) ? legacyStorePath : "";
    if (srcPath) {
      try {
        const parsed = JSON.parse(fs.readFileSync(srcPath, "utf8"));
        return {
          users: parsed.users || {},
          teams: parsed.teams || {},
          roleInvites: Array.isArray(parsed.roleInvites) ? parsed.roleInvites : [],
        };
      } catch (err) {
        console.warn("[qut-arag] Failed to load spaces store:", err.message);
      }
    }
    return { users: {}, teams: {}, roleInvites: [] };
  }

  const store = loadStore();

  function saveStore() {
    const tmp = `${storePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(tmp, storePath);
  }

  const PLATFORM_ADMIN_UIDS = new Set(
    String(bootstrapAdminUids || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );

  function normalizeUserProfile(raw, uid, fallbackName = "") {
    const u = raw || {};
    const id = String(uid || u.uid || "");
    const globalRole = VALID_GLOBAL_ROLES.has(u.globalRole) ? u.globalRole : "student";
    return {
      uid: id,
      displayName: String(u.displayName || fallbackName || `用户#${id}`).trim().slice(0, 40) || `用户#${id}`,
      avatarColor: AVATAR_COLORS.includes(u.avatarColor) ? u.avatarColor : defaultAvatarColor(id),
      globalRole,
      school: String(u.school || "").trim().slice(0, 40),
      createdAt: u.createdAt || u.updatedAt || Date.now(),
      updatedAt: u.updatedAt || Date.now(),
    };
  }

  function resolveLiveName(uid, fallback = "") {
    const u = store.users[String(uid || "")];
    return u?.displayName || fallback || `用户#${uid}`;
  }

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
    return (team?.members || []).find((m) => String(m.uid) === String(uid)) || null;
  }

  function isAdminRole(role) {
    return role === "owner" || role === "admin";
  }

  function registerUserProfile(user, { isFirstUser = false } = {}) {
    if (!user?.uid) return;
    const id = String(user.uid);
    const existing = store.users[id];
    const now = Date.now();
    const role = isFirstUser || isBootstrapAdmin(id)
      ? "admin"
      : VALID_GLOBAL_ROLES.has(existing?.globalRole)
      ? existing.globalRole
      : "student";
    if (isFirstUser) PLATFORM_ADMIN_UIDS.add(id);
    store.users[id] = normalizeUserProfile(
      { ...(existing || {}), uid: id, displayName: user.displayName || existing?.displayName || user.username, globalRole: role, updatedAt: now },
      id,
      user.displayName || user.username
    );
    // Ensure a fresh empty deployment automatically creates a Public Standard Library owned by the first admin
    if (isFirstUser && Object.keys(store.teams).length === 0) {
      const stdId = crypto.randomUUID();
      store.teams[stdId] = {
        id: stdId,
        name: "公共标准库",
        description: "全校统一的建筑规范、制图标准、样板文件与公共 Skills 底座",
        isStandardLibrary: true,
        studioKind: "standard",
        parentStandardId: "",
        archived: false,
        archivedAt: 0,
        inviteCode: genInviteCode(),
        createdByUid: id,
        revision: 1,
        storage: null,
        folders: [],
        members: [{ uid: id, displayName: store.users[id].displayName, role: "owner", joinedAt: now }],
        assets: [],
        createdAt: now,
        updatedAt: now,
      };
    }
    saveStore();
  }

  function syncUserDisplayName(uid, displayName) {
    const id = String(uid || "");
    const clean = String(displayName || "").trim().slice(0, 40);
    if (!id || !clean) return;
    const u = normalizeUserProfile(store.users[id], id, clean);
    u.displayName = clean;
    u.updatedAt = Date.now();
    store.users[id] = u;
    for (const t of Object.values(store.teams || {})) {
      const m = getMember(t, id);
      if (m) m.displayName = clean;
    }
    saveStore();
  }

  function buildUserWithRole(uid, fallbackName = "") {
    const id = String(uid || "");
    const user = normalizeUserProfile(store.users[id], id, fallbackName);
    const globalRole = getUserRole(id);
    return {
      ...user,
      globalRole,
      globalRoleLabel: GLOBAL_ROLE_LABELS[globalRole] || "学生",
      isPlatformAdmin: globalRole === "admin",
      isBootstrapAdmin: isBootstrapAdmin(id),
      isTeacher: globalRole === "teacher",
    };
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
    return direct || null;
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
        basePath: st.basePath || "QUT-ARAG",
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
      accessKeyId: inherited ? "" : st.accessKeyId,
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
    const activeAssets = (team.assets || []).filter((a) => !a.archived);
    const primaryStd = !isStandardLibrary ? ((team.parentStandardId && store.teams[team.parentStandardId]) || getPrimaryStandardLibrary()) : null;
    return {
      id: team.id,
      name: team.name,
      description: team.description || "",
      isStandardLibrary,
      studioKind,
      parentStandardId: !isStandardLibrary ? (team.parentStandardId || primaryStd?.id || "") : "",
      parentStandardName: !isStandardLibrary ? (primaryStd?.name || "") : "",
      spaceType: isStandardLibrary ? "standard" : "studio",
      canWrite,
      canViewInsights,
      canCheckConflicts,
      archived: Boolean(team.archived),
      archivedAt: team.archivedAt || 0,
      role,
      isAdmin,
      revision: team.revision || 1,
      memberCount: (team.members || []).length,
      assetCount: activeAssets.length,
      storage: summarizeStorage(team),
      createdAt: team.createdAt || 0,
      updatedAt: team.updatedAt || 0,
    };
  }

  function sortSpacesForDisplay(a, b) {
    const kindRank = (x) => (x.isStandardLibrary ? 0 : x.studioKind === "course" ? 1 : 2);
    return (
      kindRank(a) - kindRank(b) ||
      Number(Boolean(a.archived)) - Number(Boolean(b.archived)) ||
      (b.updatedAt || 0) - (a.updatedAt || 0)
    );
  }

  // ---- Cold Per-Asset History ----
  function getHistoryFile(teamId, assetId) {
    const dir = path.join(historyRoot, teamId);
    const file = path.join(dir, `${assetId}.json`);
    if (!fs.existsSync(file)) {
      const legacyFile = path.join(legacyHistoryRoot, teamId, `${assetId}.json`);
      if (fs.existsSync(legacyFile)) return legacyFile;
    }
    return file;
  }

  function readAssetHistory(teamId, assetId) {
    try {
      const fp = getHistoryFile(teamId, assetId);
      if (fs.existsSync(fp)) {
        const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {}
    return [];
  }

  function appendAssetHistory(teamId, asset, changeNote = "", action = "update") {
    const dir = path.join(historyRoot, teamId);
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, `${asset.id}.json`);
    const list = readAssetHistory(teamId, asset.id);
    list.unshift({
      version: asset.version || 1,
      action,
      changeNote: String(changeNote || "").slice(0, 140),
      title: asset.title,
      description: asset.description || "",
      folder: asset.folder || "",
      content: asset.content || "",
      fileMeta: asset.fileMeta || null,
      linkMeta: asset.linkMeta || null,
      authorUid: asset.updatedByUid || asset.authorUid || "",
      authorName: asset.updatedByName || asset.authorName || "",
      createdAt: asset.updatedAt || Date.now(),
    });
    const cap = asset.kind === "file" ? MAX_FILE_VERSIONS : MAX_TEXT_VERSIONS;
    const trimmed = list.slice(0, cap);
    const tmp = `${fp}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed), "utf8");
    fs.renameSync(tmp, fp);
  }

  // ---- Asset Validation & Mutation Helpers ----
  function validateAssetFields(body) {
    const rawKind = String(body.kind || "doc").trim();
    const kind = rawKind === "workflow" ? "skill" : rawKind;
    if (!VALID_KINDS.has(kind)) return { error: "条目类型无效" };
    const title = String(body.title || "").trim().slice(0, MAX_TITLE);
    const description = String(body.description || "").trim().slice(0, MAX_DESC);
    const content = normalizeTextContent(body.content || "");
    if (!title) return { error: "请填写标题" };

    const parseFileMeta = (fm) => {
      if (!fm || !fm.objectKey) return null;
      const fileName = sanitizeFileName(fm.fileName || title);
      const sizeBytes = Number(fm.sizeBytes || 0);
      const sha256 = String(fm.sha256 || "").trim().toLowerCase();
      const objectKey = String(fm.objectKey || "").trim();
      const mimeType = String(fm.mimeType || "application/octet-stream").trim().slice(0, 120);
      if (!objectKey || !/^[a-f0-9]{64}$/.test(sha256)) return { error: "附件缺少有效的对象存储键或内容校验值" };
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_FILE_BYTES) {
        return { error: `单份附件大小需在 1B 至 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MiB 之间` };
      }
      return { fileName, sizeBytes, mimeType, sha256, objectKey };
    };

    let fileMeta = null;
    let linkMeta = null;
    if (kind === "file") {
      const parsedFm = parseFileMeta(body.fileMeta);
      if (!parsedFm) return { error: "附件缺少有效的对象存储键或内容校验值" };
      if (parsedFm.error) return { error: parsedFm.error };
      fileMeta = parsedFm;
      if (content.length > MAX_CONTENT) return { error: `正文摘要不能超过 ${MAX_CONTENT} 字符` };
    } else if (kind === "link") {
      const checked = validateExternalLink(body.linkMeta || { url: body.url, extractCode: body.extractCode, provider: body.provider });
      if (checked.error) return { error: checked.error };
      if (content.length > MAX_CONTENT) return { error: `备注说明不能超过 ${MAX_CONTENT} 字符` };
      linkMeta = checked;
    } else {
      if (!content) return { error: "请填写正文内容" };
      if (content.length > MAX_CONTENT) return { error: `单份文本资料正文不能超过 ${MAX_CONTENT} 字符` };
      if (body.fileMeta?.objectKey) {
        const parsedFm = parseFileMeta(body.fileMeta);
        if (parsedFm?.error) return { error: parsedFm.error };
        fileMeta = parsedFm;
      }
    }

    const folder = normalizeFolderPath(body.folder || "");
    const slug = sanitizeSlug(body.slug || title, kind);
    const isChecklist = body.isChecklist !== undefined ? Boolean(body.isChecklist) : undefined;
    return { kind, slug, title, description, content, folder, isChecklist, fileMeta, linkMeta };
  }

  function ensureFolderRecorded(team, folderPath) {
    const clean = normalizeFolderPath(folderPath);
    if (!clean) return;
    team.folders ||= [];
    if (!team.folders.includes(clean)) team.folders.push(clean);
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

  function getExistingFolderSet(team) {
    const set = new Set();
    const add = (fp) => {
      const clean = normalizeFolderPath(fp);
      if (!clean) return;
      const segs = clean.split("/");
      for (let i = 1; i <= segs.length; i++) set.add(segs.slice(0, i).join("/"));
    };
    for (const f of team?.folders || []) add(f);
    for (const a of team?.assets || []) {
      if (a && !a.archived && a.folder) add(a.folder);
    }
    return set;
  }

  function upsertAssetDirect(actor, args = {}) {
    const teamId = String(args.teamId || "").trim();
    const { team, member, error } = getTeamRawForActor(actor, teamId);
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };

    const fields = validateAssetFields(args);
    if (fields.error) return { ok: false, error: fields.error };

    const viaMcp = Boolean(args.viaMcp);
    const now = Date.now();
    const targetId = String(args.targetAssetId || "").trim();
    team.assets ||= [];
    let asset = targetId ? team.assets.find((a) => !a.archived && (a.id === targetId || a.slug === targetId)) : null;
    if (targetId && !asset) {
      return { ok: false, code: "ASSET_NOT_FOUND", error: `未找到目标条目（${targetId}），请先调用 list_team_assets 确认资产 ID` };
    }
    if (!asset && !targetId && fields.title === "设计决策备忘.md") {
      asset = team.assets.find((a) => !a.archived && (a.slug === "design-decisions" || String(a.title || "").includes("设计决策备忘")));
    }

    if (asset) {
      // MCP Hard Guardrails when iterating an existing asset
      if (viaMcp) {
        const curFolder = normalizeFolderPath(asset.folder || "");
        if (args.folder !== undefined && normalizeFolderPath(args.folder) !== curFolder) {
          return {
            ok: false,
            code: "FOLDER_LOCKED",
            error: `禁止 AI 通过 MCP 更改已有条目的所在目录（原目录：${curFolder || "根目录"}）；请保持目录不变，如需调整目录请由用户在桌面端手动移动`,
          };
        }
        const oldLen = String(asset.content || "").trim().length;
        const newLen = String(fields.content || "").trim().length;
        if (oldLen >= 300 && newLen < Math.floor(oldLen * 0.5) && args.allowShrink !== true) {
          return {
            ok: false,
            code: "CONTENT_TRUNCATION_BLOCKED",
            error: `防截断拦截：新版正文（${newLen} 字）不足原版（${oldLen} 字）的 50%，疑似省略或截断！请改用 patch_team_asset 做局部精准修改；若确需大幅精简，请显式传入 allowShrink: true`,
          };
        }
      }
      asset.kind = fields.kind;
      asset.title = fields.title;
      if (args.description !== undefined) asset.description = fields.description;
      asset.content = fields.content;
      if (!viaMcp && args.folder !== undefined) asset.folder = fields.folder;
      if (fields.isChecklist !== undefined) asset.isChecklist = fields.isChecklist;
      if (fields.fileMeta) asset.fileMeta = fields.fileMeta;
      if (fields.linkMeta) asset.linkMeta = fields.linkMeta;
      asset.version = (asset.version || 1) + 1;
      asset.updatedByUid = actor.uid;
      asset.updatedByName = actor.displayName;
      asset.updatedAt = now;
      if (asset.folder) ensureFolderRecorded(team, asset.folder);
      appendAssetHistory(team.id, asset, args.changeNote || (viaMcp ? "AI 通过 MCP 更新版本" : "迭代更新"), "update");
    } else {
      // MCP Hard Guardrails when creating a new asset
      if (viaMcp) {
        if (fields.folder) {
          const existingFolders = getExistingFolderSet(team);
          if (!existingFolders.has(fields.folder)) {
            const available = [...existingFolders].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
            return {
              ok: false,
              code: "UNKNOWN_FOLDER",
              error: `禁止 AI 擅自创建未定义的目录「${fields.folder}」。请将文档归入已有目录${available.length ? `（可选：${available.join("、")}）` : "（当前仅根目录）"}，或由用户在桌面端先建立目录`,
            };
          }
        }
        const dup = team.assets.find(
          (a) =>
            a &&
            !a.archived &&
            normalizeFolderPath(a.folder || "") === fields.folder &&
            String(a.title || "").trim().toLowerCase() === fields.title.toLowerCase()
        );
        if (dup) {
          return {
            ok: false,
            code: "DUPLICATE_TITLE",
            error: `当前目录已存在同名条目「${dup.title}」（assetId=${dup.id}），请使用 patch_team_asset 做局部修改，或传 targetAssetId="${dup.id}" 迭代升级`,
          };
        }
      }
      asset = {
        id: crypto.randomUUID(),
        kind: fields.kind,
        slug: fields.slug,
        title: fields.title,
        description: fields.description,
        folder: fields.folder,
        isChecklist: Boolean(fields.isChecklist),
        content: fields.content,
        fileMeta: fields.fileMeta || null,
        linkMeta: fields.linkMeta || null,
        archived: false,
        version: 1,
        authorUid: actor.uid,
        authorName: actor.displayName,
        updatedByUid: actor.uid,
        updatedByName: actor.displayName,
        createdAt: now,
        updatedAt: now,
      };
      team.assets.unshift(asset);
      if (asset.folder) ensureFolderRecorded(team, asset.folder);
      appendAssetHistory(team.id, asset, args.changeNote || (viaMcp ? "AI 通过 MCP 新建" : "首次上传"), "create");
    }

    team.revision = (team.revision || 1) + 1;
    team.updatedAt = now;
    saveStore();
    return { ok: true, asset, revision: team.revision, team };
  }

  function patchAssetDirect(actor, { teamId, assetId, oldText, newText, changeNote = "" } = {}) {
    const { team, member, error } = getTeamRawForActor(actor, String(teamId || "").trim());
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };

    const key = String(assetId || "").trim();
    const asset = (team.assets || []).find((a) => !a.archived && (a.id === key || a.slug === key));
    if (!asset) return { ok: false, code: "ASSET_NOT_FOUND", error: "未找到目标条目，请先调用 list_team_assets 确认 assetId" };
    if (asset.kind === "file" && !String(asset.content || "").trim()) {
      return { ok: false, code: "BINARY_ONLY", error: "该条目为纯二进制附件，请使用 presign_asset_upload + save_team_asset 替换文件" };
    }

    const findStr = String(oldText || "").replace(/\r\n/g, "\n");
    const replStr = String(newText ?? "").replace(/\r\n/g, "\n");
    if (!findStr.trim()) {
      return { ok: false, code: "MISSING_OLD_TEXT", error: "请提供要替换的原文片段 oldText（非空）" };
    }

    const current = String(asset.content || "").replace(/\r\n/g, "\n");
    const firstIdx = current.indexOf(findStr);
    if (firstIdx < 0) {
      return {
        ok: false,
        code: "OLD_TEXT_NOT_FOUND",
        error: "未在当前文档正文中找到完全匹配的 oldText，请先调用 get_team_asset 读取最新正文后重试",
      };
    }
    const secondIdx = current.indexOf(findStr, firstIdx + findStr.length);
    if (secondIdx >= 0) {
      return {
        ok: false,
        code: "OLD_TEXT_AMBIGUOUS",
        error: "oldText 在文档中出现多处匹配，请补充前后上下文行以确保唯一精准替换",
      };
    }

    const nextContent = `${current.slice(0, firstIdx)}${replStr}${current.slice(firstIdx + findStr.length)}`.trim();
    if (!nextContent) return { ok: false, code: "EMPTY_RESULT", error: "替换后正文不能为空" };
    if (nextContent.length > MAX_CONTENT) return { ok: false, code: "TOO_LONG", error: `替换后正文超过 ${MAX_CONTENT} 字符上限` };

    const now = Date.now();
    asset.content = nextContent;
    asset.version = (asset.version || 1) + 1;
    asset.updatedByUid = actor.uid;
    asset.updatedByName = actor.displayName;
    asset.updatedAt = now;
    appendAssetHistory(team.id, asset, String(changeNote || "AI 局部精准修订").trim().slice(0, 140), "patch");
    team.revision = (team.revision || 1) + 1;
    team.updatedAt = now;
    saveStore();
    return { ok: true, asset, revision: team.revision, team };
  }

  function presignAssetUploadDirect(actor, { teamId, fileName, sizeBytes, sha256 = "" } = {}) {
    const { team, member, error } = getTeamRawForActor(actor, String(teamId || "").trim());
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };

    const { storage: eff } = resolveEffectiveStorage(team);
    if (!eff?.endpoint || !eff?.secretEnc) {
      return { ok: false, error: "尚未配置对象存储服务，请联系管理员配置总存储" };
    }
    const cleanName = sanitizeFileName(fileName || "file.bin");
    const size = Number(sizeBytes || 0);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_FILE_BYTES) {
      return { ok: false, error: `文件大小需在 1B 至 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MiB 之间` };
    }
    if (eff.mode === "webdav") {
      return { ok: false, error: "当前存储为 WebDAV 模式，暂不支持 MCP 直传，请在桌面端拖入或右键替换文件" };
    }
    const objectKey = `qut-arag/spaces/${team.id}/${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${cleanName}`;
    const secret = decryptSecret(eff.secretEnc, storageKeyBuf);
    const uploadUrl = presignS3Url({
      method: "PUT",
      endpoint: eff.endpoint,
      bucket: eff.bucket,
      region: eff.region,
      accessKeyId: eff.accessKeyId,
      secretAccessKey: secret,
      objectKey,
      expiresSec: 300,
      pathStyle: eff.pathStyle !== false,
    });
    return {
      ok: true,
      mode: "s3",
      teamId: team.id,
      fileName: cleanName,
      sizeBytes: size,
      sha256: String(sha256 || "").trim().toLowerCase(),
      objectKey,
      uploadUrl,
      expiresInSec: 300,
    };
  }

  function updateAssetMetaDirect(actor, { teamId, assetId, folder, title, isChecklist } = {}) {
    const { team, member, error } = getTeamRawForActor(actor, String(teamId || "").trim());
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };
    const asset = (team.assets || []).find((a) => !a.archived && (a.id === assetId || a.slug === assetId));
    if (!asset) return { ok: false, error: "条目不存在" };
    if (folder !== undefined) {
      asset.folder = normalizeFolderPath(folder);
      if (asset.folder) ensureFolderRecorded(team, asset.folder);
    }
    if (typeof title === "string" && title.trim()) {
      asset.title = title.trim().slice(0, MAX_TITLE);
    }
    if (isChecklist !== undefined) {
      asset.isChecklist = Boolean(isChecklist);
    }
    asset.updatedByUid = actor.uid;
    asset.updatedByName = actor.displayName;
    asset.updatedAt = Date.now();
    team.revision = (team.revision || 1) + 1;
    team.updatedAt = asset.updatedAt;
    saveStore();
    return { ok: true, asset, revision: team.revision, team };
  }

  function batchAssetsDirect(actor, { teamId, action, assetIds = [], folder = "" } = {}) {
    const { team, member, error } = getTeamRawForActor(actor, String(teamId || "").trim());
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };
    const idSet = new Set((Array.isArray(assetIds) ? assetIds : []).map(String));
    if (!idSet.size) return { ok: false, error: "请先选择至少一个条目" };
    const isAdmin = team.isStandardLibrary ? isPlatformAdmin(actor.uid) : isAdminRole(member.role) || isPlatformAdmin(actor.uid);
    const cleanFolder = normalizeFolderPath(folder);
    let affected = 0;
    const now = Date.now();
    for (const a of team.assets || []) {
      if (!a || a.archived || !idSet.has(String(a.id))) continue;
      if (action === "move") {
        a.folder = cleanFolder;
        a.updatedAt = now;
        affected++;
      } else if (action === "delete") {
        if (!isAdmin && String(a.authorUid || "") !== String(actor.uid)) continue;
        a.archived = true;
        a.archivedAt = now;
        a.archivedByUid = actor.uid;
        a.updatedAt = now;
        affected++;
      }
    }
    if (action === "move" && cleanFolder) ensureFolderRecorded(team, cleanFolder);
    if (affected > 0) {
      team.revision = (team.revision || 1) + 1;
      team.updatedAt = now;
      saveStore();
    }
    return { ok: true, affected, revision: team.revision, team };
  }

  function manageFolderDirect(actor, { teamId, action, path: rawPath, newPath: rawNewPath } = {}) {
    const { team, member, error } = getTeamRawForActor(actor, String(teamId || "").trim());
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };

    const folderPath = normalizeFolderPath(rawPath);
    if (!folderPath) return { ok: false, error: "目录名称不能为空" };
    team.folders ||= [];
    const now = Date.now();

    if (action === "create") {
      ensureFolderRecorded(team, folderPath);
      team.updatedAt = now;
      saveStore();
      return { ok: true, folders: team.folders, team };
    }
    if (action === "rename") {
      const nextPath = normalizeFolderPath(rawNewPath);
      if (!nextPath) return { ok: false, error: "新目录名称不能为空" };
      const prefix = `${folderPath}/`;
      const remap = (p) => (p === folderPath ? nextPath : p.startsWith(prefix) ? `${nextPath}/${p.slice(prefix.length)}` : p);
      team.folders = [...new Set(team.folders.map(remap).filter(Boolean))];
      ensureFolderRecorded(team, nextPath);
      for (const a of team.assets || []) {
        if (!a || a.archived || !a.folder) continue;
        const nextF = remap(normalizeFolderPath(a.folder));
        if (nextF !== a.folder) { a.folder = nextF; a.updatedAt = now; }
      }
      team.revision = (team.revision || 1) + 1;
      team.updatedAt = now;
      saveStore();
      return { ok: true, folders: team.folders, team };
    }
    if (action === "delete") {
      const parent = folderPath.includes("/") ? folderPath.slice(0, folderPath.lastIndexOf("/")) : "";
      const prefix = `${folderPath}/`;
      team.folders = team.folders.filter((f) => f !== folderPath && !f.startsWith(prefix));
      for (const a of team.assets || []) {
        if (!a || a.archived) continue;
        const af = normalizeFolderPath(a.folder);
        if (af === folderPath || af.startsWith(prefix)) {
          a.folder = parent;
          a.updatedAt = now;
        }
      }
      team.revision = (team.revision || 1) + 1;
      team.updatedAt = now;
      saveStore();
      return { ok: true, folders: team.folders, team };
    }
    return { ok: false, error: "不支持的目录操作" };
  }

  function deleteAssetDirect(actor, { teamId, assetId } = {}) {
    const { team, member, error } = getTeamRawForActor(actor, String(teamId || "").trim());
    if (error) return { ok: false, error };
    const wr = canWriteTeam(team, member, actor?.uid);
    if (!wr.ok) return { ok: false, error: wr.error };
    const asset = (team.assets || []).find((a) => !a.archived && (a.id === assetId || a.slug === assetId));
    if (!asset) return { ok: false, error: "条目不存在" };
    const isAdmin = team.isStandardLibrary ? isPlatformAdmin(actor.uid) : isAdminRole(member.role) || isPlatformAdmin(actor.uid);
    if (!isAdmin && String(asset.authorUid || "") !== String(actor.uid)) {
      return { ok: false, error: "仅空间管理员或上传者本人可删除该条目" };
    }
    asset.archived = true;
    asset.archivedAt = Date.now();
    asset.archivedByUid = actor.uid;
    asset.updatedAt = asset.archivedAt;
    team.revision = (team.revision || 1) + 1;
    team.updatedAt = asset.archivedAt;
    saveStore();
    return { ok: true, deleted: true, revision: team.revision, team };
  }

  function presignAssetDownloadDirect(actor, { teamId, assetId } = {}) {
    const { team, error } = getTeamRawForActor(actor, String(teamId || "").trim());
    if (error || !team) return { ok: false, error: error || "无权访问该空间" };
    const key = String(assetId || "").trim();
    const asset = (team.assets || []).find((a) => !a.archived && (a.id === key || a.slug === key));
    if (!asset) return { ok: false, error: "未找到该条目" };
    const fm = asset.fileMeta;
    const objectKey = String(fm?.objectKey || "").trim();
    if (!objectKey) return { ok: false, error: "该条目不包含可下载的实体附件" };
    const allowedPrefix1 = `qut-arag/spaces/${team.id}/`;
    const allowedPrefix2 = `cocollab/teams/${team.id}/`;
    if (!objectKey.startsWith(allowedPrefix1) && !objectKey.startsWith(allowedPrefix2)) {
      return { ok: false, error: "无权访问该对象键" };
    }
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
      return {
        ...baseInfo,
        mode: "webdav_proxy",
        downloadUrl: `/api/spaces/${encodeURIComponent(team.id)}/files/webdav-download?key=${encodeURIComponent(objectKey)}&name=${encodeURIComponent(fileName)}`,
      };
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

  function listAllKnownUsers() {
    const uidSet = new Set(Object.keys(store.users || {}));
    for (const uid of PLATFORM_ADMIN_UIDS) uidSet.add(String(uid));
    if (typeof listAuthAccounts === "function") {
      for (const acc of listAuthAccounts()) {
        if (acc?.uid) uidSet.add(String(acc.uid));
      }
    }
    const teamCounts = new Map();
    for (const t of Object.values(store.teams || {})) {
      if (!t || t.isStandardLibrary) continue;
      for (const m of t.members || []) {
        const id = String(m.uid);
        uidSet.add(id);
        teamCounts.set(id, (teamCounts.get(id) || 0) + 1);
      }
    }
    const authMap = new Map((typeof listAuthAccounts === "function" ? listAuthAccounts() : []).map((a) => [String(a.uid), a]));
    const rank = { admin: 0, teacher: 1, student: 2 };
    return [...uidSet]
      .filter(Boolean)
      .map((uid) => {
        const authAcc = authMap.get(uid);
        const info = buildUserWithRole(uid, authAcc?.displayName || authAcc?.username || "");
        return {
          uid: info.uid,
          username: authAcc?.username || "",
          displayName: info.displayName,
          globalRole: info.globalRole,
          globalRoleLabel: info.globalRoleLabel,
          isBootstrapAdmin: info.isBootstrapAdmin,
          school: info.school || "",
          teamCount: teamCounts.get(uid) || 0,
          updatedAt: info.updatedAt || authAcc?.updatedAt || info.createdAt || 0,
        };
      })
      .sort((a, b) => (rank[a.globalRole] ?? 9) - (rank[b.globalRole] ?? 9) || (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function enrichTeamMembers(team) {
    const roleRank = { owner: 0, admin: 1, member: 2 };
    return (team.members || [])
      .map((m) => {
        const uid = String(m.uid);
        const info = buildUserWithRole(uid, m.displayName);
        return {
          uid,
          role: m.role || "member",
          globalRole: info.globalRole,
          globalRoleLabel: info.globalRoleLabel,
          joinedAt: m.joinedAt || 0,
          displayName: info.displayName,
          avatarColor: info.avatarColor,
        };
      })
      .sort((a, b) => (roleRank[a.role] ?? 9) - (roleRank[b.role] ?? 9) || (a.joinedAt || 0) - (b.joinedAt || 0));
  }

  // ---- HTTP Request Handler ----
  async function handleRequest(req, res, pathname) {
    const method = req.method || "GET";
    // Normalize legacy /api/collab/* paths cleanly onto /api/*
    const cleanPath = pathname.replace(/^\/api\/collab(?=\/|$)/, "/api");

    const requireActor = () => {
      const actor = resolveActor?.(req);
      if (!actor?.uid) {
        fail(res, 401, "UNAUTHORIZED", "请先登录账号");
        return null;
      }
      if (!store.users[actor.uid]) {
        store.users[actor.uid] = normalizeUserProfile({ displayName: actor.displayName }, actor.uid, actor.displayName);
        saveStore();
      }
      return { ...actor, displayName: resolveLiveName(actor.uid, actor.displayName) };
    };

    if (method === "GET" && cleanPath === "/api/me") {
      const actor = requireActor();
      if (!actor) return true;
      return ok(res, {
        user: buildUserWithRole(actor.uid, actor.displayName),
        teams: listTeamsForActor(actor),
      });
    }

    // ---- Role Governance Routes ----
    if (method === "POST" && cleanPath === "/api/roles/redeem-code") {
      const actor = requireActor();
      if (!actor) return true;
      const body = await readJsonBody(req).catch(() => null);
      if (!body) return fail(res, 400, "INVALID_JSON", "请求格式不正确"), true;
      const code = String(body.code || "").trim().toUpperCase();
      if (!code) return fail(res, 400, "MISSING_CODE", "请输入教师认证码"), true;
      const curRole = getUserRole(actor.uid);
      if (curRole === "admin" || curRole === "teacher") {
        return ok(res, {
          upgraded: false,
          message: curRole === "admin" ? "你当前已是管理员身份" : "你当前已是教师身份",
          user: buildUserWithRole(actor.uid, actor.displayName),
        }), true;
      }
      store.roleInvites ||= [];
      const inv = store.roleInvites.find((x) => x && !x.revoked && String(x.code || "").toUpperCase() === code);
      if (!inv) return fail(res, 404, "INVALID_CODE", "认证码无效或已失效"), true;
      const now = Date.now();
      if (inv.expiresAt && now > inv.expiresAt) return fail(res, 410, "CODE_EXPIRED", "该认证码已过期，请联系管理员重新生成"), true;
      if (inv.maxUses > 0 && (inv.usedCount || 0) >= inv.maxUses) return fail(res, 410, "CODE_EXHAUSTED", "该认证码使用次数已满"), true;
      const u = normalizeUserProfile(store.users[actor.uid], actor.uid, actor.displayName);
      u.globalRole = inv.role === "admin" ? "admin" : "teacher";
      u.updatedAt = now;
      store.users[actor.uid] = u;
      inv.usedCount = (inv.usedCount || 0) + 1;
      inv.usedBy ||= [];
      inv.usedBy.unshift({ uid: actor.uid, displayName: u.displayName, at: now });
      saveStore();
      return ok(res, { upgraded: true, message: "已认证为教师身份，现在可以创建课程设计空间", user: buildUserWithRole(actor.uid, u.displayName) }), true;
    }

    if (cleanPath.startsWith("/api/admin/")) {
      const actor = requireActor();
      if (!actor) return true;
      if (!isPlatformAdmin(actor.uid)) return fail(res, 403, "ADMIN_REQUIRED", "仅管理员可执行角色与权限管理"), true;

      if (method === "GET" && cleanPath === "/api/admin/users") {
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
        return ok(res, { users: listAllKnownUsers(), roleInvites }), true;
      }

      const roleMatch = cleanPath.match(/^\/api\/admin\/users\/([^/]+)\/role$/);
      if (method === "POST" && roleMatch) {
        const targetUid = decodeURIComponent(roleMatch[1]);
        const body = await readJsonBody(req).catch(() => null);
        if (!body) return fail(res, 400, "INVALID_JSON", "请求格式不正确"), true;
        const nextRole = String(body.role || "").trim().toLowerCase();
        if (!VALID_GLOBAL_ROLES.has(nextRole)) return fail(res, 400, "INVALID_ROLE", "角色必须为 admin、teacher 或 student"), true;
        if (isBootstrapAdmin(targetUid) && nextRole !== "admin") return fail(res, 403, "PROTECTED_ADMIN", "系统初始管理员不可降级"), true;
        if (String(targetUid) === String(actor.uid) && nextRole !== "admin") return fail(res, 400, "SELF_DEMOTE_FORBIDDEN", "不能取消自己的管理员身份"), true;
        const u = normalizeUserProfile(store.users[targetUid], targetUid);
        u.globalRole = nextRole;
        u.updatedAt = Date.now();
        store.users[targetUid] = u;
        saveStore();
        return ok(res, { user: buildUserWithRole(targetUid, u.displayName) }), true;
      }

      if (method === "POST" && cleanPath === "/api/admin/role-invites") {
        const body = await readJsonBody(req).catch(() => ({}));
        const label = String(body.label || "教师身份认证码").trim().slice(0, 40) || "教师身份认证码";
        const maxUses = Math.max(1, Math.min(500, Number.parseInt(body.maxUses ?? "30", 10) || 30));
        const expiresInDays = Math.max(1, Math.min(365, Number.parseInt(body.expiresInDays ?? "30", 10) || 30));
        const now = Date.now();
        const invite = {
          id: crypto.randomUUID(),
          code: genInviteCode("TCH"),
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
        return ok(res, { invite }), true;
      }

      const revokeMatch = cleanPath.match(/^\/api\/admin\/role-invites\/([a-zA-Z0-9-]+)\/revoke$/);
      if (method === "POST" && revokeMatch) {
        store.roleInvites ||= [];
        const inv = store.roleInvites.find((x) => x && x.id === revokeMatch[1]);
        if (!inv) return fail(res, 404, "NOT_FOUND", "认证码不存在"), true;
        inv.revoked = true;
        inv.revokedAt = Date.now();
        saveStore();
        return ok(res, { revoked: true }), true;
      }
      return fail(res, 404, "NOT_FOUND", "角色管理接口不存在"), true;
    }

    // ---- Spaces Routes (/api/spaces or alias /api/teams) ----
    if (!cleanPath.startsWith("/api/spaces") && !cleanPath.startsWith("/api/teams")) return false;
    const spacePath = cleanPath.replace(/^\/api\/teams(?=\/|$)/, "/api/spaces");

    const actor = requireActor();
    if (!actor) return true;

    if (method === "GET" && spacePath === "/api/spaces") {
      return ok(res, { teams: listTeamsForActor(actor) }), true;
    }

    if (method === "POST" && spacePath === "/api/spaces") {
      const body = await readJsonBody(req).catch(() => null);
      if (!body) return fail(res, 400, "INVALID_JSON", "请求格式不正确"), true;
      const name = String(body.name || "").trim().slice(0, MAX_SPACE_NAME);
      const description = String(body.description || "").trim().slice(0, 300);
      const studioKind = String(body.studioKind || "personal").trim().toLowerCase() === "course" ? "course" : "personal";
      if (studioKind === "course" && !isTeacherOrAdmin(actor.uid)) {
        return fail(res, 403, "TEACHER_REQUIRED", "仅教师或管理员可创建课程设计空间"), true;
      }
      if (!name) return fail(res, 400, "MISSING_NAME", "请填写空间名称"), true;
      const now = Date.now();
      const parentStd = getPrimaryStandardLibrary();
      const team = {
        id: crypto.randomUUID(),
        name,
        description,
        isStandardLibrary: false,
        studioKind,
        parentStandardId: String(body.parentStandardId || parentStd?.id || "").trim(),
        archived: false,
        archivedAt: 0,
        inviteCode: genInviteCode(),
        createdByUid: actor.uid,
        revision: 1,
        storage: null,
        folders: [],
        members: [{ uid: actor.uid, displayName: actor.displayName, role: "owner", joinedAt: now }],
        assets: [],
        createdAt: now,
        updatedAt: now,
      };
      store.teams[team.id] = team;
      saveStore();
      return ok(res, { team: { ...summarizeTeamForUser(team, actor.uid), inviteCode: team.inviteCode } }), true;
    }

    if (method === "POST" && spacePath === "/api/spaces/join-by-code") {
      const body = await readJsonBody(req).catch(() => null);
      if (!body) return fail(res, 400, "INVALID_JSON", "请求格式不正确"), true;
      const code = String(body.inviteCode || "").trim().toUpperCase();
      if (!code) return fail(res, 400, "MISSING_CODE", "请输入邀请码"), true;
      const team = Object.values(store.teams).find((t) => t && t.inviteCode === code);
      if (!team) return fail(res, 404, "INVALID_CODE", "邀请码无效或已重置"), true;
      if (team.archived) return fail(res, 403, "TEAM_ARCHIVED", "该空间已结课归档，暂停新成员加入"), true;
      if (!getMember(team, actor.uid)) {
        team.members.push({ uid: actor.uid, displayName: actor.displayName, role: "member", joinedAt: Date.now() });
        team.updatedAt = Date.now();
        saveStore();
      }
      return ok(res, { team: summarizeTeamForUser(team, actor.uid) }), true;
    }

    const sm = spacePath.match(/^\/api\/spaces\/([a-zA-Z0-9-]+)(?:\/(.*))?$/);
    if (!sm) return fail(res, 404, "NOT_FOUND", "空间接口不存在"), true;
    const [, teamId, rest = ""] = sm;
    const team = store.teams[teamId];
    if (!team) return fail(res, 404, "TEAM_NOT_FOUND", "空间不存在"), true;

    const member = resolveTeamMemberAccess(team, actor.uid);
    if (!member) return fail(res, 403, "NOT_MEMBER", "你还不是该空间成员"), true;
    const sysAdmin = isPlatformAdmin(actor.uid);
    const isAdmin = team.isStandardLibrary ? sysAdmin : isAdminRole(member.role) || sysAdmin;

    // Standard library toggle (admin only)
    if (method === "POST" && rest === "standard-library") {
      if (!sysAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅管理员可设置全员公共标准库"), true;
      const body = await readJsonBody(req).catch(() => ({}));
      const nextStd = body.isStandardLibrary !== false;
      team.isStandardLibrary = nextStd;
      if (nextStd) {
        team.studioKind = "standard";
        team.archived = false;
      } else if (team.studioKind === "standard") {
        team.studioKind = "personal";
      }
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { team: summarizeTeamForUser(team, actor.uid) }), true;
    }

    // Write guard for mutating endpoints
    const readOnlyPosts = new Set(["files/presign-download", "archive", "clone", "leave"]);
    if (method !== "GET" && !readOnlyPosts.has(rest) && !(method === "DELETE" && !rest)) {
      const wr = canWriteTeam(team, member, actor.uid);
      if (!wr.ok) return fail(res, 403, wr.code || "FORBIDDEN", wr.error), true;
    }

    // DELETE /api/spaces/:id (owner or system admin permanently deletes a non-standard space)
    if (method === "DELETE" && !rest) {
      if (team.isStandardLibrary) return fail(res, 400, "STANDARD_NO_DELETE", "公共标准库不可删除"), true;
      if (member.role !== "owner" && !sysAdmin) {
        return fail(res, 403, "OWNER_REQUIRED", "仅空间创建者或系统管理员可删除该空间"), true;
      }
      delete store.teams[team.id];
      saveStore();
      return ok(res, { deleted: true, id: team.id }), true;
    }

    // POST /api/spaces/:id/leave (non-owner leaves a course/personal space)
    if (method === "POST" && rest === "leave") {
      if (team.isStandardLibrary) return fail(res, 400, "STANDARD_NO_LEAVE", "全校公共标准库不可退出"), true;
      if (member.role === "owner") {
        return fail(res, 400, "OWNER_CANNOT_LEAVE", "空间创建者不能直接退出，可选择归档或删除空间"), true;
      }
      team.members = (team.members || []).filter((m) => String(m.uid) !== String(actor.uid));
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { left: true, id: team.id }), true;
    }

    // POST /api/spaces/:id/members/:uid/role (space admin promotes/demotes member <-> admin)
    const memRoleMatch = rest.match(/^members\/([^/]+)\/role$/);
    if (method === "POST" && memRoleMatch) {
      if (team.isStandardLibrary) return fail(res, 400, "STANDARD_USE_GLOBAL_ROLES", "公共标准库权限请通过「角色权限」管理"), true;
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅空间负责人或管理员可调整成员权限"), true;
      const targetUid = decodeURIComponent(memRoleMatch[1]);
      const target = getMember(team, targetUid);
      if (!target) return fail(res, 404, "MEMBER_NOT_FOUND", "该用户不是空间成员"), true;
      if (target.role === "owner") return fail(res, 403, "OWNER_PROTECTED", "不能修改空间创建者的角色"), true;
      const body = await readJsonBody(req).catch(() => ({}));
      const nextRole = String(body.role || "").trim().toLowerCase();
      if (nextRole !== "admin" && nextRole !== "member") {
        return fail(res, 400, "INVALID_ROLE", "成员角色仅支持 admin（管理/助教）或 member（成员）"), true;
      }
      target.role = nextRole;
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { members: enrichTeamMembers(team) }), true;
    }

    // DELETE /api/spaces/:id/members/:uid (space admin removes member)
    const memDelMatch = rest.match(/^members\/([^/]+)$/);
    if (method === "DELETE" && memDelMatch) {
      if (team.isStandardLibrary) return fail(res, 400, "STANDARD_NO_REMOVE", "公共标准库不支持移除全校成员"), true;
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅空间负责人或管理员可移除成员"), true;
      const targetUid = decodeURIComponent(memDelMatch[1]);
      const target = getMember(team, targetUid);
      if (!target) return fail(res, 404, "MEMBER_NOT_FOUND", "该用户不是空间成员"), true;
      if (target.role === "owner") return fail(res, 403, "OWNER_PROTECTED", "不能移除空间创建者"), true;
      if (String(targetUid) === String(actor.uid)) return fail(res, 400, "SELF_REMOVE", "请使用「退出空间」离开"), true;
      team.members = (team.members || []).filter((m) => String(m.uid) !== targetUid);
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { removed: true, members: enrichTeamMembers(team) }), true;
    }

    if (method === "GET" && !rest) {
      return ok(res, {
        team: {
          ...summarizeTeamForUser(team, actor.uid),
          inviteCode: isAdmin ? team.inviteCode : undefined,
          folders: Array.isArray(team.folders) ? team.folders : [],
          members: enrichTeamMembers(team),
          assets: (team.assets || []).filter((a) => !a.archived),
        },
      }), true;
    }

    if (method === "POST" && rest === "update") {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅空间负责人或管理员可修改空间信息"), true;
      const body = await readJsonBody(req).catch(() => ({}));
      if (typeof body.name === "string") {
        const nextName = body.name.trim().slice(0, MAX_SPACE_NAME);
        if (!nextName) return fail(res, 400, "MISSING_NAME", "空间名称不能为空"), true;
        team.name = nextName;
      }
      if (typeof body.description === "string") team.description = body.description.trim().slice(0, 300);
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { team: summarizeTeamForUser(team, actor.uid) }), true;
    }

    if (method === "POST" && rest === "archive") {
      if (team.isStandardLibrary) return fail(res, 400, "STANDARD_NO_ARCHIVE", "公共标准库不支持归档"), true;
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅空间负责人或管理员可归档"), true;
      const body = await readJsonBody(req).catch(() => ({}));
      team.archived = Boolean(body.archived);
      team.archivedAt = team.archived ? Date.now() : 0;
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { team: summarizeTeamForUser(team, actor.uid) }), true;
    }

    if (method === "POST" && rest === "invite-code/reset") {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅管理员可重置邀请码"), true;
      team.inviteCode = genInviteCode();
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { inviteCode: team.inviteCode }), true;
    }

    if (method === "POST" && rest === "clone") {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅空间负责人或管理员可克隆空间"), true;
      const body = await readJsonBody(req).catch(() => ({}));
      const now = Date.now();
      const newId = crypto.randomUUID();
      const clonedAssets = (team.assets || [])
        .filter((a) => !a.archived && a.kind !== "file")
        .map((a) => ({
          id: crypto.randomUUID(),
          kind: a.kind,
          slug: a.slug,
          title: a.title,
          description: a.description || "",
          folder: a.folder || "",
          isChecklist: Boolean(a.isChecklist),
          content: a.content || "",
          fileMeta: null,
          linkMeta: a.linkMeta ? { ...a.linkMeta } : null,
          archived: false,
          version: 1,
          authorUid: actor.uid,
          authorName: actor.displayName,
          updatedByUid: actor.uid,
          updatedByName: actor.displayName,
          createdAt: now,
          updatedAt: now,
        }));
      const newTeam = {
        id: newId,
        name: String(body.name || `${team.name} (副本)`).trim().slice(0, MAX_SPACE_NAME),
        description: team.description || "",
        isStandardLibrary: false,
        studioKind: team.studioKind === "course" && isTeacherOrAdmin(actor.uid) ? "course" : "personal",
        parentStandardId: team.parentStandardId || getPrimaryStandardLibrary()?.id || "",
        archived: false,
        archivedAt: 0,
        inviteCode: genInviteCode(),
        createdByUid: actor.uid,
        revision: 1,
        storage: null,
        folders: [...(team.folders || [])],
        members: [{ uid: actor.uid, displayName: actor.displayName, role: "owner", joinedAt: now }],
        assets: clonedAssets,
        createdAt: now,
        updatedAt: now,
      };
      store.teams[newId] = newTeam;
      saveStore();
      return ok(res, { team: { ...summarizeTeamForUser(newTeam, actor.uid), inviteCode: newTeam.inviteCode }, copiedCount: clonedAssets.length }), true;
    }

    // ---- Storage Config & Test (System Admin Only) ----
    if (method === "POST" && rest === "storage") {
      if (!sysAdmin) {
        return fail(res, 403, "ADMIN_REQUIRED", "仅系统管理员可配置全局对象存储"), true;
      }
      const body = await readJsonBody(req).catch(() => null);
      if (!body) return fail(res, 400, "INVALID_JSON", "请求格式不正确"), true;
      const isWebDav = body.mode === "webdav" || ["jianguoyun", "webdav"].includes(String(body.provider || ""));
      if (isWebDav) {
        const checked = validateWebDavConfig(body);
        if (checked.error) return fail(res, 400, "INVALID_STORAGE", checked.error), true;
        const dnsCheck = await assertPublicStorageEndpoint(checked.endpoint);
        if (!dnsCheck.ok) return fail(res, 400, "INVALID_ENDPOINT", dnsCheck.error), true;
        let secretEnc = team.storage?.mode === "webdav" ? team.storage.secretEnc || "" : "";
        if (checked.password) secretEnc = encryptSecret(checked.password, storageKeyBuf);
        if (!secretEnc) return fail(res, 400, "MISSING_SECRET", "请填写 WebDAV 应用密码"), true;
        team.storage = {
          mode: "webdav",
          provider: checked.provider,
          endpoint: checked.endpoint,
          username: checked.username,
          basePath: checked.basePath,
          secretEnc,
          updatedAt: Date.now(),
        };
      } else {
        const checked = validateS3Config(body);
        if (checked.error) return fail(res, 400, "INVALID_STORAGE", checked.error), true;
        const dnsCheck = await assertPublicStorageEndpoint(checked.endpoint);
        if (!dnsCheck.ok) return fail(res, 400, "INVALID_ENDPOINT", dnsCheck.error), true;
        let secretEnc = team.storage && team.storage.mode !== "webdav" ? team.storage.secretEnc || "" : "";
        if (checked.secretAccessKey) secretEnc = encryptSecret(checked.secretAccessKey, storageKeyBuf);
        if (!secretEnc) return fail(res, 400, "MISSING_SECRET", "请填写 Secret Access Key"), true;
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
        };
      }
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { storage: summarizeStorage(team) }), true;
    }

    if (method === "DELETE" && rest === "storage") {
      if (!sysAdmin) {
        return fail(res, 403, "ADMIN_REQUIRED", "仅系统管理员可解绑对象存储"), true;
      }
      team.storage = null;
      team.updatedAt = Date.now();
      saveStore();
      return ok(res, { storage: summarizeStorage(team) }), true;
    }

    if (method === "POST" && rest === "storage/test") {
      if (!sysAdmin) {
        return fail(res, 403, "ADMIN_REQUIRED", "仅系统管理员可测试存储连接"), true;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const { storage: savedEff } = resolveEffectiveStorage(team);
      let eff = savedEff;
      let secret = "";

      if (body && typeof body === "object" && body.endpoint) {
        const isWebDav = body.mode === "webdav" || ["jianguoyun", "webdav"].includes(String(body.provider || ""));
        if (isWebDav) {
          const checked = validateWebDavConfig(body);
          if (checked.error) return fail(res, 400, "INVALID_STORAGE", checked.error), true;
          secret = checked.password || (savedEff?.mode === "webdav" && savedEff?.secretEnc ? decryptSecret(savedEff.secretEnc, storageKeyBuf) : "");
          if (!secret) return fail(res, 400, "MISSING_SECRET", "请填写 WebDAV 应用密码"), true;
          eff = { mode: "webdav", endpoint: checked.endpoint, username: checked.username, basePath: checked.basePath };
        } else {
          const checked = validateS3Config(body);
          if (checked.error) return fail(res, 400, "INVALID_STORAGE", checked.error), true;
          secret = checked.secretAccessKey || (savedEff && savedEff.mode !== "webdav" && savedEff?.secretEnc ? decryptSecret(savedEff.secretEnc, storageKeyBuf) : "");
          if (!secret) return fail(res, 400, "MISSING_SECRET", "请填写 Secret Access Key"), true;
          eff = {
            mode: "s3",
            endpoint: checked.endpoint,
            bucket: checked.bucket,
            region: checked.region,
            accessKeyId: checked.accessKeyId,
            pathStyle: checked.pathStyle,
          };
        }
      } else {
        if (!eff?.endpoint || !eff?.secretEnc) return fail(res, 400, "NO_STORAGE", "请先填写或保存存储配置后再测试连接"), true;
        secret = decryptSecret(eff.secretEnc, storageKeyBuf);
      }

      const dnsCheck = await assertPublicStorageEndpoint(eff.endpoint);
      if (!dnsCheck.ok) return fail(res, 400, "INVALID_ENDPOINT", dnsCheck.error), true;
      try {
        if (eff.mode === "webdav") {
          const auth = buildWebDavAuthHeader(eff.username, secret);
          const resp = await fetch(eff.endpoint, { method: "PROPFIND", headers: { Authorization: auth, Depth: "0" }, signal: AbortSignal.timeout(8000) });
          if (!resp.ok && resp.status !== 207) return fail(res, 502, "STORAGE_TEST_FAILED", `WebDAV 连接测试失败 (HTTP ${resp.status})`), true;
          return ok(res, { connected: true, mode: "webdav", message: "WebDAV 连接测试通过" }), true;
        }
        const probeKey = `qut-arag/spaces/${team.id}/.probe-${Date.now()}`;
        const putUrl = presignS3Url({
          method: "PUT",
          endpoint: eff.endpoint,
          bucket: eff.bucket,
          region: eff.region,
          accessKeyId: eff.accessKeyId,
          secretAccessKey: secret,
          objectKey: probeKey,
          expiresSec: 60,
          pathStyle: eff.pathStyle !== false,
        });
        const putResp = await fetch(putUrl, { method: "PUT", body: "qut-arag-ok", signal: AbortSignal.timeout(8000) });
        if (!putResp.ok) return fail(res, 502, "STORAGE_TEST_FAILED", `对象存储写入测试失败 (HTTP ${putResp.status})`), true;
        const delUrl = presignS3Url({
          method: "DELETE",
          endpoint: eff.endpoint,
          bucket: eff.bucket,
          region: eff.region,
          accessKeyId: eff.accessKeyId,
          secretAccessKey: secret,
          objectKey: probeKey,
          expiresSec: 60,
          pathStyle: eff.pathStyle !== false,
        });
        await fetch(delUrl, { method: "DELETE", signal: AbortSignal.timeout(5000) }).catch(() => {});
        return ok(res, { connected: true, mode: "s3", message: "对象存储读写测试通过" }), true;
      } catch (err) {
        return fail(res, 502, "STORAGE_TEST_FAILED", `连接测试失败：${err.message}`), true;
      }
    }

    // ---- Presign Upload & Download (Storage-Compute Split) ----
    if (method === "POST" && rest === "files/presign-upload") {
      const { storage: eff } = resolveEffectiveStorage(team);
      if (!eff?.endpoint || !eff?.secretEnc) return fail(res, 400, "NO_STORAGE", "尚未配置对象存储，请联系管理员配置总存储"), true;
      const body = await readJsonBody(req).catch(() => ({}));
      const fileName = sanitizeFileName(body.fileName || "file.bin");
      const sizeBytes = Number(body.sizeBytes || 0);
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_FILE_BYTES) {
        return fail(res, 400, "INVALID_SIZE", `文件大小需在 1B 至 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MiB 之间`), true;
      }
      const objectKey = `qut-arag/spaces/${team.id}/${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${fileName}`;
      if (eff.mode === "webdav") {
        // Proxy WebDAV uploads server-side so master WebDAV credentials are never exposed to clients
        return ok(res, {
          mode: "webdav_proxy",
          fileName,
          objectKey,
          uploadUrl: `/api/spaces/${encodeURIComponent(team.id)}/files/webdav-upload?key=${encodeURIComponent(objectKey)}`,
        }), true;
      }
      const secret = decryptSecret(eff.secretEnc, storageKeyBuf);
      const uploadUrl = presignS3Url({
        method: "PUT",
        endpoint: eff.endpoint,
        bucket: eff.bucket,
        region: eff.region,
        accessKeyId: eff.accessKeyId,
        secretAccessKey: secret,
        objectKey,
        expiresSec: 300,
        pathStyle: eff.pathStyle !== false,
      });
      return ok(res, { mode: "s3", fileName, objectKey, uploadUrl }), true;
    }

    if (method === "PUT" && rest === "files/webdav-upload") {
      const u = new URL(req.url, "http://127.0.0.1");
      const objectKey = String(u.searchParams.get("key") || "").trim();
      const allowed1 = `qut-arag/spaces/${team.id}/`;
      if (!objectKey || !objectKey.startsWith(allowed1) || objectKey.includes("..")) {
        return fail(res, 403, "INVALID_KEY", "无权上传至该对象路径"), true;
      }
      const { storage: eff } = resolveEffectiveStorage(team);
      if (!eff || eff.mode !== "webdav" || !eff.secretEnc) return fail(res, 400, "NO_STORAGE", "未配置 WebDAV 存储"), true;
      const dnsCheck = await assertPublicStorageEndpoint(eff.endpoint);
      if (!dnsCheck.ok) return fail(res, 400, "INVALID_ENDPOINT", dnsCheck.error), true;
      const chunks = [];
      let total = 0;
      try {
        await new Promise((resolve, reject) => {
          req.on("data", (c) => {
            total += c.length;
            if (total > MAX_FILE_BYTES) {
              reject(Object.assign(new Error("文件过大"), { status: 413 }));
              req.destroy();
              return;
            }
            chunks.push(c);
          });
          req.on("end", resolve);
          req.on("error", reject);
        });
      } catch (err) {
        return fail(res, err.status || 400, "UPLOAD_FAILED", err.message || "上传读取失败"), true;
      }
      const buf = Buffer.concat(chunks);
      const secret = decryptSecret(eff.secretEnc, storageKeyBuf);
      const auth = buildWebDavAuthHeader(eff.username, secret);
      const { fileUrl, mkcolUrls } = buildWebDavTarget({ endpoint: eff.endpoint, basePath: eff.basePath, objectKey });
      for (const mkUrl of mkcolUrls || []) {
        await fetch(mkUrl, { method: "MKCOL", headers: { Authorization: auth }, signal: AbortSignal.timeout(8000) }).catch(() => {});
      }
      const mimeType = String(req.headers["content-type"] || "application/octet-stream").split(";")[0].trim();
      const putResp = await fetch(fileUrl, {
        method: "PUT",
        headers: { Authorization: auth, "Content-Type": mimeType },
        body: buf,
        signal: AbortSignal.timeout(30000),
      });
      if (!putResp.ok && putResp.status !== 201 && putResp.status !== 204) {
        return fail(res, 502, "WEBDAV_ERROR", `WebDAV 上传失败 (${putResp.status})`), true;
      }
      return ok(res, { uploaded: true, objectKey, sizeBytes: buf.length }), true;
    }

    if (method === "POST" && rest === "files/presign-download") {
      const body = await readJsonBody(req).catch(() => ({}));
      const objectKey = String(body.objectKey || "").trim();
      const allowed1 = `qut-arag/spaces/${team.id}/`;
      const allowed2 = `cocollab/teams/${team.id}/`;
      if (!objectKey || (!objectKey.startsWith(allowed1) && !objectKey.startsWith(allowed2))) {
        return fail(res, 403, "INVALID_KEY", "无权下载该对象"), true;
      }
      const { storage: eff } = resolveEffectiveStorage(team);
      if (!eff?.endpoint || !eff?.secretEnc) return fail(res, 400, "NO_STORAGE", "尚未配置对象存储"), true;
      const fileName = sanitizeFileName(body.fileName || path.basename(objectKey));
      if (eff.mode === "webdav") {
        return ok(res, {
          mode: "webdav_proxy",
          downloadUrl: `/api/spaces/${encodeURIComponent(team.id)}/files/webdav-download?key=${encodeURIComponent(objectKey)}&name=${encodeURIComponent(fileName)}`,
        }), true;
      }
      if (eff.publicBaseUrl) {
        const cleanKey = objectKey.split("/").map(encodeURIComponent).join("/");
        return ok(res, { mode: "s3", downloadUrl: `${eff.publicBaseUrl}/${cleanKey}` }), true;
      }
      const secret = decryptSecret(eff.secretEnc, storageKeyBuf);
      const downloadUrl = presignS3Url({
        method: "GET",
        endpoint: eff.endpoint,
        bucket: eff.bucket,
        region: eff.region,
        accessKeyId: eff.accessKeyId,
        secretAccessKey: secret,
        objectKey,
        expiresSec: 300,
        pathStyle: eff.pathStyle !== false,
        responseDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      });
      return ok(res, { mode: "s3", downloadUrl }), true;
    }

    if (method === "GET" && rest === "files/webdav-download") {
      const u = new URL(req.url, "http://127.0.0.1");
      const objectKey = String(u.searchParams.get("key") || "").trim();
      const fileName = sanitizeFileName(u.searchParams.get("name") || path.basename(objectKey));
      const allowed1 = `qut-arag/spaces/${team.id}/`;
      const allowed2 = `cocollab/teams/${team.id}/`;
      if (!objectKey || (!objectKey.startsWith(allowed1) && !objectKey.startsWith(allowed2))) {
        return fail(res, 403, "INVALID_KEY", "无权下载该对象"), true;
      }
      const { storage: eff } = resolveEffectiveStorage(team);
      if (!eff || eff.mode !== "webdav" || !eff.secretEnc) return fail(res, 400, "NO_STORAGE", "未配置 WebDAV 存储"), true;
      const dnsCheck = await assertPublicStorageEndpoint(eff.endpoint);
      if (!dnsCheck.ok) return fail(res, 400, "INVALID_ENDPOINT", dnsCheck.error), true;
      const secret = decryptSecret(eff.secretEnc, storageKeyBuf);
      const { fileUrl } = buildWebDavTarget({ endpoint: eff.endpoint, basePath: eff.basePath, objectKey });
      const upstream = await fetch(fileUrl, { headers: { Authorization: buildWebDavAuthHeader(eff.username, secret) }, signal: AbortSignal.timeout(30000) });
      if (!upstream.ok) return fail(res, 502, "WEBDAV_ERROR", `WebDAV 下载失败 (${upstream.status})`), true;
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(200, {
        "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      });
      res.end(buf);
      return true;
    }

    // ---- Asset History & Revert ----
    const histMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/history$/);
    if (method === "GET" && histMatch) {
      const asset = (team.assets || []).find((a) => a.id === histMatch[1]);
      if (!asset) return fail(res, 404, "NOT_FOUND", "条目不存在"), true;
      return ok(res, { assetId: asset.id, versions: readAssetHistory(team.id, asset.id) }), true;
    }

    const revMatch = rest.match(/^assets\/([a-zA-Z0-9-]+)\/revert$/);
    if (method === "POST" && revMatch) {
      if (!isAdmin) return fail(res, 403, "ADMIN_REQUIRED", "仅空间管理员可恢复历史版本"), true;
      const asset = (team.assets || []).find((a) => !a.archived && a.id === revMatch[1]);
      if (!asset) return fail(res, 404, "NOT_FOUND", "条目不存在"), true;
      const body = await readJsonBody(req).catch(() => ({}));
      const ver = Number(body.version || body.targetVersion || 0);
      const versions = readAssetHistory(team.id, asset.id);
      const snap = versions.find((v) => Number(v.version) === ver);
      if (!snap) return fail(res, 404, "VERSION_NOT_FOUND", "未找到该历史版本"), true;
      const now = Date.now();
      asset.title = snap.title || asset.title;
      asset.description = snap.description || "";
      asset.content = snap.content || "";
      if (snap.fileMeta !== undefined) asset.fileMeta = snap.fileMeta;
      if (snap.linkMeta !== undefined) asset.linkMeta = snap.linkMeta;
      asset.version = (asset.version || 1) + 1;
      asset.updatedByUid = actor.uid;
      asset.updatedByName = actor.displayName;
      asset.updatedAt = now;
      appendAssetHistory(team.id, asset, `恢复自 v${ver}`, "revert");
      team.revision = (team.revision || 1) + 1;
      team.updatedAt = now;
      saveStore();
      return ok(res, { asset, revision: team.revision }), true;
    }

    return fail(res, 404, "NOT_FOUND", "空间接口不存在"), true;
  }

  return {
    handleRequest,
    resolveActor,
    registerUserProfile,
    syncUserDisplayName,
    getUserRole,
    isPlatformAdmin,
    isTeacherOrAdmin,
    canWriteTeam,
    getTeamStudioKind,
    listTeamsForActor,
    listStandardTeamsRaw,
    getTeamRawForActor,
    presignAssetDownloadDirect,
    presignAssetUploadDirect,
    upsertAssetDirect,
    patchAssetDirect,
    updateAssetMetaDirect,
    batchAssetsDirect,
    manageFolderDirect,
    deleteAssetDirect,
  };
}
