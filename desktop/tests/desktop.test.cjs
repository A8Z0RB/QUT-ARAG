const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createCollabApiClient, DEFAULT_SERVER_URL } = require("../main/collab-api.cjs");
const mcpInstaller = require("../main/mcp-installer.cjs");

test("shared collab-api builds unified Cocollab MCP endpoints without zip export", () => {
  const unified = createCollabApiClient({ getConfig: () => ({ serverUrl: DEFAULT_SERVER_URL, token: "sk-fauto1-x" }) });
  assert.equal(unified.isStandalone(), false);
  assert.equal(unified.getMcpEndpointUrl(), "https://api.cocollab.top/client-api/collab/mcp");
  assert.equal("getExportZipUrl" in unified, false);

  const standalone = createCollabApiClient({ getConfig: () => ({ serverUrl: "http://127.0.0.1:8795", authMode: "standalone" }) });
  assert.equal(standalone.isStandalone(), true);
  assert.equal(standalone.getMcpEndpointUrl(), "http://127.0.0.1:8795/api/mcp");
});

test("Sidebar is branchless storage-compute split with manual Skill pull/upload and zero auto-sync", () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, "..", "main", "main.cjs"), "utf8");
  const preloadSrc = fs.readFileSync(path.join(__dirname, "..", "main", "preload.cjs"), "utf8");
  const dockHtml = fs.readFileSync(path.join(__dirname, "..", "renderer", "dock.html"), "utf8");
  const dockJs = fs.readFileSync(path.join(__dirname, "..", "renderer", "dock.js"), "utf8");

  assert.equal(mainSrc.includes("workspace-sync"), false);
  assert.equal(mainSrc.includes("fs.watch"), false);
  assert.equal(mainSrc.includes("export:save-zip"), false);
  assert.ok(mainSrc.includes("skill:pull"));
  assert.ok(mainSrc.includes("skill:pull-batch"));
  assert.ok(mainSrc.includes("file:pick-and-prepare"));
  assert.ok(mainSrc.includes("file:pick-folder-upload"));
  assert.ok(mainSrc.includes("file:download-byos"));

  assert.ok(preloadSrc.includes("pullSkillToLocal"));
  assert.ok(preloadSrc.includes("pullSkillsBatchToLocal"));
  assert.ok(preloadSrc.includes("pickFolderAndPrepare"));
  assert.ok(preloadSrc.includes("downloadByosFile"));
  assert.equal(preloadSrc.includes("syncTeamWorkspace"), false);

  assert.equal(dockHtml.includes("本地工作区"), false);
  assert.equal(dockHtml.includes("待审"), false);
  assert.ok(dockHtml.includes("我的设计空间"));
  assert.ok(dockHtml.includes("总存储"));

  assert.equal(dockJs.includes("新建分支"), false);
  assert.equal(dockJs.includes("三方合并"), false);
  assert.equal(dockJs.includes('["workflow", "工作流"]'), false);
  assert.ok(dockJs.includes("renderTeamStorageView"));
  assert.ok(dockJs.includes("openCreateFolderModal"));
  assert.ok(dockJs.includes("openMoveAssetsModal"));
  assert.ok(dockJs.includes("handlePullSkill"));
  assert.ok(dockJs.includes("search_knowledge_base"));
  assert.ok(dockJs.includes("get_compliance_checklist"));
});

