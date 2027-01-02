/**
 * Non-destructive One-Click MCP Config Installer for Major AI Agents / Harnesses
 * Supports: Codex (TOML), Antigravity (JSON), WorkBuddy (JSON), Claude Code (JSON), Cursor (JSON), Windsurf (JSON).
 * Never overwrites unrelated MCP servers; validates existing JSON before editing; writes atomically.
 */

const { execFile, execFileSync, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const execFileAsync = promisify(execFile);
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SERVER_KEY = "qut-arag";
const LEGACY_SERVER_KEY = "cocollab";
const MCP_CONFIG_VERSION = "2027.01.02";
const RULE_FENCE_START = "<!-- QUT-ARAG:MCP_RULE:START -->";
const RULE_VER_PREFIX = "<!-- QUT-ARAG:RULE_VER:";
const RULE_VER_RE = /<!-- QUT-ARAG:RULE_VER:([0-9.]+)\s*-->/;
const RULE_FENCE_END = "<!-- QUT-ARAG:MCP_RULE:END -->";
const LEGACY_RULE_FENCE_START = "<!-- COCOLLAB:MCP_RULE:START -->";
const LEGACY_RULE_FENCE_END = "<!-- COCOLLAB:MCP_RULE:END -->";

const SEAMLESS_GLOBAL_TRIGGER_RULE = [
  "## QUT-ARAG 建筑知识库与本地工作流规则",
  "- 确认门禁（零误判、零污染非建筑项目）：",
  "  1) 若当前项目根目录已有 `设计决策备忘.md`（或已声明青理工建筑课题的 `AGENTS.md`），视为已确认建筑项目，直接静默执行本规则，不再重复询问。",
  "  2) 若根目录尚无上述文件：对普通编程、其他学科或日常寒暄完全静默跳过；若出现**疑似建筑学项目/对话**（方案设计、CAD/Rhino/Grasshopper 建模与制图、空间/家具排布、建筑规范、展板排版等），**严禁擅自建文件或改目录**——先正常回答问题（可只读调用 `search_knowledge_base` 查规范），并在**回复末尾用一句话确认**：「请问此对话/项目是否为青岛理工大学建筑学相关项目？如果是，回复“是”我将为你整理本地工作区并建立设计决策备忘。」若用户回答“不是”，本会话不再追问。",
  "- 极简本地工作区重建（仅在用户回复“是”后执行，拒绝冗长文档膨胀）：先给出简短整理方案（不擅自移动已有 `.dwg`/`.3dm` 防外参断链），经确认后仅建「2 份极简 Markdown + 按需目录」：",
  "  1) `AGENTS.md`（≤ 25 行极薄跨客户端入口）：声明青理工建筑课题、目录分工、先读 `设计决策备忘.md` 再查 QUT-ARAG 公共标准库、出图必做实证验收。",
  "  2) `设计决策备忘.md`（唯一活状态文档，控制在 1 页内，按节覆盖更新不写流水账）：① 课题硬指标与当前主文件版本；② 已敲定方案前提（≤ 15 条，严禁 AI 擅改）；③ 最近 1–2 轮评图与修改要点。",
  "  3) 按需目录：`00_任务书与场地/`（只读原始输入）、`01_模型与图纸/`（递增版本另存不覆盖原稿）、`02_排版与成果/`（展板与终稿）、`03_学院样板/`（仅在拉取 `.dwt`/`.ctb`/`.3dm` 等学院样板时创建，按 `sha256` 复用）。",
  "- 零门槛运行（无需云端个人空间）：学生仅凭只读的云端「公共标准库」+ 本地工作区即可完整运行全流程。**不要要求学生开云端个人空间，也绝不把个人方案写入公共标准库**；若尚未打开具体建筑目录，先在本轮记住并在打开目录后再落盘。",
  "- 改图先对齐与冲突仲裁：接到模糊修改指令时，先对照 `设计决策备忘.md` 确认哪些硬前提不可动再动手。仲裁优先级严格遵循：**本地 `<项目>/设计决策备忘.md` / 用户本轮明确要求 > （若有）云端课程或小组空间及 `activeOverrides` > 云端公共标准库常规做法**；未作特殊要求时默认遵循知识库并注明来源 `citation`。",
  "- 出图必实证验收（Prove-It-Works）：输出建筑建模、CAD 绘图脚本、空间排布或展板成果前，**严禁仅凭“脚本已生成”口头宣告完成**；必须先核对本地 `设计决策备忘.md`、静默调用 `get_compliance_checklist` 做基线核查，并导出预览图或核查图层线宽/净距输出实证（无意疏漏直接修正，学生确认的创意予以保留）。",
  "- 云端受控编辑：仅在用户明确要求更新云端共享资料时经由 MCP 修改，严格受账号角色权限约束（仅管理员改公共标准库、仅教师改课程空间、学生仅写可选自建/小组空间），优先调用 `patch_team_asset` 局部补丁，严禁擅自更改云端目录树或删除文件。",
  "- 配置过时提醒：若调用 QUT-ARAG MCP 出现 401/认证失效/连接失败，或工具返回 `mcpUpdateNotice` 提示地址/密钥/规则已过时，请在回复末尾提醒用户：打开「QUT-ARAG 桌面端 → MCP 接入」，对当前 AI 客户端点击「重新导入重启」即可自动更新恢复。",
].join("\n");

function getHomeDir(overrideHome = "") {
  return overrideHome || process.env.QUT_ARAG_TEST_HOME || process.env.COCOLLAB_TEST_HOME || os.homedir();
}

function getClientCatalog(overrideHome = "") {
  const home = getHomeDir(overrideHome);
  return [
    {
      id: "codex",
      label: "Codex",
      format: "toml",
      detectDir: path.join(home, ".codex"),
      configPath: path.join(home, ".codex", "config.toml"),
      rulePath: path.join(home, ".codex", "AGENTS.md"),
    },
    {
      id: "antigravity",
      label: "Antigravity",
      format: "json",
      detectDir: path.join(home, ".gemini"),
      configPath: path.join(home, ".gemini", "config", "mcp_config.json"),
      rulePath: path.join(home, ".gemini", "config", "GEMINI.md"),
    },
    {
      id: "workbuddy",
      label: "WorkBuddy",
      format: "json",
      detectDir: path.join(home, ".workbuddy"),
      configPath: path.join(home, ".workbuddy", ".mcp.json"),
      rulePath: path.join(home, ".workbuddy", "USER.md"),
    },
    {
      id: "claude",
      label: "Claude Code",
      format: "json",
      detectDir: path.join(home, ".claude"),
      configPath: path.join(home, ".claude.json"),
      rulePath: path.join(home, ".claude", "CLAUDE.md"),
    },
    {
      id: "cursor",
      label: "Cursor",
      format: "json",
      detectDir: path.join(home, ".cursor"),
      configPath: path.join(home, ".cursor", "mcp.json"),
      rulePath: "",
    },
    {
      id: "windsurf",
      label: "Windsurf",
      format: "json",
      detectDir: path.join(home, ".codeium", "windsurf"),
      configPath: path.join(home, ".codeium", "windsurf", "mcp_config.json"),
      rulePath: path.join(home, ".codeium", "windsurf", "memories", "global_rules.md"),
    },
  ];
}

function buildJsonServerEntry(clientId, mcpUrl, token) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "X-QUT-ARAG-Client-Ver": MCP_CONFIG_VERSION,
  };
  if (clientId === "windsurf") {
    return { serverUrl: mcpUrl, headers };
  }
  if (clientId === "workbuddy") {
    return {
      type: "http",
      url: mcpUrl,
      headers,
      description: "QUT-ARAG 青岛理工大学建筑知识库与规范底座",
    };
  }
  if (clientId === "claude") {
    return { type: "http", url: mcpUrl, headers };
  }
  return { url: mcpUrl, headers };
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    const bakPath = `${filePath}.qut-arag.bak`;
    if (!fs.existsSync(bakPath)) {
      try { fs.copyFileSync(filePath, bakPath); } catch {}
    }
  }
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function stripTomlSection(rawText, sectionPrefix) {
  const lines = String(rawText || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let skipping = false;
  const headerRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
  for (const line of lines) {
    const m = line.match(headerRe);
    if (m) {
      const sec = m[1].trim();
      skipping = sec === sectionPrefix || sec.startsWith(`${sectionPrefix}.`);
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

function upsertCodexToml(rawText, mcpUrl, token) {
  let cleaned = stripTomlSection(rawText, `mcp_servers.${SERVER_KEY}`);
  cleaned = stripTomlSection(cleaned, `mcp_servers."${SERVER_KEY}"`);
  cleaned = stripTomlSection(cleaned, `mcp_servers.${LEGACY_SERVER_KEY}`);
  const escToml = (s) => JSON.stringify(String(s || ""));
  const block = [
    `[mcp_servers.${SERVER_KEY}]`,
    `url = ${escToml(mcpUrl)}`,
    `http_headers = { Authorization = ${escToml(`Bearer ${token}`)}, "X-QUT-ARAG-Client-Ver" = ${escToml(MCP_CONFIG_VERSION)} }`,
  ].join("\n");
  return cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
}

function hasCodexServer(rawText) {
  return /^\s*\[mcp_servers\.(?:"?qut-arag"?)\]\s*(?:#.*)?$/m.test(String(rawText || ""));
}

function extractTomlSectionBody(rawText, sectionName) {
  const lines = String(rawText || "").replace(/\r\n/g, "\n").split("\n");
  const headerRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
  let active = false;
  const out = [];
  for (const line of lines) {
    const m = line.match(headerRe);
    if (m) {
      const sec = m[1].trim();
      active = sec === sectionName || sec === sectionName.replace(/\.([^.]+)$/, '."$1"');
      continue;
    }
    if (active) out.push(line);
  }
  return out.join("\n");
}

function parseCodexEntry(rawText) {
  const hasCur = hasCodexServer(rawText);
  const hasLegacy = /^\s*\[mcp_servers\.(?:"?cocollab"?)\]\s*(?:#.*)?$/m.test(String(rawText || ""));
  if (!hasCur && !hasLegacy) return { installed: false, legacyInstalled: false, url: "", token: "", clientVer: "" };
  const body = extractTomlSectionBody(rawText, hasCur ? `mcp_servers.${SERVER_KEY}` : `mcp_servers.${LEGACY_SERVER_KEY}`);
  const urlM = body.match(/^\s*url\s*=\s*"([^"]+)"/m);
  const authM = body.match(/Authorization\s*=\s*"Bearer\s+([^"]+)"/i);
  const verM = body.match(/"?X-QUT-ARAG-Client-Ver"?\s*=\s*"([^"]+)"/i);
  return {
    installed: hasCur,
    legacyInstalled: hasLegacy,
    url: urlM ? urlM[1].trim() : "",
    token: authM ? authM[1].trim() : "",
    clientVer: verM ? verM[1].trim() : "",
  };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripLegacyFencedRule(text) {
  const re = new RegExp(`\\n*${escapeRegExp(LEGACY_RULE_FENCE_START)}[\\s\\S]*?${escapeRegExp(LEGACY_RULE_FENCE_END)}\\n*`, "g");
  return String(text || "").replace(re, "\n\n").replace(/^\n+|\n+$/g, "");
}

function upsertFencedRule(filePath, ruleBody = SEAMLESS_GLOBAL_TRIGGER_RULE) {
  if (!filePath) return false;
  const fenced = `${RULE_FENCE_START}\n${RULE_VER_PREFIX}${MCP_CONFIG_VERSION} -->\n${String(ruleBody || "").trim()}\n${RULE_FENCE_END}`;
  const rawPrev = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n") : "";
  const prev = stripLegacyFencedRule(rawPrev);
  const re = new RegExp(`<!-- QUT-ARAG:MCP_RULE:START(?:\\s+v=[0-9.]+)?\\s*-->[\\s\\S]*?${escapeRegExp(RULE_FENCE_END)}`, "m");
  let next;
  if (re.test(prev)) {
    next = prev.replace(re, fenced);
  } else {
    const trimmed = prev.trimEnd();
    next = trimmed ? `${trimmed}\n\n${fenced}\n` : `${fenced}\n`;
  }
  writeFileAtomic(filePath, next);
  return true;
}

function removeFencedRule(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  const prev = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  const reCur = new RegExp(`\\n*<!-- QUT-ARAG:MCP_RULE:START(?:\\s+v=[0-9.]+)?\\s*-->[\\s\\S]*?${escapeRegExp(RULE_FENCE_END)}\\n*`, "g");
  const reOld = new RegExp(`\\n*${escapeRegExp(LEGACY_RULE_FENCE_START)}[\\s\\S]*?${escapeRegExp(LEGACY_RULE_FENCE_END)}\\n*`, "g");
  if (!reCur.test(prev) && !reOld.test(prev)) return false;
  const next = prev.replace(reCur, "\n\n").replace(reOld, "\n\n").replace(/^\n+|\n+$/g, "");
  if (!next) {
    try { fs.unlinkSync(filePath); } catch {}
  } else {
    writeFileAtomic(filePath, next + "\n");
  }
  return true;
}

function readFencedRuleInfo(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return { installed: false, legacy: false, version: "" };
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (raw.includes(RULE_FENCE_START) || /<!-- QUT-ARAG:MCP_RULE:START\s+v=[0-9.]+\s*-->/.test(raw)) {
      const vm = raw.match(RULE_VER_RE);
      return { installed: true, legacy: false, version: vm ? vm[1] : "legacy" };
    }
    if (raw.includes(LEGACY_RULE_FENCE_START)) return { installed: false, legacy: true, version: "legacy" };
  } catch {}
  return { installed: false, legacy: false, version: "" };
}

function hasFencedRule(filePath) {
  return readFencedRuleInfo(filePath).installed;
}

function normalizeUrlForCompare(u) {
  return String(u || "").trim().replace(/\/+$/, "").toLowerCase();
}

function inspectMcpClients({ overrideHome = "", expectedMcpUrl = "" } = {}) {
  const normExpected = normalizeUrlForCompare(expectedMcpUrl);
  return getClientCatalog(overrideHome).map((client) => {
    const detected = fs.existsSync(client.detectDir) || fs.existsSync(client.configPath);
    let installed = false;
    let legacyInstalled = false;
    let configuredUrl = "";
    let token = "";
    let clientVer = "";

    if (fs.existsSync(client.configPath)) {
      try {
        const raw = fs.readFileSync(client.configPath, "utf8");
        if (client.format === "toml") {
          const info = parseCodexEntry(raw);
          installed = info.installed;
          legacyInstalled = info.legacyInstalled;
          configuredUrl = info.url;
          token = info.token;
          clientVer = info.clientVer;
        } else {
          const parsed = JSON.parse(raw);
          const curEntry = parsed?.mcpServers?.[SERVER_KEY];
          const oldEntry = parsed?.mcpServers?.[LEGACY_SERVER_KEY];
          installed = Boolean(curEntry);
          legacyInstalled = Boolean(oldEntry);
          const entry = curEntry || oldEntry;
          if (entry && typeof entry === "object") {
            configuredUrl = String(entry.url || entry.serverUrl || "").trim();
            const authHeader = String(entry.headers?.Authorization || entry.headers?.authorization || "").trim();
            const bm = authHeader.match(/^Bearer\s+(\S+)$/i);
            token = bm ? bm[1].trim() : "";
            clientVer = String(entry.headers?.["X-QUT-ARAG-Client-Ver"] || entry.headers?.["x-qut-arag-client-ver"] || "").trim();
          }
        }
      } catch {}
    }

    const ruleInfo = readFencedRuleInfo(client.rulePath);
    const outdatedReasons = [];
    if (!installed && legacyInstalled) {
      outdatedReasons.push("仍为旧版 Cocollab 配置");
    } else if (installed) {
      if (normExpected && configuredUrl && normalizeUrlForCompare(configuredUrl) !== normExpected) {
        outdatedReasons.push("MCP 地址已变更");
      }
      if (!token) {
        outdatedReasons.push("缺少访问密钥");
      } else if (token.startsWith("th_pat_")) {
        outdatedReasons.push("访问密钥为旧版格式");
      }
      if (client.rulePath && (!ruleInfo.installed || ruleInfo.version !== MCP_CONFIG_VERSION)) {
        outdatedReasons.push("本地触发规则已更新");
      } else if (clientVer && clientVer < MCP_CONFIG_VERSION) {
        outdatedReasons.push("配置版本已更新");
      }
    }

    return {
      id: client.id,
      label: client.label,
      format: client.format,
      configPath: client.configPath,
      rulePath: client.rulePath || "",
      ruleInstalled: ruleInfo.installed,
      ruleVersion: ruleInfo.version,
      configuredUrl,
      hasToken: Boolean(token),
      tokenPrefix: token ? token.slice(0, 14) + "…" : "",
      _rawToken: token,
      clientVer,
      detected,
      installed,
      legacyInstalled,
      outdated: outdatedReasons.length > 0,
      outdatedReasons,
    };
  });
}

function installMcpToClient({ clientId, mcpUrl, token, injectRule = true, overrideHome = "" }) {
  const client = getClientCatalog(overrideHome).find((c) => c.id === clientId);
  if (!client) throw new Error(`不支持的客户端：${clientId}`);
  if (!mcpUrl || !token) throw new Error("缺少 MCP 服务地址或访问令牌");

  if (client.format === "toml") {
    const prev = fs.existsSync(client.configPath) ? fs.readFileSync(client.configPath, "utf8") : "";
    const next = upsertCodexToml(prev, mcpUrl, token);
    writeFileAtomic(client.configPath, next);
    const ruleInstalled = injectRule && client.rulePath ? upsertFencedRule(client.rulePath) : false;
    return { ok: true, clientId: client.id, label: client.label, configPath: client.configPath, rulePath: client.rulePath || "", ruleInstalled };
  }

  let data = {};
  if (fs.existsSync(client.configPath)) {
    const raw = fs.readFileSync(client.configPath, "utf8").trim();
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        throw new Error(`${client.label} 现有配置文件不是有效 JSON，为避免覆盖请先手动修复：${client.configPath}`);
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error(`${client.label} 配置文件格式异常：${client.configPath}`);
      }
    }
  }
  if (!data.mcpServers || typeof data.mcpServers !== "object" || Array.isArray(data.mcpServers)) {
    data.mcpServers = {};
  }
  delete data.mcpServers[LEGACY_SERVER_KEY];
  data.mcpServers[SERVER_KEY] = buildJsonServerEntry(client.id, mcpUrl, token);
  writeFileAtomic(client.configPath, JSON.stringify(data, null, 2) + "\n");
  const ruleInstalled = injectRule && client.rulePath ? upsertFencedRule(client.rulePath) : false;
  return { ok: true, clientId: client.id, label: client.label, configPath: client.configPath, rulePath: client.rulePath || "", ruleInstalled };
}

function uninstallMcpFromClient({ clientId, overrideHome = "" }) {
  const client = getClientCatalog(overrideHome).find((c) => c.id === clientId);
  if (!client) throw new Error(`不支持的客户端：${clientId}`);
  const ruleRemoved = client.rulePath ? removeFencedRule(client.rulePath) : false;
  if (!fs.existsSync(client.configPath)) return { ok: true, removed: false, ruleRemoved };

  if (client.format === "toml") {
    const prev = fs.readFileSync(client.configPath, "utf8");
    const hasOld = /^\s*\[mcp_servers\.cocollab\]\s*(?:#.*)?$/m.test(prev);
    if (!hasCodexServer(prev) && !hasOld) return { ok: true, removed: false, ruleRemoved };
    let next = stripTomlSection(prev, `mcp_servers.${SERVER_KEY}`);
    next = stripTomlSection(next, `mcp_servers."${SERVER_KEY}"`);
    next = stripTomlSection(next, `mcp_servers.${LEGACY_SERVER_KEY}`);
    writeFileAtomic(client.configPath, next ? next + "\n" : "");
    return { ok: true, removed: true, ruleRemoved, configPath: client.configPath };
  }

  const raw = fs.readFileSync(client.configPath, "utf8").trim();
  if (!raw) return { ok: true, removed: false, ruleRemoved };
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${client.label} 配置文件不是有效 JSON，无法自动移除`);
  }
  const existed = Boolean(data?.mcpServers?.[SERVER_KEY] || data?.mcpServers?.[LEGACY_SERVER_KEY]);
  if (!existed) return { ok: true, removed: false, ruleRemoved };
  delete data.mcpServers[SERVER_KEY];
  delete data.mcpServers[LEGACY_SERVER_KEY];
  writeFileAtomic(client.configPath, JSON.stringify(data, null, 2) + "\n");
  return { ok: true, removed: true, ruleRemoved, configPath: client.configPath };
}

function getWindowsClientLaunchSpec(clientId) {
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const progFiles = process.env.ProgramFiles || "C:\\Program Files";
  const specs = {
    codex: {
      label: "Codex",
      processNames: ["Codex"],
      exeCandidates: [path.join(localApp, "Programs", "Codex", "Codex.exe")],
      appNameMatch: "^Codex$",
      appxPackageName: "OpenAI.Codex",
    },
    antigravity: {
      label: "Antigravity",
      processNames: ["Antigravity"],
      exeCandidates: [path.join(localApp, "Programs", "antigravity", "Antigravity.exe")],
      appNameMatch: "^Antigravity$",
      startAppId: "electron.app.Antigravity",
    },
    workbuddy: {
      label: "WorkBuddy",
      processNames: ["WorkBuddy", "CodeBuddy"],
      exeCandidates: [
        path.join(localApp, "Programs", "WorkBuddy", "WorkBuddy.exe"),
        path.join(localApp, "Programs", "workbuddy", "WorkBuddy.exe"),
        path.join(progFiles, "WorkBuddy", "WorkBuddy.exe"),
      ],
      appNameMatch: "^WorkBuddy$|^CodeBuddy$",
    },
    claude: {
      label: "Claude Code",
      processNames: ["Claude"],
      exeCandidates: [
        path.join(localApp, "AnthropicClaude", "Claude.exe"),
        path.join(localApp, "Programs", "Claude", "Claude.exe"),
      ],
      appNameMatch: "^Claude$",
    },
    cursor: {
      label: "Cursor",
      processNames: ["Cursor"],
      exeCandidates: [path.join(localApp, "Programs", "cursor", "Cursor.exe")],
      appNameMatch: "^Cursor$",
      startAppId: "Anysphere.Cursor",
    },
    windsurf: {
      label: "Windsurf",
      processNames: ["Windsurf"],
      exeCandidates: [path.join(localApp, "Programs", "windsurf", "Windsurf.exe")],
      appNameMatch: "^Windsurf$",
    },
  };
  return specs[clientId] || null;
}

function getMacClientAppName(clientId) {
  const map = {
    codex: "Codex",
    antigravity: "Antigravity",
    workbuddy: "WorkBuddy",
    claude: "Claude",
    cursor: "Cursor",
    windsurf: "Windsurf",
  };
  return map[clientId] || "";
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
}

function restartMcpClient({ clientId, dryRun = false } = {}) {
  const client = getClientCatalog().find((c) => c.id === clientId);
  if (!client) throw new Error(`不支持的客户端：${clientId}`);

  if (dryRun || process.env.TEAMSYNC_HEADLESS_TEST) {
    return { ok: true, clientId: client.id, label: client.label, restarted: true, launched: true, mocked: true };
  }

  if (process.platform === "darwin") {
    const appName = getMacClientAppName(clientId);
    if (!appName) return { ok: true, clientId, label: client.label, restarted: false, launched: false };
    try { execFileSync("osascript", ["-e", `tell application "${appName}" to quit`], { timeout: 4000, stdio: "ignore" }); } catch {}
    sleepSync(800);
    try {
      const child = spawn("open", ["-a", appName], { detached: true, stdio: "ignore" });
      child.unref();
      return { ok: true, clientId, label: client.label, restarted: true, launched: true };
    } catch {
      return { ok: true, clientId, label: client.label, restarted: false, launched: false };
    }
  }

  if (process.platform !== "win32") {
    return { ok: true, clientId, label: client.label, restarted: false, launched: false };
  }

  const spec = getWindowsClientLaunchSpec(clientId);
  if (!spec) return { ok: true, clientId, label: client.label, restarted: false, launched: false };

  const namesJson = JSON.stringify(spec.processNames);
  const psInspect = `
    $names = '${namesJson.replace(/'/g, "''")}' | ConvertFrom-Json
    $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.ProcessName }
    $paths = @($procs | Where-Object { $_.Path } | Select-Object -ExpandProperty Path -Unique)
    $startId = ''
    ${spec.appNameMatch ? `$sa = Get-StartApps -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '${spec.appNameMatch}' } | Select-Object -First 1; if ($sa) { $startId = $sa.AppID }` : ""}
    ${spec.appxPackageName ? `if (-not $startId) { $pkg = Get-AppxPackage -Name '${spec.appxPackageName}' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($pkg) { $startId = $pkg.PackageFamilyName + '!App' } }` : ""}
    [PSCustomObject]@{ running = ($procs.Count -gt 0); paths = $paths; startId = $startId } | ConvertTo-Json -Compress
  `;

  let info = { running: false, paths: [], startId: "" };
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psInspect], {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
    }).trim();
    if (out) {
      const parsed = JSON.parse(out);
      info.running = Boolean(parsed.running);
      info.paths = Array.isArray(parsed.paths) ? parsed.paths : parsed.paths ? [parsed.paths] : [];
      info.startId = String(parsed.startId || "");
    }
  } catch {}

  // Pick a launchable non-WindowsApps GUI exe if available
  const runningGuiExe = info.paths.find(
    (p) => p && fs.existsSync(p) && !/\\WindowsApps\\/i.test(p) && !/sandbox|helper|crashpad/i.test(path.basename(p))
  );
  const fallbackExe = (spec.exeCandidates || []).find((p) => p && fs.existsSync(p));
  const launchExe = runningGuiExe || fallbackExe || "";
  const launchAppId = info.startId || spec.startAppId || "";

  // If running, close gracefully then force-stop remaining instances
  if (info.running) {
    const psStop = `
      $names = '${namesJson.replace(/'/g, "''")}' | ConvertFrom-Json
      $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.ProcessName }
      foreach ($p in $procs) { try { $null = $p.CloseMainWindow() } catch {} }
      Start-Sleep -Milliseconds 700
      Get-Process -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.ProcessName } | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 500
    `;
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psStop], {
        timeout: 8000,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {}
  }

  // Relaunch (or launch if installed)
  if (launchExe) {
    try {
      const child = spawn(launchExe, [], { detached: true, stdio: "ignore", windowsHide: false });
      child.unref();
      return { ok: true, clientId, label: client.label, restarted: info.running, launched: true, method: "exe" };
    } catch {}
  }

  if (launchAppId && (info.running || info.startId)) {
    try {
      const child = spawn("explorer.exe", [`shell:AppsFolder\\${launchAppId}`], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      child.unref();
      return { ok: true, clientId, label: client.label, restarted: info.running, launched: true, method: "appx" };
    } catch {}
  }

  return { ok: true, clientId, label: client.label, restarted: false, launched: false };
}

async function restartMcpClientAsync({ clientId, dryRun = false } = {}) {
  const client = getClientCatalog().find((c) => c.id === clientId);
  if (!client) throw new Error(`不支持的客户端：${clientId}`);

  if (dryRun || process.env.TEAMSYNC_HEADLESS_TEST) {
    return { ok: true, clientId: client.id, label: client.label, restarted: true, launched: true, mocked: true };
  }

  if (process.platform === "darwin") {
    const appName = getMacClientAppName(clientId);
    if (!appName) return { ok: true, clientId, label: client.label, restarted: false, launched: false };
    try { await execFileAsync("osascript", ["-e", `tell application "${appName}" to quit`], { timeout: 4000 }); } catch {}
    await new Promise((r) => setTimeout(r, 800));
    try {
      const child = spawn("open", ["-a", appName], { detached: true, stdio: "ignore" });
      child.unref();
      return { ok: true, clientId, label: client.label, restarted: true, launched: true };
    } catch {
      return { ok: true, clientId, label: client.label, restarted: false, launched: false };
    }
  }

  if (process.platform !== "win32") {
    return { ok: true, clientId, label: client.label, restarted: false, launched: false };
  }

  const spec = getWindowsClientLaunchSpec(clientId);
  if (!spec) return { ok: true, clientId, label: client.label, restarted: false, launched: false };

  const namesJson = JSON.stringify(spec.processNames);
  const psInspect = `
    $names = '${namesJson.replace(/'/g, "''")}' | ConvertFrom-Json
    $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.ProcessName }
    $paths = @($procs | Where-Object { $_.Path } | Select-Object -ExpandProperty Path -Unique)
    $startId = ''
    ${spec.appNameMatch ? `$sa = Get-StartApps -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '${spec.appNameMatch}' } | Select-Object -First 1; if ($sa) { $startId = $sa.AppID }` : ""}
    ${spec.appxPackageName ? `if (-not $startId) { $pkg = Get-AppxPackage -Name '${spec.appxPackageName}' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($pkg) { $startId = $pkg.PackageFamilyName + '!App' } }` : ""}
    [PSCustomObject]@{ running = ($procs.Count -gt 0); paths = $paths; startId = $startId } | ConvertTo-Json -Compress
  `;

  let info = { running: false, paths: [], startId: "" };
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psInspect], {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
    });
    const out = String(stdout || "").trim();
    if (out) {
      const parsed = JSON.parse(out);
      info.running = Boolean(parsed.running);
      info.paths = Array.isArray(parsed.paths) ? parsed.paths : parsed.paths ? [parsed.paths] : [];
      info.startId = String(parsed.startId || "");
    }
  } catch {}

  const runningGuiExe = info.paths.find(
    (p) => p && fs.existsSync(p) && !/\\WindowsApps\\/i.test(p) && !/sandbox|helper|crashpad/i.test(path.basename(p))
  );
  const fallbackExe = (spec.exeCandidates || []).find((p) => p && fs.existsSync(p));
  const launchExe = runningGuiExe || fallbackExe || "";
  const launchAppId = info.startId || spec.startAppId || "";

  if (info.running) {
    const psStop = `
      $names = '${namesJson.replace(/'/g, "''")}' | ConvertFrom-Json
      $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.ProcessName }
      foreach ($p in $procs) { try { $null = $p.CloseMainWindow() } catch {} }
      Start-Sleep -Milliseconds 650
      Get-Process -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.ProcessName } | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 400
    `;
    try {
      await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psStop], {
        timeout: 8000,
        windowsHide: true,
      });
    } catch {}
  }

  if (launchExe) {
    try {
      const child = spawn(launchExe, [], { detached: true, stdio: "ignore", windowsHide: false });
      child.unref();
      return { ok: true, clientId, label: client.label, restarted: info.running, launched: true, method: "exe" };
    } catch {}
  }

  if (launchAppId && (info.running || info.startId)) {
    try {
      const child = spawn("explorer.exe", [`shell:AppsFolder\\${launchAppId}`], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      child.unref();
      return { ok: true, clientId, label: client.label, restarted: info.running, launched: true, method: "appx" };
    } catch {}
  }

  return { ok: true, clientId, label: client.label, restarted: false, launched: false };
}

module.exports = {
  SEAMLESS_GLOBAL_TRIGGER_RULE,
  MCP_CONFIG_VERSION,
  RULE_FENCE_START,
  RULE_FENCE_END,
  getClientCatalog,
  inspectMcpClients,
  installMcpToClient,
  uninstallMcpFromClient,
  restartMcpClient,
  restartMcpClientAsync,
  upsertFencedRule,
  removeFencedRule,
  upsertCodexToml,
  stripTomlSection,
};
