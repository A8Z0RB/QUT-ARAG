const { app, BrowserWindow } = require("electron");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

const tmpRoot = path.join(__dirname, ".tmp");
fs.mkdirSync(tmpRoot, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(tmpRoot, "ui-"));
const tmpHome = fs.mkdtempSync(path.join(tmpRoot, "home-"));
const outDir = path.join(__dirname, "screenshots");
fs.mkdirSync(outDir, { recursive: true });

app.setPath("userData", tmpDir);
app.disableHardwareAcceleration();
process.env.TEAMSYNC_HEADLESS_TEST = "1";
process.env.COCOLLAB_TEST_HOME = tmpHome;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.error("SIDEBAR_UI_TIMEOUT"); app.exit(1); }, 30000);

function startMockServer() {
  const now = Date.now();
  const stdTeam = {
    id: "team-std-1",
    name: "全校统一标准库",
    description: "全员自动挂载的只读规范与必装 Skills 底座",
    isStandardLibrary: true,
    spaceType: "standard",
    canWrite: false,
    role: "viewer",
    isAdmin: false,
    revision: 5,
    memberCount: 1,
    assetCount: 2,
    folders: ["自检清单"],
    storage: { configured: false },
    members: [{ uid: "99", displayName: "标准库管理员", role: "owner", joinedAt: now - 86400000 * 30 }],
    assets: [
      {
        id: "s1",
        kind: "rule",
        folder: "自检清单",
        isChecklist: true,
        slug: "core-drawing-checklist",
        title: "制图与图层硬性自检表.md",
        description: "交付前自动核查的图层、线宽与比例底线",
        content: "# 制图与图层硬性自检表\n\n1. 严格匹配统一图层命名与线宽标准。\n2. 轴网与承重结构对齐闭合。",
        version: 2,
        authorUid: "99",
        authorName: "标准库管理员",
        updatedAt: now - 1800000,
      },
      {
        id: "s2",
        kind: "skill",
        slug: "standard-drawing-guard",
        title: "标准制图规范护栏",
        description: "全员必装的通用制图与自检 Skill",
        content: "# 标准制图规范护栏\n\n生成任何图纸与脚本前必须核对标准库清单。",
        version: 2,
        authorUid: "99",
        authorName: "标准库管理员",
        updatedAt: now - 1200000,
      },
    ],
  };

  const team = {
    id: "team-demo-1",
    name: "产品与工程协作组",
    description: "团队共享规范、Skills 与知识文档",
    isStandardLibrary: false,
    spaceType: "studio",
    canWrite: true,
    role: "owner",
    isAdmin: true,
    revision: 4,
    inviteCode: "TEAM2026",
    memberCount: 2,
    assetCount: 4,
    folders: ["研发规范", "研发规范/接口文档", "项目归档"],
    storage: {
      configured: true,
      mode: "s3",
      provider: "bitiful",
      endpoint: "https://s3.bitiful.net",
      bucket: "team-demo-kb",
      region: "cn-east-1",
      accessKeyId: "AKIA_DEMO_KEY",
    },
    members: [
      { uid: "1", displayName: "林致远", role: "owner", joinedAt: now - 86400000 * 10 },
      { uid: "2", displayName: "陈明轩", role: "member", joinedAt: now - 86400000 * 3 },
    ],
    assets: [
      {
        id: "a1",
        kind: "skill",
        slug: "release-checklist",
        title: "版本发布核查流程",
        description: "上线前自动核查依赖、回归测试与变更说明",
        content: "# 版本发布核查流程\n\n1. 执行全部自动化单测与界面校验。\n2. 核对版本号与变更日志。\n3. 确认回滚预案就绪。",
        version: 3,
        authorUid: "1",
        authorName: "林致远",
        updatedAt: now - 3600000,
      },
      {
        id: "a2",
        kind: "doc",
        folder: "研发规范/接口文档",
        slug: "api-architecture-spec",
        title: "系统架构与接口规范手册",
        description: "包含完整 PDF 原件与云端检索正文",
        content: [
          "---",
          "适用场景: 方案平面图绘制与图层核查",
          "检索别名: 图层名 / 线宽 / 墙线 / 柱网图层",
          "---",
          "",
          "# 制图图层与线宽基线",
          "",
          "所有 CAD 方案出图默认遵循以下统一图层与打印线宽表：",
          "",
          "| 图层名 | 用途 | 颜色号 | 打印线宽 | 说明 |",
          "| --- | --- | --- | --- | --- |",
          "| `A-WALL` | 承重墙与外墙剖切 | 7（白） | 0.35mm | 墙体须闭合，门窗洞口断开 |",
          "| `S-COL` | 结构柱与框架柱网 | 1（红） | 0.35mm | 常规柱距默认 `7.2m–8.4m` |",
          "| `A-DOOR` | 门窗与开启线 | 3（绿） | 0.18mm | 疏散门按疏散方向开启 |",
          "| `A-FURN` | 家具与洁具配景 | 8（灰） | 0.13mm | 仅作空间尺度表达，不压主线 |",
          "",
          "> 注：若设计空间中 `设计决策备忘.md` 另有约定，优先执行课题约定。",
        ].join("\n"),
        fileMeta: {
          fileName: "系统架构与接口规范手册.pdf",
          sizeBytes: 2457600,
          mimeType: "application/pdf",
          sha256: "a".repeat(64),
          objectKey: "cocollab/teams/team-demo-1/" + "a".repeat(64) + "/spec.pdf",
        },
        version: 2,
        authorUid: "2",
        authorName: "陈明轩",
        updatedAt: now - 7200000,
      },
      {
        id: "a3",
        kind: "rule",
        folder: "研发规范",
        slug: "doc-writing-style",
        title: "团队文档写作规范",
        description: "统一文档结构、术语与变更记录格式",
        content: "# 文档写作规范\n\n- 结论先行，再给背景与细节。",
        version: 1,
        authorUid: "1",
        authorName: "林致远",
        updatedAt: now - 86400000,
      },
      {
        id: "a4",
        kind: "doc",
        folder: "",
        slug: "team-onboarding",
        title: "新成员上手指南",
        description: "根目录通用入门资料",
        content: "# 新成员上手指南\n\n安装客户端并一键导入 MCP 后即可检索团队资料。",
        version: 1,
        authorUid: "1",
        authorName: "林致远",
        updatedAt: now - 1800000,
      },
    ],
  };

  const tokens = [
    { id: "pat_init", name: "Codex-主力机", prefix: "th_pat_abc123…", createdAt: now - 86400000, lastUsedAt: now - 600000 },
  ];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, data }));
    };

    if (url.pathname === "/api/me") {
      return send(200, {
        user: { uid: "1", username: "linzy", displayName: "林致远", globalRole: "admin", globalRoleLabel: "管理员", isPlatformAdmin: true, isBootstrapAdmin: true },
        teams: [
          { id: stdTeam.id, name: stdTeam.name, isStandardLibrary: true, studioKind: "standard", spaceType: "standard", canWrite: false, canViewInsights: true, canCheckConflicts: true, role: "viewer", revision: stdTeam.revision, assetCount: 2 },
          { id: team.id, name: team.name, isStandardLibrary: false, studioKind: "personal", spaceType: "studio", canWrite: true, canViewInsights: true, canCheckConflicts: true, role: team.role, revision: team.revision, assetCount: 4 },
        ],
      });
    }
    if (url.pathname === "/api/admin/users") {
      return send(200, {
        users: [
          { uid: "1", displayName: "林致远", globalRole: "admin", globalRoleLabel: "管理员", isBootstrapAdmin: true, school: "青岛理工大学", teamCount: 2, updatedAt: now - 600000 },
          { uid: "20", displayName: "李明华", globalRole: "teacher", globalRoleLabel: "教师", isBootstrapAdmin: false, school: "青岛理工大学", teamCount: 3, updatedAt: now - 1800000 },
          { uid: "10", displayName: "陈思宇", globalRole: "student", globalRoleLabel: "学生", isBootstrapAdmin: false, school: "青岛理工大学", teamCount: 2, updatedAt: now - 3600000 },
        ],
        roleInvites: [
          { id: "inv-1", code: "TCH-QUT2026A", role: "teacher", label: "建筑学院设计课教师", maxUses: 30, usedCount: 4, expired: false, expiresAt: now + 86400000 * 25, createdAt: now - 86400000 * 5 },
        ],
      });
    }
    if (url.pathname === `/api/spaces/${stdTeam.id}`) return send(200, { team: stdTeam });
    if (url.pathname === `/api/spaces/${stdTeam.id}/rag/status`) {
      return send(200, {
        teamId: stdTeam.id,
        totalAssets: 2,
        indexedAssets: 2,
        totalChunks: 4,
        embeddedChunks: 4,
        mode: "hybrid",
        embeddingConfigured: true,
        embeddingModel: "BAAI/bge-m3",
        docs: { s1: { chunkCount: 2, version: 2 }, s2: { chunkCount: 2, version: 2 } },
      });
    }
    if (url.pathname === `/api/spaces/${team.id}`) return send(200, { team });
    if (url.pathname === `/api/spaces/${team.id}/rag/status`) {
      return send(200, {
        teamId: team.id,
        totalAssets: 3,
        indexedAssets: 3,
        totalChunks: 7,
        embeddedChunks: 7,
        mode: "hybrid",
        embeddingConfigured: true,
        embeddingModel: "BAAI/bge-m3",
        docs: {
          a1: { chunkCount: 3, version: 3, indexedAt: now - 1000 },
          a2: { chunkCount: 2, version: 2, indexedAt: now - 1000 },
          a3: { chunkCount: 2, version: 1, indexedAt: now - 1000 },
        },
      });
    }
    if (url.pathname.endsWith("/rag/map")) {
      return send(200, {
        teamId: url.pathname.includes(stdTeam.id) ? stdTeam.id : team.id,
        mode: "pca_2d",
        embeddingModel: "BAAI/bge-m3",
        totalChunks: 9,
        embeddedChunks: 9,
        points: [
          { chunkId: "c1", assetId: "a2", chunkIndex: 0, title: "CAD图层线宽基线", folder: "01_制图规范", sectionPath: "墙体与柱网图层", version: 2, excerpt: "A-WALL 承重墙线宽 0.35mm，S-COL 结构柱线宽 0.35mm。", groupKey: "01_制图规范", x: 0.19, y: 0.74, hasVector: true },
          { chunkId: "c2", assetId: "a2", chunkIndex: 1, title: "CAD图层线宽基线", folder: "01_制图规范", sectionPath: "门窗与家具线宽", version: 2, excerpt: "A-DOOR 线宽 0.18mm，A-FURN 配景线宽 0.13mm。", groupKey: "01_制图规范", x: 0.25, y: 0.68, hasVector: true },
          { chunkId: "c3", assetId: "a2", chunkIndex: 2, title: "Rhino建模图层树", folder: "01_制图规范", sectionPath: "单位与公差", version: 1, excerpt: "模型统一使用毫米单位，绝对公差 0.01mm。", groupKey: "01_制图规范", x: 0.22, y: 0.80, hasVector: true },
          { chunkId: "c4", assetId: "a3", chunkIndex: 0, title: "框架布柱与轴网模数", folder: "02_结构柱网", sectionPath: "常规柱距", version: 1, excerpt: "常规多层教学与文化建筑柱距默认 7.2m-8.4m。", groupKey: "02_结构柱网", x: 0.72, y: 0.76, hasVector: true },
          { chunkId: "c5", assetId: "a3", chunkIndex: 1, title: "框架布柱与轴网模数", folder: "02_结构柱网", sectionPath: "大空间抽柱", version: 1, excerpt: "报告厅与主展厅允许大跨桁架无柱空间。", groupKey: "02_结构柱网", x: 0.78, y: 0.70, hasVector: true },
          { chunkId: "c6", assetId: "a3", chunkIndex: 2, title: "框架布柱与轴网模数", folder: "02_结构柱网", sectionPath: "上下层对齐", version: 1, excerpt: "承重柱网上下层优先对齐，避免转换层。", groupKey: "02_结构柱网", x: 0.75, y: 0.63, hasVector: true },
          { chunkId: "c7", assetId: "a4", chunkIndex: 0, title: "高频建筑尺度速查表", folder: "03_尺度规范", sectionPath: "5.5.17 疏散距离", version: 1, excerpt: "教学建筑两个安全出口间直线疏散距离不应超 35m。", groupKey: "03_尺度规范", x: 0.44, y: 0.24, hasVector: true },
          { chunkId: "c8", assetId: "a4", chunkIndex: 1, title: "高频建筑尺度速查表", folder: "03_尺度规范", sectionPath: "楼梯梯段净宽", version: 1, excerpt: "公共建筑疏散楼梯梯段净宽不应小于 1.20m。", groupKey: "03_尺度规范", x: 0.50, y: 0.19, hasVector: true },
          { chunkId: "c9", assetId: "a4", chunkIndex: 2, title: "高频建筑尺度速查表", folder: "03_尺度规范", sectionPath: "无障碍卫生间", version: 1, excerpt: "无障碍厕位回转直径不应小于 1.50m。", groupKey: "03_尺度规范", x: 0.41, y: 0.30, hasVector: true },
        ],
        blindSpots: [
          { query: "地下车库坡道坡度", count: 3, x: 0.84, y: 0.25 },
        ],
        groups: [
          { key: "01_制图规范", count: 3 },
          { key: "02_结构柱网", count: 3 },
          { key: "03_尺度规范", count: 3 },
        ],
      });
    }
    if (url.pathname === `/api/spaces/${team.id}/rag/insights`) {
      return send(200, {
        teamId: team.id,
        totalSearches: 14,
        status: {
          embeddingConfigured: true,
          embeddingModel: "BAAI/bge-m3",
          totalChunks: 7,
          embeddedChunks: 7,
        },
        zeroHitQueries: [
          { query: "接口限流降级预案", count: 3, source: "mcp", lastAt: now - 900000 },
          { query: "测试环境数据库初始化脚本", count: 2, source: "mcp", lastAt: now - 3600000 },
        ],
        recentQueries: [
          { query: "发布前怎么灰度观察", source: "mcp", mode: "hybrid", hitCount: 2, topScore: 94, createdAt: now - 300000 },
          { query: "接口限流降级预案", source: "mcp", mode: "hybrid", hitCount: 0, topScore: 0, createdAt: now - 900000 },
        ],
      });
    }
    if (url.pathname === `/api/spaces/${team.id}/rag/search` && req.method === "POST") {
      return send(200, {
        query: "发布 核查 回滚",
        mode: "hybrid",
        embeddingModel: "BAAI/bge-m3",
        totalChunksSearched: 7,
        tookMs: 42,
        hits: [
          {
            teamId: team.id,
            teamName: team.name,
            assetId: "a2",
            slug: "api-architecture-spec",
            kind: "doc",
            folder: "研发规范/接口文档",
            title: "系统架构与接口规范手册",
            version: 2,
            sectionPath: "系统架构规范",
            chunkIndex: 0,
            totalChunks: 2,
            score: 96,
            matchType: "hybrid",
            matchedTerms: ["架构", "接口", "索引"],
            content: "所有团队原件存储在团队自有对象存储桶，纯文本由服务端建立 BM25 + 语义向量混合索引。",
          },
        ],
      });
    }
    if (url.pathname === "/api/auth/tokens" && req.method === "GET") return send(200, { tokens });
    if (url.pathname === "/api/auth/tokens" && req.method === "POST") {
      const created = { id: "pat_new", name: "Agent-Test", prefix: "qar_pat_new999…", token: "qar_pat_new999_mock_secret_token", createdAt: Date.now(), lastUsedAt: 0 };
      tokens.unshift({ id: created.id, name: created.name, prefix: created.prefix, createdAt: created.createdAt, lastUsedAt: 0 });
      return send(200, created);
    }
    return send(200, {});
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function auditViewport(win, label) {
  const report = await win.webContents.executeJavaScript(`(() => {
    const visible = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const modalOpen = document.getElementById("modalMask")?.classList.contains("open");
    const scope = modalOpen ? document.getElementById("modalPanel") : document.getElementById("appShell");
    const primaries = [...scope.querySelectorAll(".btn.primary")].filter(visible).map((b) => b.textContent.trim());
    const text = document.body.innerText || "";
    return {
      primariesCount: primaries.length,
      primaries,
      hasBranchText: text.includes("新建分支") || text.includes("三方合并") || text.includes("待审"),
      hasWorkflowTab: [...document.querySelectorAll(".seg-btn")].some((b) => b.textContent.trim() === "工作流"),
      horizOverflow: document.documentElement.scrollWidth > window.innerWidth + 2,
    };
  })()`);
  console.log(`AUDIT [${label}]:`, JSON.stringify(report));
  assert.ok(report.primariesCount <= 1, `${label}: too many primary CTAs: ${JSON.stringify(report.primaries)}`);
  assert.equal(report.hasBranchText, false, `${label}: branch/review copy leaked into branchless UI`);
  assert.equal(report.hasWorkflowTab, false, `${label}: separate workflow tab should be unified under Skill`);
  assert.equal(report.horizOverflow, false, `${label}: horizontal overflow detected`);
}

