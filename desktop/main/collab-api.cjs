/**
 * Shared Cocollab Collaboration API Client
 * Used across Cocollab editions so account auth, team cloud assets,
 * branching, 3-way merge, rollback, PAT & Remote MCP stay consistent.
 */

const DEFAULT_SERVER_URL = "https://api.cocollab.top";

function normalizeBaseUrl(raw) {
  return String(raw || DEFAULT_SERVER_URL).trim().replace(/\/+$/, "");
}

function isStandaloneServerUrl(serverUrl, authMode = "") {
  if (authMode === "standalone") return true;
  const u = String(serverUrl || "");
  return /\/team-api\/?$/i.test(u) || /^http:\/\/127\.0\.0\.1:/i.test(u);
}

function normalizeCollabPath(apiPath, { standalone = false } = {}) {
  const p = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
  if (standalone) return p.replace(/^\/client-api\/collab/, "/api/collab");
  return p.replace(/^\/api\/collab/, "/client-api/collab");
}

function createCollabApiClient({ getConfig, fetchImpl = globalThis.fetch } = {}) {
  async function request(apiPath, { method = "GET", body, rawBody, headers = {}, timeoutMs = 30000 } = {}) {
    const cfg = getConfig() || {};
    const base = normalizeBaseUrl(cfg.serverUrl);
    const cleanPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
    const url = `${base}${cleanPath}`;
    const reqHeaders = {
      ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
      ...(cfg.displayName ? { "X-Cocollab-User": encodeURIComponent(cfg.displayName) } : {}),
      ...headers,
    };
    if (body !== undefined && rawBody === undefined) {
      reqHeaders["Content-Type"] = "application/json";
    }
    const resp = await fetchImpl(url, {
      method,
      headers: reqHeaders,
      body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`服务端响应异常 (HTTP ${resp.status})`);
    }
    if (!resp.ok || json?.ok === false) {
      const msg = json?.error?.message || json?.error || `请求失败 (${resp.status})`;
      const err = new Error(msg);
      err.code = json?.error?.code || "";
      err.status = resp.status;
      throw err;
    }
    return json.data !== undefined ? json.data : json;
  }

  function isStandalone() {
    const cfg = getConfig() || {};
    return isStandaloneServerUrl(cfg.serverUrl, cfg.authMode);
  }

  function collabCall(path, { method = "GET", body } = {}) {
    return request(normalizeCollabPath(path, { standalone: isStandalone() }), { method, body });
  }

  function getMcpEndpointUrl() {
    const cfg = getConfig() || {};
    const base = normalizeBaseUrl(cfg.serverUrl);
    return `${base}${isStandalone() ? "/api/mcp" : "/client-api/collab/mcp"}`;
  }

  return {
    request,
    collabCall,
    isStandalone,
    getMcpEndpointUrl,
  };
}

module.exports = {
  DEFAULT_SERVER_URL,
  normalizeBaseUrl,
  isStandaloneServerUrl,
  normalizeCollabPath,
  createCollabApiClient,
};
