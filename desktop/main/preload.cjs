const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("teamDock", {
  getState: () => ipcRenderer.invoke("app:get-state"),
  setServerUrl: (url) => ipcRenderer.invoke("app:set-server-url", url),
  setActiveTeam: (teamId) => ipcRenderer.invoke("app:set-active-team", teamId),
  dockControl: (action, arg) => ipcRenderer.invoke("dock:control", action, arg),

  authConfig: () => ipcRenderer.invoke("auth:config"),
  register: (payload) => ipcRenderer.invoke("auth:register", payload),
  login: (payload) => ipcRenderer.invoke("auth:login", payload),
  changePassword: (payload) => ipcRenderer.invoke("auth:change-password", payload),
  updateProfile: (payload) => ipcRenderer.invoke("auth:update-profile", payload),
  logout: () => ipcRenderer.invoke("auth:logout"),
  me: () => ipcRenderer.invoke("auth:me"),
  listTokens: () => ipcRenderer.invoke("auth:tokens-list"),
  createToken: (name) => ipcRenderer.invoke("auth:tokens-create", name),
  revokeToken: (id) => ipcRenderer.invoke("auth:tokens-revoke", id),

  inspectMcpClients: () => ipcRenderer.invoke("mcp:inspect-clients"),
  installMcpClient: (opts) => ipcRenderer.invoke("mcp:install-client", opts),
  uninstallMcpClient: (opts) => ipcRenderer.invoke("mcp:uninstall-client", opts),
  restartMcpClient: (opts) => ipcRenderer.invoke("mcp:restart-client", opts),

  apiCall: (path, method = "GET", body = undefined) => ipcRenderer.invoke("api:call", { path, method, body }),

  // Manual global Skill pull & upload (no auto-sync)
  setSkillTargets: (targets) => ipcRenderer.invoke("skill:set-targets", targets),
  listLocalSkills: () => ipcRenderer.invoke("skill:list-local"),
  pullSkillToLocal: (opts) => ipcRenderer.invoke("skill:pull", opts),
  pullSkillsBatchToLocal: (opts) => ipcRenderer.invoke("skill:pull-batch", opts),
  removeLocalSkill: (opts) => ipcRenderer.invoke("skill:remove-local", opts),
  pickLocalSkillFile: () => ipcRenderer.invoke("skill:pick-file"),

  // Storage-compute split: Team BYOS direct upload/download + server RAG text extraction
  pickAndPrepareFile: (opts) => ipcRenderer.invoke("file:pick-and-prepare", opts),
  pickFolderAndPrepare: (opts) => ipcRenderer.invoke("file:pick-folder-upload", opts),
  prepareFilePaths: (opts) => ipcRenderer.invoke("file:prepare-paths", opts),
  getPathForFile: (file) => {
    try {
      return webUtils && typeof webUtils.getPathForFile === "function" ? webUtils.getPathForFile(file) : file?.path || "";
    } catch {
      return file?.path || "";
    }
  },
  downloadByosFile: (opts) => ipcRenderer.invoke("file:download-byos", opts),
  saveMarkdown: (opts) => ipcRenderer.invoke("asset:save-markdown", opts),

  copyText: (text) => ipcRenderer.invoke("util:copy-text", text),
  openExternal: (url) => ipcRenderer.invoke("util:open-external", url),

  onDockState: (cb) => ipcRenderer.on("dock:state", (_ev, data) => cb(data)),
  onPollTick: (cb) => ipcRenderer.on("cloud:poll-tick", () => cb()),
});