async function snap(win, name) {
  await win.webContents.executeJavaScript(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  await delay(350);
  for (let i = 0; i < 3; i++) {
    try {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, name), img.toPNG());
      return;
    } catch (err) {
      if (i === 2) throw err;
      await delay(300);
    }
  }
}

(async () => {
  const { server, port } = await startMockServer();
  fs.writeFileSync(
    path.join(tmpDir, "qut-arag-state.json"),
    JSON.stringify({
      serverUrl: `http://127.0.0.1:${port}`,
      token: "mock-token",
      user: { uid: "1", username: "linzy", displayName: "林致远" },
      activeTeamId: "team-demo-1",
      skillTargets: ["universal"],
      pinned: false,
    }),
    "utf8"
  );

  require("../main/main.cjs");
  await app.whenReady();
  let win = null;
  for (let i = 0; i < 40; i++) {
    win = BrowserWindow.getAllWindows()[0];
    if (win) break;
    await delay(150);
  }
  assert.ok(win, "Sidebar BrowserWindow did not open");
  win.webContents.on("console-message", (_ev, lvl, msg, line) => {
    if (lvl >= 2) console.error(`[RENDERER:${lvl}] L${line}:`, msg);
  });
  await delay(1000);

  // 1. Knowledge Base (Folder File Manager) + Skills tab manual pull
  await auditViewport(win, "01-cloud-files");
  await snap(win, "01-cloud-files.png");
  await win.webContents.executeJavaScript(`document.querySelector('[data-lib-tab="skills"]').click();`);
  await delay(300);
  await auditViewport(win, "02-cloud-skills");
  await snap(win, "02-cloud-skills.png");
  await win.webContents.executeJavaScript(`document.querySelector('[data-quick-pull="a1"]').click();`);
  await delay(400);
  const pulledPath = path.join(tmpHome, ".agents", "skills", "release-checklist", "SKILL.md");
  assert.ok(fs.existsSync(pulledPath), "Manual Skill pull did not write SKILL.md to global target");
  assert.ok(fs.readFileSync(pulledPath, "utf8").includes("name: \"release-checklist\""));
  await win.webContents.executeJavaScript(`document.querySelector('[data-lib-tab="files"]').click();`);
  await delay(250);

  // 2. Folder Navigation + RAG Search
  await win.webContents.executeJavaScript(`document.querySelector('[data-open-folder="研发规范"]').click();`);
  await delay(250);
  await auditViewport(win, "03-folder-view");
  await snap(win, "03-folder-view.png");
  await win.webContents.executeJavaScript(`
    document.getElementById("ragQueryInput").value = "架构 接口 索引";
    document.getElementById("btnRunRag").click();
  `);
  await delay(400);
  await auditViewport(win, "04-rag-search");
  await snap(win, "04-rag-search.png");
  await win.webContents.executeJavaScript(`document.getElementById("btnClearRag").click();`);
  await delay(250);

  // 3. Global Storage Settings view
  await win.webContents.executeJavaScript(`document.getElementById("navStorage").click();`);
  await delay(350);
  await auditViewport(win, "05-storage");
  await snap(win, "05-storage.png");

  // 4. MCP Setup + One-Click Import to Codex (isolated tmpHome)
  fs.mkdirSync(path.join(tmpHome, ".codex"), { recursive: true });
  await win.webContents.executeJavaScript(`document.getElementById("navMcpSetup").click();`);
  await delay(350);
  await win.webContents.executeJavaScript(`document.querySelector('[data-install-mcp="codex"]').click();`);
  await delay(450);
  const codexCfg = path.join(tmpHome, ".codex", "config.toml");
  const codexRule = path.join(tmpHome, ".codex", "AGENTS.md");
  assert.ok(fs.existsSync(codexCfg), "One-click MCP import did not write Codex config.toml");
  assert.ok(fs.readFileSync(codexCfg, "utf8").includes("[mcp_servers.qut-arag]"));
  assert.ok(fs.existsSync(codexRule), "One-click MCP import did not write Codex global AGENTS.md rule");
  assert.ok(fs.readFileSync(codexRule, "utf8").includes("search_knowledge_base"));
  await auditViewport(win, "06-mcp");
  await snap(win, "06-mcp.png");

  // 5. Upload Modal, RAG Insights, Nested Folder -> Asset Detail
  await win.webContents.executeJavaScript(`document.getElementById("navCloud").click();`);
  await delay(350);
  await win.webContents.executeJavaScript(`document.getElementById("btnNewAsset").click();`);
  await delay(300);
  await auditViewport(win, "07-upload-minimal");
  await snap(win, "07-upload-minimal.png");
  await win.webContents.executeJavaScript(`document.getElementById("aeCancel").click();`);
  await delay(200);
  await win.webContents.executeJavaScript(`document.getElementById("btnRagInsights").click();`);
  await delay(350);
  await auditViewport(win, "08-rag-insights");
  await snap(win, "08-rag-insights.png");
  await win.webContents.executeJavaScript(`document.getElementById("riClose").click();`);
  await delay(250);
  await win.webContents.executeJavaScript(`document.querySelector('[data-open-folder="研发规范/接口文档"]').click();`);
  await delay(250);
  await win.webContents.executeJavaScript(`document.querySelector('[data-open-asset="a2"]').click();`);
  await delay(400);
  const mdCheck = await win.webContents.executeJavaScript(`({
    hasMetaBar: Boolean(document.querySelector('.md-meta-bar')),
    tableRows: document.querySelectorAll('.md-table tbody tr').length,
    hasSourceBtn: Boolean(document.getElementById('btnToggleDetailSource'))
  })`);
  assert.equal(mdCheck.hasMetaBar, true, "09-asset-detail: expected unified frontmatter metadata bar");
  assert.equal(mdCheck.tableRows, 4, "09-asset-detail: expected 4 rendered Markdown table rows");
  assert.equal(mdCheck.hasSourceBtn, true, "09-asset-detail: expected source/preview toggle button");
  await auditViewport(win, "09-asset-detail");
  await snap(win, "09-asset-detail.png");

  // 6. Public Standard Library (read-only + bulk Skill sync CTA)
  await win.webContents.executeJavaScript(`document.querySelector('[data-side-team="team-std-1"]').click();`);
  await delay(350);
  await auditViewport(win, "10-standard-readonly");
  await snap(win, "10-standard-readonly.png");
  await win.webContents.executeJavaScript(`document.querySelector('[data-lib-tab="skills"]').click();`);
  await delay(300);
  await auditViewport(win, "11-standard-skills-sync");
  await snap(win, "11-standard-skills-sync.png");
  await win.webContents.executeJavaScript(`document.getElementById("btnSyncAllSkills").click();`);
  await delay(400);
  assert.ok(fs.existsSync(path.join(tmpHome, ".agents", "skills", "standard-drawing-guard", "SKILL.md")), "Bulk Skill sync did not write SKILL.md");

  // 7. 2D Vector Semantic Map view
  await win.webContents.executeJavaScript(`document.querySelector('[data-lib-tab="map"]').click();`);
  await delay(450);
  const mapCheck = await win.webContents.executeJavaScript(`({
    dots: document.querySelectorAll('.vmap-dot').length,
    gaps: document.querySelectorAll('.vmap-gap').length
  })`);
  assert.equal(mapCheck.dots, 9, "12-semantic-map: expected 9 projected chunk dots");
  assert.equal(mapCheck.gaps, 1, "12-semantic-map: expected 1 projected blind-spot marker");
  await auditViewport(win, "12-semantic-map");
  await snap(win, "12-semantic-map.png");

  // 8. Admin Role & Permission Governance view
  await win.webContents.executeJavaScript(`document.getElementById("navRoles").click();`);
  await delay(400);
  const roleCheck = await win.webContents.executeJavaScript(`({
    roleSelects: document.querySelectorAll('[data-user-role]').length,
    teacherCodes: document.querySelectorAll('[data-copy-tcode]').length
  })`);
  assert.equal(roleCheck.roleSelects, 3, "13-roles-admin: expected 3 user role selectors");
  assert.equal(roleCheck.teacherCodes, 1, "13-roles-admin: expected 1 active teacher invite code");
  await auditViewport(win, "13-roles-admin");
  await snap(win, "13-roles-admin.png");

  // 9. Right-click Context Menu on file row + Account Settings modal
  await win.webContents.executeJavaScript(`document.querySelector('[data-side-team="team-demo-1"]').click();`);
  await delay(300);
  await win.webContents.executeJavaScript(`document.querySelector('[data-lib-tab="files"]').click();`);
  await delay(250);
  const ctxCount = await win.webContents.executeJavaScript(`(() => {
    const row = document.querySelector('[data-open-asset]');
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 140, clientY: r.top + 14 }));
    const labels = [...document.querySelectorAll('#ctxMenu.open .ctx-item')].map((el) => el.textContent.trim());
    return { count: labels.length, hasReplace: labels.some((l) => l.includes('替换文件')) };
  })()`);
  assert.ok(ctxCount.count >= 7, "14-context-menu: expected >= 7 context menu actions on file row, got " + ctxCount.count);
  assert.equal(ctxCount.hasReplace, true, "14-context-menu: expected '替换文件' action in context menu");
  await auditViewport(win, "14-context-menu");
  await snap(win, "14-context-menu.png");

  await win.webContents.executeJavaScript(`document.getElementById("btnAccountSettings").click();`);
  await delay(250);
  await auditViewport(win, "15-account-settings");
  await snap(win, "15-account-settings.png");
  await win.webContents.executeJavaScript(`document.getElementById("acClose").click();`);

  console.log("SIDEBAR_UI_PASSED");
  server.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
  app.exit(0);
})().catch((err) => {
  console.error("SIDEBAR_UI_FAILED:", err);
  app.exit(1);
});
