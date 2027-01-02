/**
 * QUT-ARAG Standalone HTTP Server (Zero External Dependencies, Node 22+)
 *
 * Self-contained backend for QUT-ARAG:
 * - Independent user auth (username/student-id + password, scrypt + HMAC tokens)
 * - 3-Role RBAC (admin / teacher / student) + Public Standard Library / Course / Personal Spaces
 * - Storage-Compute Split (S3 / WebDAV presign)
 * - Hybrid RAG (SQLite BM25 + Embedding + Rerank + 2D Vector Map) + Streamable HTTP MCP
 */

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuthService } from "./auth-service.mjs";
import { createSpaceService } from "./space-service.mjs";
import { createMcpExtension } from "./mcp-extension.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const corsOrigin = String(process.env.CORS_ORIGIN || "").trim();
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
  if (corsOrigin) {
    headers["Access-Control-Allow-Origin"] = corsOrigin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-File-Name";
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

export function createQutAragServer({
  dataDir = process.env.DATA_DIR || path.join(__dirname, "..", "data"),
  registerCode = process.env.CAMPUS_REGISTER_CODE || "",
  bootstrapAdminUids = process.env.STANDARD_LIBRARY_ADMIN_UIDS || "1,2",
  initialAdmin = {
    uid: process.env.INITIAL_ADMIN_UID || "",
    username: process.env.INITIAL_ADMIN_USERNAME || "",
    displayName: process.env.INITIAL_ADMIN_NAME || "系统管理员",
    password: process.env.INITIAL_ADMIN_PASSWORD || "",
  },
  vlmConfig = null,
  normalizeConfig = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  let spaceService = null;

  const authService = createAuthService({
    dataDir,
    registerCode,
    onUserCreated: (user, meta) => {
      spaceService?.registerUserProfile(user, meta);
    },
  });

  spaceService = createSpaceService({
    dataDir,
    resolveActor: (req) => authService.resolveSessionFromReq(req),
    listAuthAccounts: () => authService.listAuthAccounts(),
    readJsonBody,
    bootstrapAdminUids,
  });

  if (initialAdmin?.username && initialAdmin?.password) {
    authService.ensureAccount({
      uid: initialAdmin.uid || "2",
      username: initialAdmin.username,
      displayName: initialAdmin.displayName || initialAdmin.username,
      password: initialAdmin.password,
      isBootstrapAdmin: true,
    });
  }

  const mcpExt = createMcpExtension({
    dataDir,
    collabService: spaceService,
    readJsonBody,
    isUserActive: (uid) => authService.isUserActive(uid),
    vlmConfig,
    normalizeConfig,
    fetchImpl,
  });

  // Lightweight sliding-window rate limiter for auth endpoints (per IP + per account)
  const rateBuckets = new Map();
  function checkRateLimit(key, maxHits = 30, windowMs = 60_000) {
    const now = Date.now();
    const prev = (rateBuckets.get(key) || []).filter((t) => t > now - windowMs);
    if (prev.length >= maxHits) {
      rateBuckets.set(key, prev);
      return false;
    }
    prev.push(now);
    rateBuckets.set(key, prev);
    if (rateBuckets.size > 2000) {
      for (const [k, hits] of rateBuckets) {
        const fresh = hits.filter((t) => t > now - 300_000);
        if (!fresh.length) rateBuckets.delete(k);
        else rateBuckets.set(k, fresh);
      }
    }
    return true;
  }

  function resolveClientIp(req) {
    const remote = String(req.socket?.remoteAddress || "local");
    const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    if (isLoopback) {
      const xff = String(req.headers["x-forwarded-for"] || "").trim();
      if (xff) {
        const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
        if (parts.length) return parts[parts.length - 1];
      }
      const xri = String(req.headers["x-real-ip"] || "").trim();
      if (xri) return xri;
    }
    return remote;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        const corsOrigin = String(process.env.CORS_ORIGIN || "").trim();
        res.writeHead(204, corsOrigin ? {
          "Access-Control-Allow-Origin": corsOrigin,
          "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, X-File-Name",
        } : {});
        res.end();
        return;
      }

      const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname.replace(/\/+$/, "") || "/";
      const method = (req.method || "GET").toUpperCase();

      if (method === "GET" && (pathname === "/api/health" || pathname === "/health")) {
        return sendJson(res, 200, { ok: true, data: { status: "ok", service: "qut-arag", version: "1.0.2" } });
      }

      // ---- Auth Endpoints ----
      if (method === "GET" && pathname === "/api/auth/config") {
        return sendJson(res, 200, { ok: true, data: authService.getAuthConfig() });
      }

      if (method === "POST" && (pathname === "/api/auth/login" || pathname === "/api/auth/register")) {
        const ip = resolveClientIp(req);
        if (!checkRateLimit(`ip:${ip}`, 30, 60_000)) {
          return sendJson(res, 429, { ok: false, error: { code: "RATE_LIMITED", message: "请求过于频繁，请稍后再试" } });
        }
        const body = await readJsonBody(req).catch(() => null);
        if (!body) return sendJson(res, 400, { ok: false, error: { code: "INVALID_JSON", message: "请求格式不正确" } });
        const userKey = String(body.username || "").trim().toLowerCase().slice(0, 48);
        if (pathname.endsWith("/login") && userKey && !checkRateLimit(`acct:${userKey}`, 20, 300_000)) {
          return sendJson(res, 429, { ok: false, error: { code: "RATE_LIMITED", message: "该账号登录尝试过多，请 5 分钟后再试" } });
        }
        const result = pathname.endsWith("/register") ? authService.register(body) : authService.login(body);
        if (!result.ok) {
          return sendJson(res, result.status || 400, { ok: false, error: { code: result.code, message: result.error } });
        }
        const role = spaceService.getUserRole(result.user.uid);
        return sendJson(res, 200, {
          ok: true,
          data: {
            token: result.token,
            user: {
              ...result.user,
              globalRole: role,
              isPlatformAdmin: role === "admin",
            },
          },
        });
      }

      if (method === "POST" && pathname === "/api/auth/change-password") {
        const actor = authService.resolveSessionFromReq(req);
        if (!actor) return sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } });
        const body = await readJsonBody(req).catch(() => null);
        if (!body) return sendJson(res, 400, { ok: false, error: { code: "INVALID_JSON", message: "请求格式不正确" } });
        const r = authService.changePassword(actor.uid, body);
        if (!r.ok) return sendJson(res, r.status || 400, { ok: false, error: { code: r.code, message: r.error } });
        return sendJson(res, 200, { ok: true, data: { token: r.token } });
      }

      if (method === "POST" && pathname === "/api/auth/profile") {
        const actor = authService.resolveSessionFromReq(req);
        if (!actor) return sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "请先登录" } });
        const body = await readJsonBody(req).catch(() => null);
        if (!body) return sendJson(res, 400, { ok: false, error: { code: "INVALID_JSON", message: "请求格式不正确" } });
        const r = authService.updateDisplayName(actor.uid, body.displayName);
        if (!r.ok) return sendJson(res, r.status || 400, { ok: false, error: { code: r.code, message: r.error } });
        spaceService.syncUserDisplayName(actor.uid, r.user.displayName);
        return sendJson(res, 200, { ok: true, data: { user: r.user } });
      }

      // ---- MCP, PAT, Simple Assets, RAG, Parse/VLM ----
      if (await mcpExt.handleRequest(req, res, pathname)) return;

      // ---- Spaces, RBAC Admin, Storage Presign, Asset History ----
      if (await spaceService.handleRequest(req, res, pathname)) return;

      sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "接口不存在" } });
    } catch (err) {
      console.error("[qut-arag-server] Unhandled error:", err);
      sendJson(res, 500, { ok: false, error: { code: "INTERNAL_ERROR", message: err?.message || "服务内部错误" } });
    }
  });

  function close() {
    try { mcpExt.ragEngine?.close?.(); } catch {}
    try { server.close(); } catch {}
  }

  return { server, authService, spaceService, mcpExt, close };
}

// Start directly when executed as main entry: `node server/index.mjs`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 8795);
  const host = process.env.HOST || "0.0.0.0";
  const instance = createQutAragServer();
  instance.server.listen(port, host, () => {
    console.log(`[qut-arag-server] Listening on http://${host}:${port} (dataDir=${process.env.DATA_DIR || "./data"})`);
  });
  const shutdown = () => {
    instance.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