test("mcp-installer non-destructively installs, updates, and removes Codex TOML and JSON client configs", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-mcp-inst-"));
  try {
    // Seed existing Codex config.toml with unrelated servers
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const codexPath = path.join(codexDir, "config.toml");
    fs.writeFileSync(
      codexPath,
      '[mcp_servers.existing]\ncommand = "node"\nargs = ["server.js"]\n',
      "utf8"
    );

    // Seed existing WorkBuddy .mcp.json with unrelated server
    const wbDir = path.join(home, ".workbuddy");
    fs.mkdirSync(wbDir, { recursive: true });
    const wbPath = path.join(wbDir, ".mcp.json");
    fs.writeFileSync(wbPath, JSON.stringify({ mcpServers: { other: { url: "https://example.com" } } }, null, 2), "utf8");

    // Seed existing Codex AGENTS.md with user's own global rule
    const codexRulePath = path.join(codexDir, "AGENTS.md");
    fs.writeFileSync(codexRulePath, "# My Personal Rules\nAlways reply in concise Chinese.\n", "utf8");

    const url = "https://api.cocollab.top/client-api/collab/mcp";
    mcpInstaller.installMcpToClient({ clientId: "codex", mcpUrl: url, token: "th_pat_tok1", overrideHome: home });
    mcpInstaller.installMcpToClient({ clientId: "antigravity", mcpUrl: url, token: "th_pat_tok1", overrideHome: home });
    mcpInstaller.installMcpToClient({ clientId: "workbuddy", mcpUrl: url, token: "th_pat_tok1", overrideHome: home });

    const codexText = fs.readFileSync(codexPath, "utf8");
    assert.ok(codexText.includes("[mcp_servers.existing]"));
    assert.ok(codexText.includes("[mcp_servers.cocollab]"));
    assert.ok(codexText.includes("th_pat_tok1"));

    // Verify fenced global trigger rule preserved user's existing AGENTS.md content
    const codexRuleText = fs.readFileSync(codexRulePath, "utf8");
    assert.ok(codexRuleText.includes("My Personal Rules"));
    assert.ok(codexRuleText.includes(mcpInstaller.RULE_FENCE_START));
    assert.ok(codexRuleText.includes("search_knowledge_base"));

    // Update token cleanly without duplicating section or rule fence
    mcpInstaller.installMcpToClient({ clientId: "codex", mcpUrl: url, token: "th_pat_tok2", overrideHome: home });
    const codexText2 = fs.readFileSync(codexPath, "utf8");
    assert.equal(codexText2.match(/\[mcp_servers\.cocollab\]/g).length, 1);
    assert.ok(codexText2.includes("th_pat_tok2"));
    assert.ok(codexText2.includes("[mcp_servers.existing]"));
    assert.equal(fs.readFileSync(codexRulePath, "utf8").match(/COCOLLAB:MCP_RULE:START/g).length, 1);

    const wbJson = JSON.parse(fs.readFileSync(wbPath, "utf8"));
    assert.ok(wbJson.mcpServers.other);
    assert.equal(wbJson.mcpServers.cocollab.url, url);
    assert.equal(wbJson.mcpServers.cocollab.headers.Authorization, "Bearer th_pat_tok1");
    assert.ok(fs.readFileSync(path.join(wbDir, "USER.md"), "utf8").includes("search_knowledge_base"));

    const agyJson = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), "utf8"));
    assert.equal(agyJson.mcpServers.cocollab.url, url);
    assert.ok(fs.readFileSync(path.join(home, ".gemini", "config", "GEMINI.md"), "utf8").includes("search_knowledge_base"));

    const clients = mcpInstaller.inspectMcpClients({ overrideHome: home });
    assert.equal(clients.find((c) => c.id === "codex")?.installed, true);
    assert.equal(clients.find((c) => c.id === "codex")?.ruleInstalled, true);
    assert.equal(clients.find((c) => c.id === "antigravity")?.installed, true);
    assert.equal(clients.find((c) => c.id === "workbuddy")?.installed, true);

    // Uninstall preserves existing servers AND user's personal AGENTS.md rules
    mcpInstaller.uninstallMcpFromClient({ clientId: "codex", overrideHome: home });
    mcpInstaller.uninstallMcpFromClient({ clientId: "workbuddy", overrideHome: home });
    assert.ok(fs.readFileSync(codexPath, "utf8").includes("[mcp_servers.existing]"));
    assert.equal(fs.readFileSync(codexPath, "utf8").includes("[mcp_servers.cocollab]"), false);
    const codexRuleAfter = fs.readFileSync(codexRulePath, "utf8");
    assert.ok(codexRuleAfter.includes("My Personal Rules"));
    assert.equal(codexRuleAfter.includes("COCOLLAB:MCP_RULE:START"), false);
    const wbAfter = JSON.parse(fs.readFileSync(wbPath, "utf8"));
    assert.ok(wbAfter.mcpServers.other);
    assert.equal(Boolean(wbAfter.mcpServers.cocollab), false);

    // Dry-run restart contract for all supported clients
    for (const id of ["codex", "antigravity", "workbuddy", "claude", "cursor", "windsurf"]) {
      const rr = mcpInstaller.restartMcpClient({ clientId: id, dryRun: true });
      assert.equal(rr.ok, true);
      assert.equal(rr.restarted, true);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
