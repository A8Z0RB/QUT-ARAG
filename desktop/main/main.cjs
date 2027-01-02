const { app, BrowserWindow, ipcMain, dialog, shell, screen, Tray, Menu, globalShortcut, nativeImage, clipboard } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DEFAULT_SERVER_URL, normalizeCollabPath, createCollabApiClient } = require("./collab-api.cjs");
const mcpInstaller = require("./mcp-installer.cjs");

const ICON_PATH = path.join(__dirname, "..", "assets", "icon.png");
const WINDOW_WIDTH = 1080;
const WINDOW_HEIGHT = 720;

const GLOBAL_SKILL_TARGETS = [
  { id: "universal", label: "通用 (Codex / Antigravity)", relDir: path.join(".agents", "skills") },
  { id: "workbuddy", label: "WorkBuddy", relDir: path.join(".codebuddy", "skills") },
  { id: "claude", label: "Claude Code", relDir: path.join(".claude", "skills") },
  { id: "cursor", label: "Cursor", relDir: path.join(".cursor", "skills") },
];

let mainWin = null;
let tray = null;
let isQuitting = false;
let pollTimer = null;

function getStatePath() {
  return path.join(app.getPath("userData"), "qut-arag-state.json");
}

function loadAppState() {
  const fallback = {
    serverUrl: DEFAULT_SERVER_URL,
    token: "",
    user: null,
    activeTeamId: "",
    skillTargets: ["universal"],
    pinned: false,
  };
  try {
    const p = getStatePath();
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      const validIds = new Set(GLOBAL_SKILL_TARGETS.map((t) => t.id));
      const targets = Array.isArray(parsed.skillTargets)
        ? parsed.skillTargets.filter((x) => validIds.has(x))
        : [];
      const allowCustom = Boolean(process.env.TEAMSYNC_HEADLESS_TEST);
      return {
        ...fallback,
        serverUrl: allowCustom && parsed.serverUrl ? parsed.serverUrl : DEFAULT_SERVER_URL,
        token: parsed.token || "",
        user: parsed.user || null,
        activeTeamId: parsed.activeTeamId || "",
        skillTargets: targets.length ? targets : fallback.skillTargets,
        pinned: Boolean(parsed.pinned),
      };
    }
  } catch {}
  return fallback;
}

let appState = null;

