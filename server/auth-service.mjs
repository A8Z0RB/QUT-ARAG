/**
 * QUT-ARAG Standalone Zero-Dependency Auth Service
 *
 * - Username / Student ID + Display Name + Password (scrypt salted hash)
 * - Optional CAMPUS_REGISTER_CODE to gate new registrations
 * - Stateless HMAC-SHA256 Bearer session tokens (qar_..., 30-day TTL, tokenVersion revocable)
 * - First registered user on an empty instance automatically becomes bootstrap admin
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SESSION_PREFIX = "qar_";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const USERNAME_RE = /^[a-zA-Z0-9._\-\u4e00-\u9fff]{2,32}$/;

function hashPassword(password, saltHex = "") {
  const salt = saltHex || crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || "").split(":");
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(expectedHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function createAuthService({
  dataDir,
  registerCode = process.env.CAMPUS_REGISTER_CODE || "",
  onUserCreated = null,
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const keyPath = path.join(dataDir, "auth-secret.key");
  if (!fs.existsSync(keyPath)) {
    fs.writeFileSync(keyPath, crypto.randomBytes(32), { flag: "wx", mode: 0o600 });
  }
  const hmacKey = fs.readFileSync(keyPath);
  const usersPath = path.join(dataDir, "auth-users.json");

  function loadUsers() {
    try {
      if (fs.existsSync(usersPath)) {
        const parsed = JSON.parse(fs.readFileSync(usersPath, "utf8"));
        return {
          nextUid: Number(parsed.nextUid || 100) || 100,
          byUid: parsed.byUid || {},
        };
      }
    } catch (err) {
      console.warn("[qut-arag-auth] Failed to load auth-users.json:", err.message);
    }
    return { nextUid: 100, byUid: {} };
  }

  const db = loadUsers();

  function saveUsers() {
    const tmp = `${usersPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, usersPath);
  }

  function findByUsername(username) {
    const norm = String(username || "").trim().toLowerCase();
    if (!norm) return null;
    return Object.values(db.byUid).find((u) => u && String(u.username || "").toLowerCase() === norm) || null;
  }

  function signSessionToken(user) {
    const payload = Buffer.from(
      JSON.stringify({
        uid: String(user.uid),
        ver: Number(user.tokenVersion || 1),
        exp: Date.now() + SESSION_TTL_MS,
      }),
      "utf8"
    ).toString("base64url");
    const sig = crypto.createHmac("sha256", hmacKey).update(payload).digest("base64url");
    return `${SESSION_PREFIX}${payload}.${sig}`;
  }

  function verifySessionToken(rawToken) {
    const tok = String(rawToken || "").trim();
    if (!tok.startsWith(SESSION_PREFIX)) return null;
    const body = tok.slice(SESSION_PREFIX.length);
    const dot = body.indexOf(".");
    if (dot <= 0) return null;
    const payloadB64 = body.slice(0, dot);
    const sig = body.slice(dot + 1);
    const expectedSig = crypto.createHmac("sha256", hmacKey).update(payloadB64).digest("base64url");
    try {
      const a = Buffer.from(sig, "utf8");
      const b = Buffer.from(expectedSig, "utf8");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
      const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
      if (!parsed?.uid || !parsed?.exp || Date.now() > Number(parsed.exp)) return null;
      const user = db.byUid[String(parsed.uid)];
      if (!user || user.disabled) return null;
      if (Number(user.tokenVersion || 1) !== Number(parsed.ver || 0)) return null;
      return {
        kind: "session",
        uid: String(user.uid),
        username: user.username,
        displayName: user.displayName || user.username,
      };
    } catch {
      return null;
    }
  }

  function resolveSessionFromReq(req) {
    const auth = String(req?.headers?.authorization || "").trim();
    if (!auth.startsWith("Bearer ")) return null;
    return verifySessionToken(auth.slice(7).trim());
  }

  function ensureAccount({ uid = "", username, displayName = "", password, isBootstrapAdmin = false }) {
    const cleanUser = String(username || "").trim();
    if (!cleanUser || !password) return null;
    const existing = (uid && db.byUid[String(uid)]) || findByUsername(cleanUser);
    if (existing) return existing;
    const id = String(uid || db.nextUid++);
    if (Number.isInteger(Number(id)) && Number(id) >= db.nextUid) {
      db.nextUid = Number(id) + 1;
    }
    const now = Date.now();
    const rec = {
      uid: id,
      username: cleanUser,
      displayName: String(displayName || cleanUser).trim().slice(0, 40) || cleanUser,
      passwordHash: hashPassword(password),
      tokenVersion: 1,
      disabled: false,
      createdAt: now,
      updatedAt: now,
    };
    db.byUid[id] = rec;
    saveUsers();
    if (typeof onUserCreated === "function") {
      onUserCreated(rec, { isFirstUser: isBootstrapAdmin });
    }
    return rec;
  }

  function register({ username, displayName = "", password, registerCode: inputCode = "" } = {}) {
    const cleanUser = String(username || "").trim();
    const cleanName = String(displayName || "").trim().slice(0, 40);
    const cleanPass = String(password || "");
    const requiredCode = String(registerCode || "").trim();

    if (!USERNAME_RE.test(cleanUser)) {
      return { ok: false, status: 400, code: "INVALID_USERNAME", error: "账号/学号需为 2–32 位字母、数字、下划线或中文" };
    }
    if (cleanPass.length < 6 || cleanPass.length > 128) {
      return { ok: false, status: 400, code: "INVALID_PASSWORD", error: "密码长度需在 6–128 位之间" };
    }
    const isFirstUser = Object.keys(db.byUid).length === 0;
    if (requiredCode && !isFirstUser) {
      if (String(inputCode || "").trim().toLowerCase() !== requiredCode.toLowerCase()) {
        return { ok: false, status: 403, code: "INVALID_REGISTER_CODE", error: "校园注册口令不正确，请联系管理员获取" };
      }
    }
    if (findByUsername(cleanUser)) {
      return { ok: false, status: 409, code: "USERNAME_EXISTS", error: "该账号/学号已被注册，请直接登录" };
    }

    const uid = String(db.nextUid++);
    const now = Date.now();
    const rec = {
      uid,
      username: cleanUser,
      displayName: cleanName || cleanUser,
      passwordHash: hashPassword(cleanPass),
      tokenVersion: 1,
      disabled: false,
      createdAt: now,
      updatedAt: now,
    };
    db.byUid[uid] = rec;
    saveUsers();
    if (typeof onUserCreated === "function") {
      onUserCreated(rec, { isFirstUser });
    }
    return {
      ok: true,
      token: signSessionToken(rec),
      user: { uid: rec.uid, username: rec.username, displayName: rec.displayName },
      isFirstUser,
    };
  }

  function login({ username, password } = {}) {
    const cleanUser = String(username || "").trim();
    const cleanPass = String(password || "");
    if (!cleanUser || !cleanPass) {
      return { ok: false, status: 400, code: "MISSING_CREDENTIALS", error: "请输入账号和密码" };
    }
    const rec = findByUsername(cleanUser);
    if (!rec || !verifyPassword(cleanPass, rec.passwordHash)) {
      return { ok: false, status: 401, code: "INVALID_CREDENTIALS", error: "账号或密码错误" };
    }
    if (rec.disabled) {
      return { ok: false, status: 403, code: "ACCOUNT_DISABLED", error: "该账号已被停用，请联系管理员" };
    }
    return {
      ok: true,
      token: signSessionToken(rec),
      user: { uid: rec.uid, username: rec.username, displayName: rec.displayName },
    };
  }

  function changePassword(uid, { oldPassword, newPassword } = {}) {
    const rec = db.byUid[String(uid || "")];
    if (!rec) return { ok: false, status: 404, code: "USER_NOT_FOUND", error: "账号不存在" };
    if (!verifyPassword(oldPassword, rec.passwordHash)) {
      return { ok: false, status: 400, code: "WRONG_PASSWORD", error: "原密码不正确" };
    }
    const cleanNext = String(newPassword || "");
    if (cleanNext.length < 6 || cleanNext.length > 128) {
      return { ok: false, status: 400, code: "INVALID_PASSWORD", error: "新密码长度需在 6–128 位之间" };
    }
    rec.passwordHash = hashPassword(cleanNext);
    rec.tokenVersion = Number(rec.tokenVersion || 1) + 1;
    rec.updatedAt = Date.now();
    saveUsers();
    return { ok: true, token: signSessionToken(rec) };
  }

  function updateDisplayName(uid, displayName) {
    const rec = db.byUid[String(uid || "")];
    if (!rec) return { ok: false, status: 404, code: "USER_NOT_FOUND", error: "账号不存在" };
    const clean = String(displayName || "").trim().slice(0, 40);
    if (!clean) return { ok: false, status: 400, code: "MISSING_NAME", error: "显示名称不能为空" };
    rec.displayName = clean;
    rec.updatedAt = Date.now();
    saveUsers();
    return { ok: true, user: { uid: rec.uid, username: rec.username, displayName: rec.displayName } };
  }

  function listAuthAccounts() {
    return Object.values(db.byUid).map((u) => ({
      uid: String(u.uid),
      username: u.username,
      displayName: u.displayName || u.username,
      createdAt: u.createdAt || 0,
      updatedAt: u.updatedAt || 0,
    }));
  }

  function getAuthConfig() {
    return {
      requireRegisterCode: Boolean(String(registerCode || "").trim()),
      hasAccounts: Object.keys(db.byUid).length > 0,
    };
  }

  function isUserActive(uid) {
    const rec = db.byUid[String(uid || "")];
    return Boolean(rec && !rec.disabled);
  }

  return {
    register,
    login,
    changePassword,
    updateDisplayName,
    ensureAccount,
    resolveSessionFromReq,
    verifySessionToken,
    listAuthAccounts,
    getAuthConfig,
    isUserActive,
  };
}
