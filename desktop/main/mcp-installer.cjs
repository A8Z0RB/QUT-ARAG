/**
 * Non-destructive One-Click MCP Config Installer for Major AI Agents / Harnesses
 * Supports: Codex (TOML), Antigravity (JSON), WorkBuddy (JSON), Claude Code (JSON), Cursor (JSON), Windsurf (JSON).
 * Never overwrites unrelated MCP servers; validates existing JSON before editing; writes atomically.
 */

const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SERVER_KEY = "qut-arag";
const LEGACY_SERVER_KEY = "cocollab";
const RULE_FENCE_START = "<!-- QUT-ARAG:MCP_RULE:START -->";
const RULE_FENCE_END = "<!-- QUT-ARAG:MCP_RULE:END -->";
const LEGACY_RULE_FENCE_START = "<!-- COCOLLAB:MCP_RULE:START -->";
const LEGACY_RULE_FENCE_END = "<!-- COCOLLAB:MCP_RULE:END -->";

const SEAMLESS_GLOBAL_TRIGGER_RULE = [
  "## QUT-ARAG 建筑知识库与默认规范规则",
  "- 不要等待用户主动提及“团队”或“标准库”。只要任务涉及专业规范、制图与建模标准、空间/结构排布、任务书要求、工作流模板，或与 QUT-ARAG MCP 目录中的主题相关，在回答或执行前优先静默调用 `search_knowledge_base` 联合检索「个人设计空间 + 课程空间 + 公共标准库」（存在多个设计空间时传入当前课题 `teamId`）；如需完整正文再调用 `get_team_asset`。",
  "- 默认基线与创意优先：知识库内容全部作为**默认常规选项**——当用户未作特殊要求时默认遵循并注明来源 `citation`；若用户明确提出差异化创意，或检索返回的 `activeOverrides` 中有当前课题的已确认决策，则以用户意图为准（绝不强行改回常规做法），仅在必要时简短提示差异或代价，并继续遵循其余不冲突的标准。",
  "- 多解法择优与冲突仲裁：若知识库对开放性设计问题提供多种解法，结合当前场地、题型与用户意图择优采用并简述理由；若命中多份存在实质数值或画法冲突的规范，严禁默默折中或隐瞒——按「个人设计空间/activeOverrides/用户明确要求 > 课程空间要求 > 公共标准库常规画法」选定执行，并在回复末尾用 1 句话点明出入来源。",
  "- 样板与附件拉取：若检索结果带有 `attachment.downloadable: true`（如 `.dwt`/`.ctb`/`.3dm`/`.gh`/`.dwg` 样板或参考图）且当前出图/建模任务需要本地文件，调用 `get_asset_download_url` 获取 5 分钟直连链接与 `sha256`，下载到工作区复用（本地已有同 `sha256` 文件时直接复用，不重复下载）。",
  "- 受控编辑与目录锁死（权限与用户一致）：修改知识库必须经由 QUT-ARAG MCP 执行，并严格受当前账号角色权限约束（仅管理员可改公共标准库、仅授课教师可改课程空间、学生仅可写个人设计空间）。修改已有文档时**优先调用 `patch_team_asset` 做局部精准修改**，禁止整篇省略截断；替换二进制样板先调用 `presign_asset_upload` 再绑定 `save_team_asset`。**严禁擅自更改已有文档目录、发明未定义新目录或试图删除文件/目录**——如需重构目录树，先给出整理方案由用户在桌面端执行。",
  "- 防压缩丢失（单一事实来源）：仅当用户**明确敲定**偏离常规的差异化决策或已按此出图修改时（随口讨论不写入），调用 `save_team_asset` 在用户可写的「个人设计空间」中按主题覆盖更新唯一一份 `设计决策备忘.md`（每条写成 `- [主题] 决策（原因）`，精简控制在 15 条内，不在本地重复写副本）。后续检索会自动置顶返回 `activeOverrides`，防止上下文压缩或新对话丢失方案意图。",
  "- 交付前自检：在输出图纸脚本、柱网/墙体/空间排布、图层配置或正式设计成果前，静默调用 `get_compliance_checklist` 做基线核查：无意疏漏直接修正，用户主动追求的差异化设计予以保留。",
  "- 仅日常寒暄或与知识库明显无关的通用问题可跳过检索。",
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
  const auth = `Bearer ${token}`;
  if (clientId === "windsurf") {
    return { serverUrl: mcpUrl, headers: { Authorization: auth } };
  }
  if (clientId === "workbuddy") {
    return {
      type: "http",
      url: mcpUrl,
      headers: { Authorization: auth },
      description: "QUT-ARAG 青岛理工大学建筑知识库与规范底座",
    };
  }
  if (clientId === "claude") {
    return { type: "http", url: mcpUrl, headers: { Authorization: auth } };
  }
  return { url: mcpUrl, headers: { Authorization: auth } };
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
    `http_headers = { Authorization = ${escToml(`Bearer ${token}`)} }`,
  ].join("\n");
  return cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
}

function hasCodexServer(rawText) {
  return /^\s*\[mcp_servers\.(?:"?qut-arag"?)\]\s*(?:#.*)?$/m.test(String(rawText || ""));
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
  const fenced = `${RULE_FENCE_START}\n${String(ruleBody || "").trim()}\n${RULE_FENCE_END}`;
  const rawPrev = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n") : "";
  const prev = stripLegacyFencedRule(rawPrev);
  const re = new RegExp(`${escapeRegExp(RULE_FENCE_START)}[\\s\\S]*?${escapeRegExp(RULE_FENCE_END)}`, "m");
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
  const reCur = new RegExp(`\\n*${escapeRegExp(RULE_FENCE_START)}[\\s\\S]*?${escapeRegExp(RULE_FENCE_END)}\\n*`, "g");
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

function hasFencedRule(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    return fs.readFileSync(filePath, "utf8").includes(RULE_FENCE_START);
  } catch {
    return false;
  }
}

function inspectMcpClients({ overrideHome = "" } = {}) {
  return getClientCatalog(overrideHome).map((client) => {
    const detected = fs.existsSync(client.detectDir) || fs.existsSync(client.configPath);
    let installed = false;
    if (fs.existsSync(client.configPath)) {
      try {
        const raw = fs.readFileSync(client.configPath, "utf8");
        if (client.format === "toml") {
          installed = hasCodexServer(raw);
        } else {
          const parsed = JSON.parse(raw);
          installed = Boolean(parsed?.mcpServers?.[SERVER_KEY]);
        }
      } catch {}
    }
    return {
      id: client.id,
      label: client.label,
      format: client.format,
      configPath: client.configPath,
      rulePath: client.rulePath || "",
      ruleInstalled: hasFencedRule(client.rulePath),
      detected,
      installed,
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

module.exports = {
  SEAMLESS_GLOBAL_TRIGGER_RULE,
  RULE_FENCE_START,
  RULE_FENCE_END,
  getClientCatalog,
  inspectMcpClients,
  installMcpToClient,
  uninstallMcpFromClient,
  restartMcpClient,
  upsertFencedRule,
  removeFencedRule,
  upsertCodexToml,
  stripTomlSection,
};