function saveAppState() {
  if (!appState) return;
  try {
    const p = getStatePath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp.${process.pid}`;
    const toSave = {
      serverUrl: appState.serverUrl,
      token: appState.token,
      user: appState.user,
      activeTeamId: appState.activeTeamId,
      skillTargets: appState.skillTargets,
      pinned: appState.pinned,
    };
    fs.writeFileSync(tmp, JSON.stringify(toSave, null, 2), "utf8");
    fs.renameSync(tmp, p);
  } catch {}
}

function isStandaloneServer() {
  return true;
}

const collabApi = createCollabApiClient({
  getConfig: () => ({
    serverUrl: appState?.serverUrl || DEFAULT_SERVER_URL,
    token: appState?.token || "",
  }),
});

function sanitizeSkillSlug(raw) {
  const clean = String(raw || "skill")
    .trim()
    .replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return clean || "skill";
}

function ensureSkillFrontmatter({ slug, title, description, content, version = 0 }) {
  const body = String(content || "").replace(/\r\n/g, "\n").trim();
  const verLine = version > 0 ? `qut_arag_version: ${Number(version)}` : "";
  if (/^---\n[\s\S]*?\n---/.test(body)) {
    if (!verLine) return body + "\n";
    return (
      body.replace(/^---\n([\s\S]*?)\n---/, (_m, inner) => {
        const cleaned = inner.replace(/^(?:qut_arag_version|cocollab_version):.*\n?/gm, "").trimEnd();
        return `---\n${cleaned}\n${verLine}\n---`;
      }) + "\n"
    );
  }
  const name = String(slug || title || "skill").replace(/[\r\n:"]/g, " ").trim();
  const desc = String(description || title || name).replace(/[\r\n"]/g, " ").trim();
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(desc)}${verLine ? `\n${verLine}` : ""}\n---\n\n${body}\n`;
}

function parseSkillMarkdown(raw, fallbackSlug = "skill") {
  const text = String(raw || "").replace(/\r\n/g, "\n");
  let name = fallbackSlug;
  let description = "";
  let version = 0;
  const fm = text.match(/^---\n([\s\S]*?)\n---/);
  if (fm) {
    const nm = fm[1].match(/^name:\s*(.+)$/m);
    const dm = fm[1].match(/^description:\s*(.+)$/m);
    const vm = fm[1].match(/^(?:qut_arag_version|cocollab_version):\s*(\d+)/m);
    if (nm) name = nm[1].trim().replace(/^["']|["']$/g, "");
    if (dm) description = dm[1].trim().replace(/^["']|["']$/g, "");
    if (vm) version = Number.parseInt(vm[1], 10) || 0;
  }
  const h1 = text.match(/^#\s+(.+)$/m);
  const title = (h1 ? h1[1].trim() : name) || fallbackSlug;
  return { title, description, version, content: text.trim() };
}

function resolveGlobalSkillDir(targetId) {
  const home = process.env.QUT_ARAG_TEST_HOME || process.env.COCOLLAB_TEST_HOME || os.homedir();
  if (targetId === "workbuddy") {
    const wb = path.join(home, ".workbuddy", "skills");
    if (fs.existsSync(path.join(home, ".workbuddy"))) return wb;
  }
  const item = GLOBAL_SKILL_TARGETS.find((t) => t.id === targetId);
  if (!item) return null;
  return path.join(home, item.relDir);
}

function scanGlobalSkills() {
  const found = [];
  const seen = new Set();
  for (const target of GLOBAL_SKILL_TARGETS) {
    const baseDir = resolveGlobalSkillDir(target.id);
    if (!baseDir || !fs.existsSync(baseDir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const mdPath = path.join(baseDir, ent.name, "SKILL.md");
      if (!fs.existsSync(mdPath)) continue;
      try {
        const raw = fs.readFileSync(mdPath, "utf8");
        const parsed = parseSkillMarkdown(raw, ent.name);
        const key = `${target.id}:${ent.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push({
          slug: ent.name,
          title: parsed.title,
          description: parsed.description,
          version: parsed.version || 0,
          content: parsed.content,
          filePath: mdPath,
          targetId: target.id,
          targetLabel: target.label,
        });
      } catch {}
    }
  }
  return found;
}

function guessMimeType(fileName) {
  const ext = path.extname(String(fileName || "")).toLowerCase();
  const map = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".json": "application/json",
    ".csv": "text/csv",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".zip": "application/zip",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return map[ext] || "application/octet-stream";
}

function getWorkAreaForWindow() {
  if (mainWin && !mainWin.isDestroyed()) {
    return screen.getDisplayMatching(mainWin.getBounds()).workArea;
  }
  return screen.getPrimaryDisplay().workArea;
}

function sendWindowState() {
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send("dock:state", {
      pinned: appState.pinned,
      maximized: mainWin.isMaximized(),
    });
  }
}

function showWindow() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (mainWin.isMinimized()) mainWin.restore();
  if (!mainWin.isVisible()) mainWin.show();
  mainWin.focus();
}

function buildTrayIcon() {
  if (fs.existsSync(ICON_PATH)) {
    return nativeImage.createFromPath(ICON_PATH).resize({ width: 16, height: 16 });
  }
  return nativeImage.createEmpty();
}

function setupTray() {
  if (tray) return;
  try {
    tray = new Tray(buildTrayIcon());
    tray.setToolTip("QUT-ARAG · 青岛理工大学建筑知识库");
    const menu = Menu.buildFromTemplate([
      { label: "显示窗口 (Alt+Shift+T)", click: () => showWindow() },
      { type: "separator" },
      {
        label: "退出 QUT-ARAG",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
    tray.on("click", () => {
      if (!mainWin || mainWin.isDestroyed()) return;
      if (!mainWin.isVisible() || mainWin.isMinimized()) showWindow();
      else mainWin.hide();
    });
  } catch {}
}

function apiRequest(apiPath, opts = {}) {
  return collabApi.request(apiPath, opts);
}

function createWindows() {
  const wa = screen.getPrimaryDisplay().workArea;
  const w = Math.min(WINDOW_WIDTH, wa.width - 48);
  const h = Math.min(WINDOW_HEIGHT, Math.max(580, wa.height - 48));
  const x = Math.round(wa.x + (wa.width - w) / 2);
  const y = Math.round(wa.y + (wa.height - h) / 2);

  mainWin = new BrowserWindow({
    x,
    y,
    width: w,
    height: h,
    minWidth: 780,
    minHeight: 560,
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    frame: false,
    resizable: true,
    backgroundColor: "#EFF4F9",
    alwaysOnTop: Boolean(appState.pinned),
    skipTaskbar: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  const rendererUrlPrefix = `file://${path.join(__dirname, "..", "renderer").replace(/\\/g, "/")}`;
  mainWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWin.webContents.on("will-navigate", (ev, targetUrl) => {
    const norm = String(targetUrl || "").replace(/\\/g, "/");
    if (!norm.toLowerCase().startsWith(rendererUrlPrefix.toLowerCase())) {
      ev.preventDefault();
    }
  });

  mainWin.loadFile(path.join(__dirname, "..", "renderer", "dock.html"));
  mainWin.once("ready-to-show", () => {
    mainWin.show();
    sendWindowState();
  });
  mainWin.on("maximize", sendWindowState);
  mainWin.on("unmaximize", sendWindowState);

  mainWin.on("close", (ev) => {
    if (!isQuitting && !process.env.TEAMSYNC_HEADLESS_TEST) {
      ev.preventDefault();
      mainWin.hide();
    }
  });
}

function registerIpc() {
  ipcMain.handle("app:get-state", () => ({
    serverUrl: appState.serverUrl,
    isStandalone: isStandaloneServer(),
    mcpEndpointUrl: collabApi.getMcpEndpointUrl(),
    token: appState.token ? "configured" : "",
    user: appState.user,
    activeTeamId: appState.activeTeamId,
    skillTargets: appState.skillTargets,
    skillTargetCatalog: GLOBAL_SKILL_TARGETS.map((t) => ({
      id: t.id,
      label: t.label,
      dir: resolveGlobalSkillDir(t.id),
    })),
    pinned: appState.pinned,
  }));

  ipcMain.handle("app:set-server-url", (_ev, url) => {
    if (!process.env.TEAMSYNC_HEADLESS_TEST) {
      appState.serverUrl = DEFAULT_SERVER_URL;
      appState.authMode = "cocollab";
      saveAppState();
      return {
        serverUrl: appState.serverUrl,
        isStandalone: false,
        mcpEndpointUrl: collabApi.getMcpEndpointUrl(),
      };
    }
    const clean = String(url || "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\/.+/.test(clean)) throw new Error("请输入以 http:// 或 https:// 开头的服务地址");
    appState.serverUrl = clean;
    appState.authMode = /\/team-api\/?$/i.test(clean) || /^http:\/\/127\.0\.0\.1:/i.test(clean) ? "standalone" : "cocollab";
    saveAppState();
    return {
      serverUrl: appState.serverUrl,
      isStandalone: isStandaloneServer(),
      mcpEndpointUrl: collabApi.getMcpEndpointUrl(),
    };
  });

  ipcMain.handle("app:set-active-team", (_ev, teamId) => {
    appState.activeTeamId = String(teamId || "");
    saveAppState();
    return { activeTeamId: appState.activeTeamId };
  });

  ipcMain.handle("skill:set-targets", (_ev, targets) => {
    const validIds = new Set(GLOBAL_SKILL_TARGETS.map((t) => t.id));
    const clean = Array.isArray(targets) ? targets.filter((t) => validIds.has(t)) : [];
    if (!clean.length) throw new Error("请至少保留一个本机 Agent 目录");
    appState.skillTargets = clean;
    saveAppState();
    return { skillTargets: appState.skillTargets };
  });

  ipcMain.handle("skill:list-local", () => {
    return { skills: scanGlobalSkills() };
  });

  ipcMain.handle("skill:pull", (_ev, { slug, title, description, content, version = 0, targets }) => {
    const targetIds = Array.isArray(targets) && targets.length ? targets : appState.skillTargets || ["universal"];
    const safeSlug = sanitizeSkillSlug(slug || title);
    const md = ensureSkillFrontmatter({ slug: safeSlug, title, description, content, version });
    const written = [];
    for (const tid of targetIds) {
      const baseDir = resolveGlobalSkillDir(tid);
      if (!baseDir) continue;
      const skillDir = path.join(baseDir, safeSlug);
      fs.mkdirSync(skillDir, { recursive: true });
      const fp = path.join(skillDir, "SKILL.md");
      fs.writeFileSync(fp, md, "utf8");
      written.push({ targetId: tid, path: fp });
    }
    return { ok: true, slug: safeSlug, written };
  });

  ipcMain.handle("skill:pull-batch", (_ev, { skills = [], targets }) => {
    const targetIds = Array.isArray(targets) && targets.length ? targets : appState.skillTargets || ["universal"];
    let count = 0;
    const slugs = [];
    for (const item of Array.isArray(skills) ? skills : []) {
      if (!item || (!item.slug && !item.title)) continue;
      const safeSlug = sanitizeSkillSlug(item.slug || item.title);
      const md = ensureSkillFrontmatter({
        slug: safeSlug,
        title: item.title,
        description: item.description,
        content: item.content,
        version: item.version || 0,
      });
      for (const tid of targetIds) {
        const baseDir = resolveGlobalSkillDir(tid);
        if (!baseDir) continue;
        const skillDir = path.join(baseDir, safeSlug);
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(path.join(skillDir, "SKILL.md"), md, "utf8");
      }
      slugs.push(safeSlug);
      count++;
    }
    return { ok: true, count, targetCount: targetIds.length, slugs };
  });

  ipcMain.handle("skill:remove-local", (_ev, { slug, targets }) => {
    const targetIds = Array.isArray(targets) && targets.length ? targets : GLOBAL_SKILL_TARGETS.map((t) => t.id);
    const safeSlug = sanitizeSkillSlug(slug);
    let removed = 0;
    for (const tid of targetIds) {
      const baseDir = resolveGlobalSkillDir(tid);
      if (!baseDir) continue;
      const skillDir = path.join(baseDir, safeSlug);
      if (fs.existsSync(skillDir)) {
        fs.rmSync(skillDir, { recursive: true, force: true });
        removed++;
      }
    }
    return { ok: true, removed };
  });

  ipcMain.handle("skill:pick-file", async () => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: "选择本地 Skill 文件",
      filters: [{ name: "Skill / Markdown", extensions: ["md", "txt"] }],
      properties: ["openFile"],
    });
    if (res.canceled || !res.filePaths?.length) return null;
    const fp = res.filePaths[0];
    const raw = fs.readFileSync(fp, "utf8");
    const baseName = path.basename(fp, path.extname(fp));
    const fallbackSlug = baseName.toLowerCase() === "skill" ? path.basename(path.dirname(fp)) : baseName;
    const parsed = parseSkillMarkdown(raw, fallbackSlug);
    return { fileName: path.basename(fp), ...parsed };
  });

  ipcMain.handle("dock:control", (_ev, action) => {
    if (action === "toggle-maximize") {
      if (mainWin?.isMaximized()) mainWin.unmaximize();
      else mainWin?.maximize();
    } else if (action === "toggle-pin") {
      appState.pinned = !appState.pinned;
      mainWin?.setAlwaysOnTop(Boolean(appState.pinned), "floating");
      saveAppState();
      sendWindowState();
    } else if (action === "minimize") {
      mainWin?.minimize();
    } else if (action === "hide-tray") {
      mainWin?.hide();
    }
    return { ok: true };
  });

  // ---- Standalone QUT-ARAG Auth ----
  ipcMain.handle("auth:config", async () => {
    try {
      return await apiRequest("/api/auth/config");
    } catch {
      return { requireRegisterCode: false, hasAccounts: true };
    }
  });

  ipcMain.handle("auth:login", async (_ev, payload) => {
    const data = await apiRequest("/api/auth/login", { method: "POST", body: payload });
    appState.token = data.token;
    appState.user = data.user;
    saveAppState();
    return data.user;
  });

  ipcMain.handle("auth:register", async (_ev, payload) => {
    const data = await apiRequest("/api/auth/register", { method: "POST", body: payload });
    appState.token = data.token;
    appState.user = data.user;
    saveAppState();
    return data.user;
  });

  ipcMain.handle("auth:change-password", async (_ev, payload) => {
    const data = await apiRequest("/api/auth/change-password", { method: "POST", body: payload });
    if (data?.token) {
      appState.token = data.token;
      saveAppState();
    }
    return { ok: true };
  });

  ipcMain.handle("auth:update-profile", async (_ev, payload) => {
    const data = await apiRequest("/api/auth/profile", { method: "POST", body: payload });
    if (data?.user?.displayName) {
      appState.user = { ...(appState.user || {}), displayName: data.user.displayName };
      saveAppState();
    }
    return data;
  });

  ipcMain.handle("auth:logout", () => {
    appState.token = "";
    appState.user = null;
    appState.activeTeamId = "";
    saveAppState();
    return { ok: true };
  });

  ipcMain.handle("auth:me", async () => {
    if (!appState.token) return null;
    try {
      const data = await apiRequest("/api/me");
      if (data?.user?.displayName) {
        appState.user = { ...(appState.user || {}), displayName: data.user.displayName, uid: data.user.uid };
      }
      return data;
    } catch (err) {
      if (err.status === 401) {
        appState.token = "";
        appState.user = null;
        saveAppState();
        return null;
      }
      throw err;
    }
  });

  ipcMain.handle("auth:tokens-list", () => apiRequest("/api/auth/tokens"));
  ipcMain.handle("auth:tokens-create", (_ev, name) =>
    apiRequest("/api/auth/tokens", { method: "POST", body: { name } })
  );
  ipcMain.handle("auth:tokens-revoke", (_ev, id) =>
    apiRequest(`/api/auth/tokens/${encodeURIComponent(id)}`, { method: "DELETE" })
  );

  async function verifyMcpTokenAlive(mcpUrl, token) {
    const raw = String(token || "").trim();
    if (!raw || !mcpUrl) return false;
    if (process.env.TEAMSYNC_HEADLESS_TEST) {
      return raw.startsWith("qar_pat_");
    }
    try {
      const resp = await fetch(mcpUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${raw}` },
        signal: AbortSignal.timeout(3500),
      });
      if (resp.status === 401 || resp.status === 403) return false;
      return resp.ok ? true : null;
    } catch {
      return null; // network hiccup: do not falsely mark token revoked
    }
  }

  // ---- One-Click MCP Config Import / Uninstall for Local AI Clients ----
  ipcMain.handle("mcp:inspect-clients", async () => {
    const expectedMcpUrl = collabApi.getMcpEndpointUrl();
    const rawClients = mcpInstaller.inspectMcpClients({ expectedMcpUrl });
    const checked = await Promise.all(
      rawClients.map(async (c) => {
        const reasons = [...(c.outdatedReasons || [])];
        if (c.installed && c._rawToken && appState?.token) {
          const alive = await verifyMcpTokenAlive(expectedMcpUrl, c._rawToken);
          if (alive === false && !reasons.includes("访问密钥已失效")) {
            reasons.push("访问密钥已失效");
          }
        }
        const { _rawToken: _drop, ...safeClient } = c;
        return {
          ...safeClient,
          outdated: reasons.length > 0,
          outdatedReasons: reasons,
          outdatedMessage: reasons.length > 0 ? `${safeClient.label} 已过时，需要重新导入重启` : "",
        };
      })
    );
    return { clients: checked, expectedMcpUrl, configVersion: mcpInstaller.MCP_CONFIG_VERSION };
  });

  ipcMain.handle("mcp:install-client", async (_ev, { clientId, token = "", autoRestart = true, forceNewToken = false }) => {
    const mcpUrl = collabApi.getMcpEndpointUrl();
    let rawToken = String(token || "").trim();
    let createdNewToken = false;
    let reusedToken = false;

    // Prefer reusing an existing valid qar_pat_* token so updates do not needlessly rotate user keys
    if (!rawToken && !forceNewToken) {
      const inspected = mcpInstaller.inspectMcpClients({ expectedMcpUrl: mcpUrl });
      const selfClient = inspected.find((c) => c.id === clientId);
      const candidates = [
        selfClient?._rawToken,
        ...inspected.filter((c) => c.id !== clientId).map((c) => c._rawToken),
      ].filter((t) => t && t.startsWith("qar_pat_"));
      for (const cand of candidates) {
        const alive = await verifyMcpTokenAlive(mcpUrl, cand);
        if (alive === true || alive === null) {
          rawToken = cand;
          reusedToken = true;
          break;
        }
      }
    }

    if (!rawToken) {
      const created = await apiRequest("/api/auth/tokens", {
        method: "POST",
        body: { name: `${clientId}-MCP-${new Date().toISOString().slice(5, 10)}` },
      });
      rawToken = created.token;
      createdNewToken = true;
    }
    const res = mcpInstaller.installMcpToClient({ clientId, mcpUrl, token: rawToken });
    let restartResult = { restarted: false, launched: false };
    if (autoRestart) {
      try {
        restartResult = await mcpInstaller.restartMcpClientAsync({ clientId });
      } catch {}
    }
    return {
      ...res,
      token: createdNewToken ? rawToken : "",
      createdNewToken,
      reusedToken,
      restarted: Boolean(restartResult.restarted),
      launched: Boolean(restartResult.launched),
    };
  });

  ipcMain.handle("mcp:restart-client", async (_ev, { clientId }) => {
    return mcpInstaller.restartMcpClientAsync({ clientId });
  });

  ipcMain.handle("mcp:uninstall-client", (_ev, { clientId }) => {
    return mcpInstaller.uninstallMcpFromClient({ clientId });
  });

  // ---- Generic Team / Asset / Storage / RAG API proxy ----
  ipcMain.handle("api:call", (_ev, { path: p, method = "GET", body }) => apiRequest(normalizeCollabPath(p), { method, body }));

  async function runWithConcurrency(items, limit, worker) {
    const list = Array.isArray(items) ? items : [];
    const results = new Array(list.length);
    let nextIdx = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, limit), list.length) }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= list.length) break;
        results[idx] = await worker(list[idx], idx);
      }
    });
    await Promise.all(workers);
    return results;
  }

  async function prepareLocalFilePath({ fp, teamId, hasStorage = false }) {
    const fileName = path.basename(fp);
    const ext = path.extname(fileName).toLowerCase();
    const buf = await fs.promises.readFile(fp);
    const sizeBytes = buf.length;
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const mimeType = guessMimeType(fileName);

    let fileMeta = null;
    let uploadedToByos = false;
    if (hasStorage && teamId) {
      const presign = await apiRequest(normalizeCollabPath(`/client-api/collab/teams/${teamId}/files/presign-upload`), {
        method: "POST",
        body: { fileName, sizeBytes, sha256 },
      });
      if (presign.mode === "webdav_proxy") {
        const putUrl = `${String(appState.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "")}${presign.uploadUrl}`;
        const putResp = await fetch(putUrl, {
          method: "PUT",
          headers: { Authorization: `Bearer ${appState.token}`, "Content-Type": mimeType },
          body: buf,
        });
        if (!putResp.ok) {
          throw new Error(`上传至团队 WebDAV 失败 (HTTP ${putResp.status})`);
        }
      } else if (presign.mode === "webdav") {
        for (const mkUrl of presign.mkcolUrls || []) {
          await fetch(mkUrl, { method: "MKCOL", headers: { Authorization: presign.authHeader } }).catch(() => {});
        }
        const putResp = await fetch(presign.uploadUrl, {
          method: "PUT",
          headers: { Authorization: presign.authHeader, "Content-Type": mimeType },
          body: buf,
        });
        if (!putResp.ok && putResp.status !== 201 && putResp.status !== 204) {
          throw new Error(`上传至团队 WebDAV 失败 (HTTP ${putResp.status})`);
        }
      } else {
        const putResp = await fetch(presign.uploadUrl, {
          method: "PUT",
          body: buf,
        });
        if (!putResp.ok) {
          throw new Error(`上传至团队对象存储失败 (HTTP ${putResp.status})`);
        }
      }
      fileMeta = { fileName: presign.fileName || fileName, sizeBytes, mimeType, sha256, objectKey: presign.objectKey };
      uploadedToByos = true;
    }

    let text = "";
    let chars = 0;
    let parseWarning = "";
    let parsedDesc = "";
    let title = fileName;
    let isSkillFile = false;
    const plainExts = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".csv"]);
    if (plainExts.has(ext)) {
      text = buf.toString("utf8").trim().slice(0, 38000);
      chars = text.length;
      if (ext === ".md" && (fileName.toLowerCase() === "skill.md" || /^---\r?\n[\s\S]*?\bname:/m.test(text))) {
        const baseNameNoExt = fileName.replace(/\.[^.]+$/, "");
        const fallbackSlug = fileName.toLowerCase() === "skill.md" ? path.basename(path.dirname(fp)) : baseNameNoExt;
        const parsed = parseSkillMarkdown(text, fallbackSlug);
        title = parsed.title || baseNameNoExt;
        parsedDesc = parsed.description || "";
        isSkillFile = true;
      }
    } else if (ext === ".docx" || ext === ".pdf") {
      try {
        const parsed = await apiRequest("/api/parse-doc", {
          method: "POST",
          rawBody: buf,
          headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(fileName) },
        });
        text = parsed.text || "";
        chars = parsed.chars || text.length;
      } catch (err) {
        parseWarning = err.message || "文档正文提取失败";
      }
    } else if ((ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp") && sizeBytes <= 4.5 * 1024 * 1024) {
      try {
        const described = await apiRequest("/api/describe-image", {
          method: "POST",
          rawBody: buf,
          headers: { "Content-Type": mimeType || "image/png", "X-File-Name": encodeURIComponent(fileName) },
        });
        text = described.text || "";
        chars = described.chars || text.length;
      } catch (err) {
        parseWarning = err.message || "图片 AI 图注解析失败，已仅保留原图附件";
      }
    }

    return {
      fileName,
      title,
      description: parsedDesc,
      isSkillFile,
      sizeBytes,
      sha256,
      mimeType,
      fileMeta,
      uploadedToByos,
      text,
      chars,
      parseWarning,
    };
  }

  const SKIP_DIR_NAMES = new Set([".git", "node_modules", ".svn", ".hg", "__pycache__", ".idea", ".vscode"]);
  const SKIP_FILE_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
  const MAX_BATCH_UPLOAD_FILES = 40;

  function collectPathsWithFolders(inputPaths, maxFiles = MAX_BATCH_UPLOAD_FILES) {
    const entries = [];
    const seen = new Set();
    const walkDir = (dirPath, rootParent, depth) => {
      if (depth > 6 || entries.length >= maxFiles) return;
      let dirents = [];
      try {
        dirents = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        if (entries.length >= maxFiles) break;
        const name = d.name || "";
        if (!name || name.startsWith(".")) continue;
        const full = path.join(dirPath, name);
        if (d.isDirectory()) {
          if (SKIP_DIR_NAMES.has(name)) continue;
          walkDir(full, rootParent, depth + 1);
        } else if (d.isFile()) {
          if (SKIP_FILE_NAMES.has(name) || seen.has(full)) continue;
          seen.add(full);
          const relFolder = path.relative(rootParent, path.dirname(full)).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
          entries.push({ fp: full, relFolder: relFolder === "." ? "" : relFolder });
        }
      }
    };

    for (const rawPath of Array.isArray(inputPaths) ? inputPaths : []) {
      if (!rawPath || entries.length >= maxFiles) continue;
      let stat;
      try {
        stat = fs.statSync(rawPath);
      } catch {
        continue;
      }
      if (stat.isFile()) {
        const name = path.basename(rawPath);
        if (SKIP_FILE_NAMES.has(name) || seen.has(rawPath)) continue;
        seen.add(rawPath);
        entries.push({ fp: rawPath, relFolder: "" });
      } else if (stat.isDirectory()) {
        walkDir(rawPath, path.dirname(rawPath), 0);
      }
    }
    return entries;
  }

  // ---- Storage-Compute Split: Upload Original File(s) to Team BYOS + Parse Text for Server RAG ----
  ipcMain.handle("file:pick-and-prepare", async (_ev, { teamId, hasStorage = false, multiple = false } = {}) => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: "选择要上传到团队知识库的文件",
      filters: [
        { name: "文档、图纸与样板", extensions: ["pdf", "docx", "md", "txt", "json", "yaml", "yml", "csv", "pptx", "xlsx", "png", "jpg", "jpeg", "webp", "dwt", "dwg", "dxf", "ctb", "stb", "3dm", "gh", "ghx", "skp", "rvt", "rfa", "ifc", "zip"] },
        { name: "所有文件", extensions: ["*"] },
      ],
      properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
    });
    if (res.canceled || !res.filePaths?.length) return null;
    if (!multiple) {
      const item = await prepareLocalFilePath({ fp: res.filePaths[0], teamId, hasStorage });
      return { ...item, relFolder: "" };
    }
    const items = await runWithConcurrency(res.filePaths.slice(0, MAX_BATCH_UPLOAD_FILES), 3, async (fp) => {
      const item = await prepareLocalFilePath({ fp, teamId, hasStorage });
      return { ...item, relFolder: "" };
    });
    return items;
  });

  ipcMain.handle("file:pick-folder-upload", async (_ev, { teamId, hasStorage = false } = {}) => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: "选择要上传的文件夹（保留目录结构）",
      properties: ["openDirectory"],
    });
    if (res.canceled || !res.filePaths?.length) return null;
    const entries = collectPathsWithFolders([res.filePaths[0]], MAX_BATCH_UPLOAD_FILES);
    return runWithConcurrency(entries, 3, async (entry) => {
      const item = await prepareLocalFilePath({ fp: entry.fp, teamId, hasStorage });
      return { ...item, relFolder: entry.relFolder };
    });
  });

  ipcMain.handle("file:prepare-paths", async (_ev, { filePaths = [], teamId, hasStorage = false } = {}) => {
    const entries = collectPathsWithFolders(filePaths, MAX_BATCH_UPLOAD_FILES);
    return runWithConcurrency(entries, 3, async (entry) => {
      const item = await prepareLocalFilePath({ fp: entry.fp, teamId, hasStorage });
      return { ...item, relFolder: entry.relFolder };
    });
  });

  ipcMain.handle("file:download-byos", async (_ev, { teamId, fileMeta }) => {
    if (!teamId || !fileMeta?.objectKey) throw new Error("缺少原件存储信息");
    const saveRes = await dialog.showSaveDialog(mainWin, {
      title: "下载团队原件",
      defaultPath: fileMeta.fileName || "download",
    });
    if (saveRes.canceled || !saveRes.filePath) return { canceled: true };
    const presign = await apiRequest(normalizeCollabPath(`/client-api/collab/teams/${teamId}/files/presign-download`), {
      method: "POST",
      body: { objectKey: fileMeta.objectKey, fileName: fileMeta.fileName },
    });
    let downloadUrl = presign.downloadUrl;
    const headers = {};
    if (presign.mode === "webdav" && presign.authHeader) {
      headers.Authorization = presign.authHeader;
    } else if (presign.mode === "webdav_proxy") {
      downloadUrl = `${String(appState.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "")}${presign.downloadUrl}`;
      headers.Authorization = `Bearer ${appState.token}`;
    }
    const resp = await fetch(downloadUrl, { headers });
    if (!resp.ok) throw new Error(`下载原件失败 (HTTP ${resp.status})`);
    const buf = Buffer.from(await resp.arrayBuffer());
    await fs.promises.writeFile(saveRes.filePath, buf);
    shell.showItemInFolder(saveRes.filePath);
    return { ok: true, filePath: saveRes.filePath };
  });

  ipcMain.handle("asset:save-markdown", async (_ev, { defaultName = "asset.md", content = "" }) => {
    const saveRes = await dialog.showSaveDialog(mainWin, {
      title: "下载保存到本地",
      defaultPath: defaultName,
      filters: [{ name: "Markdown", extensions: ["md", "txt"] }],
    });
    if (saveRes.canceled || !saveRes.filePath) return { canceled: true };
    fs.writeFileSync(saveRes.filePath, String(content || ""), "utf8");
    shell.showItemInFolder(saveRes.filePath);
    return { ok: true, filePath: saveRes.filePath };
  });

  ipcMain.handle("util:copy-text", (_ev, text) => {
    clipboard.writeText(String(text || ""));
    return { ok: true };
  });

  ipcMain.handle("util:open-external", async (_ev, rawUrl) => {
    const clean = String(rawUrl || "").trim();
    let parsed;
    try {
      parsed = new URL(clean);
    } catch {
      throw new Error("链接格式无效");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("仅允许打开 http:// 或 https:// 安全外链");
    }
    await shell.openExternal(parsed.href);
    return { ok: true };
  });
}

app.whenReady().then(() => {
  appState = loadAppState();
  registerIpc();
  createWindows();
  setupTray();

  try {
    globalShortcut.register("Alt+Shift+T", () => {
      if (!mainWin || mainWin.isDestroyed()) return;
      if (!mainWin.isVisible() || mainWin.isMinimized()) showWindow();
      else mainWin.hide();
    });
  } catch {}

  pollTimer = setInterval(() => {
    if (mainWin && !mainWin.isDestroyed() && appState.token && appState.activeTeamId) {
      mainWin.webContents.send("cloud:poll-tick");
    }
  }, 60000);
});

app.on("will-quit", () => {
  clearInterval(pollTimer);
  globalShortcut.unregisterAll();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && (isQuitting || process.env.TEAMSYNC_HEADLESS_TEST)) {
    app.quit();
  }
});
