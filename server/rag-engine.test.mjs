import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRagEngine, chunkDocument, tokenizeForRag, extractTextFromPdfBuffer, fuseHybridRanks } from "./rag-engine.mjs";
import { createTeamSyncExtension } from "./mcp-extension.mjs";

test("chunkDocument preserves Markdown heading hierarchy and splits long sections with overlap", () => {
  const longPara = "这是一个用于验证长段落自动切块的测试句子，包含团队协作流程与质量检查要求。".repeat(30);
  const md = `# 发布手册\n\n## 灰度策略\n\n先放 5% 流量观察 15 分钟。\n\n## 异常回滚\n\n${longPara}\n`;
  const chunks = chunkDocument({ title: "发布手册", content: md });
  assert.ok(chunks.length >= 3, `expected >= 3 chunks, got ${chunks.length}`);
  assert.ok(chunks.some((c) => c.sectionPath.includes("灰度策略")));
  assert.ok(chunks.some((c) => c.sectionPath.includes("异常回滚")));
});

test("tokenizeForRag handles Chinese bigrams, English identifiers, and clause numbers", () => {
  const toks = tokenizeForRag("条款 5.5.12 规定防火间距与 release-checklist 规范");
  assert.ok(toks.includes("5.5.12"));
  assert.ok(toks.includes("release-checklist"));
  assert.ok(toks.includes("防火"));
  assert.ok(toks.includes("间距"));
});

test("createRagEngine incrementally indexes Main assets, retrieves ranked chunks, and tracks updates/archives", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-rag-test-"));
  const engine = createRagEngine({ dataDir: dir, embeddingConfig: { apiKey: "" } });
  try {
    const team = {
      id: "t1",
      name: "工程协作组",
      assets: [
        {
          id: "a1",
          kind: "rule",
          slug: "release-gate",
          title: "上线发布门禁规范",
          description: "发布前必须通过自动化回归和灰度观察",
          version: 1,
          content: "# 上线发布门禁规范\n\n## 灰度窗口\n\n核心服务上线必须先放 10% 灰度流量，持续观察 15 分钟无报错后方可全量。\n\n## 回滚条件\n\n错误率超过 0.5% 立即触发整队回滚。",
        },
        {
          id: "a2",
          kind: "doc",
          slug: "code-review-guide",
          title: "代码评审清单",
          description: "评审重点与命名约束",
          version: 1,
          content: "# 代码评审清单\n\n所有公开接口需要校验输入参数并附带单元测试。",
        },
      ],
    };

    const st1 = engine.syncTeam(team);
    assert.equal(st1.indexedAssets, 2);
    assert.ok(st1.totalChunks >= 2);
    assert.equal(st1.changed, true);

    const st2 = engine.syncTeam(team);
    assert.equal(st2.changed, false);

    const res1 = await engine.searchTeams([team], { query: "灰度流量观察几分钟 0.5%" });
    assert.ok(res1.hits.length >= 1);
    assert.equal(res1.hits[0].assetId, "a1");
    assert.ok(res1.hits[0].sectionPath.includes("灰度窗口") || res1.hits[0].content.includes("15 分钟"));

    team.assets[0].version = 2;
    team.assets[0].content = "# 上线发布门禁规范\n\n## 灰度窗口\n\n最新要求改为持续观察 30 分钟后再全量发布。";
    const res2 = await engine.searchTeams([team], { query: "观察 30 分钟" });
    assert.equal(res2.hits[0].version, 2);
    assert.ok(res2.hits[0].content.includes("30 分钟"));

    team.assets[0].archived = true;
    const res3 = await engine.searchTeams([team], { query: "观察 30 分钟" });
    assert.equal(res3.hits.some((h) => h.assetId === "a1"), false);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Hybrid RAG retrieves paraphrased zero-overlap queries via vector similarity, caches vectors, and logs blind spots", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-hybrid-test-"));
  let apiCalls = 0;
  const mockFetch = async (_url, init) => {
    apiCalls++;
    const body = JSON.parse(init.body);
    const data = body.input.map((txt, index) => {
      // Semantic mock: "间距/楼栋/相隔" share dimension 0, "财务/报销" share dimension 1
      let vec = [0.05, 0.05, 0.05, 0.99];
      if (/间距|两栋楼|空多远|安全距离/.test(txt)) vec = [0.98, 0.05, 0.05, 0.05];
      else if (/报销|发票|经费/.test(txt)) vec = [0.05, 0.98, 0.05, 0.05];
      return { index, embedding: vec };
    });
    return { ok: true, status: 200, json: async () => ({ data }) };
  };

  const engine = createRagEngine({
    dataDir: dir,
    embeddingConfig: { baseUrl: "https://mock.embed/v1", apiKey: "test-key", model: "BAAI/bge-m3" },
    rerankConfig: { enabled: false },
    fetchImpl: mockFetch,
  });

  try {
    const team = {
      id: "t-hyb",
      name: "综合团队",
      assets: [
        { id: "d1", kind: "doc", slug: "safety", title: "场地安全条款", version: 1, content: "建筑物之间须满足最低防火间距要求。" },
        { id: "d2", kind: "doc", slug: "finance", title: "经费管理", version: 1, content: "差旅发票需在当月内提交报销。" },
      ],
    };

    // Paraphrased query has ZERO character overlap with "防火间距"
    const res = await engine.searchTeams([team], { query: "两栋楼空多远", source: "mcp" });
    assert.equal(res.mode, "hybrid");
    assert.ok(res.hits.length >= 1);
    assert.equal(res.hits[0].assetId, "d1");
    assert.equal(res.hits[0].matchType, "semantic");

    const callsAfterFirst = apiCalls;
    // Repeating same search should reuse SQLite & LRU caches with 0 extra API calls!
    const resAgain = await engine.searchTeams([team], { query: "两栋楼空多远", source: "mcp" });
    assert.equal(apiCalls, callsAfterFirst);
    assert.equal(resAgain.hits[0].assetId, "d1");

    // Zero-hit query recorded into search gap insights
    const miss = await engine.searchTeams([team], { query: "完全不相关的火星探测器", source: "mcp" });
    assert.equal(miss.hits.length, 0);
    const insights = engine.getTeamSearchInsights("t-hyb");
    assert.equal(insights.totalSearches, 3);
    assert.equal(insights.zeroHitQueries[0].query, "完全不相关的火星探测器");
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Hybrid RAG falls back cleanly to BM25 when embedding upstream fails", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-fallback-test-"));
  const failingFetch = async () => ({ ok: false, status: 503, text: async () => "Service Unavailable" });
  const engine = createRagEngine({
    dataDir: dir,
    embeddingConfig: { baseUrl: "https://mock.embed/v1", apiKey: "test-key", model: "BAAI/bge-m3" },
    fetchImpl: failingFetch,
  });
  try {
    const team = {
      id: "t-fb",
      name: "容灾组",
      assets: [{ id: "a1", kind: "rule", slug: "r1", title: "密钥规范", version: 1, content: "禁止把 API 密钥提交到公开仓库。" }],
    };
    const res = await engine.searchTeams([team], { query: "API 密钥" });
    assert.equal(res.mode, "bm25_fallback");
    assert.equal(res.hits.length, 1);
    assert.equal(res.hits[0].assetId, "a1");
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractTextFromPdfBuffer parses FlateDecode streams and UTF-16BE / Latin text", () => {
  const streamBody = Buffer.from("BT /F1 12 Tf (Hello Cocollab RAG 2026) Tj T* <FEFF4E917AEF77E58BC65E93> Tj ET", "latin1");
  const compressed = zlib.deflateSync(streamBody);
  const pdfBuf = Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length " + compressed.length + " >>\nstream\n", "latin1"),
    compressed,
    Buffer.from("\nendstream\nendobj\n%%EOF", "latin1"),
  ]);
  const text = extractTextFromPdfBuffer(pdfBuf);
  assert.ok(text.includes("Hello Cocollab RAG 2026"));
  assert.ok(text.includes("云端知识库"));
});

test("fuseHybridRanks combines BM25 and vector ranks cleanly via RRF", () => {
  const fused = fuseHybridRanks(["c1", "c2", "c3"], ["c2", "c1", "c4"]);
  assert.equal(fused[0][0], "c1");
  assert.equal(fused[1][0], "c2");
});

test("teamsync-ext exposes search_knowledge_base MCP tool, initialize instructions, and rag/insights", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-mcp-rag-"));
  const team = {
    id: "t-mcp",
    name: "测试团队",
    role: "owner",
    revision: 1,
    assets: [
      { id: "doc1", kind: "doc", slug: "api-spec", title: "接口鉴权说明", description: "Bearer 令牌规则", version: 2, content: "# 鉴权\n\n所有请求需携带 Authorization: Bearer th_pat_ 令牌。" },
    ],
  };
  const fakeCollab = {
    resolveActor: () => ({ uid: "1", displayName: "测试员" }),
    listTeamsForActor: () => [{ id: team.id, name: team.name, role: "owner", revision: 1, assetCount: 1 }],
    getTeamRawForActor: (_a, id) => (id === team.id ? { team } : { error: "not found" }),
  };
  const ext = createTeamSyncExtension({
    dataDir: dir,
    collabService: fakeCollab,
    readJsonBody: async (req) => req._body,
  });

  const invoke = async (pathname, method, body) => {
    let status = 200;
    let payload = "";
    const req = { method, url: pathname, headers: {}, _body: body };
    const res = {
      writableEnded: false,
      writeHead(s) { status = s; },
      end(d) { this.writableEnded = true; payload = String(d || ""); },
    };
    await ext.handleRequest(req, res, pathname);
    return { status, json: JSON.parse(payload) };
  };

  try {
    const init = await invoke("/client-api/collab/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(init.status, 200);
    assert.ok(init.json.result.instructions.includes("search_knowledge_base"));
    assert.ok(init.json.result.instructions.includes("SEAMLESS TRIGGER RULE"));
    assert.ok(init.json.result.instructions.includes("接口鉴权说明"));

    const search = await invoke("/client-api/collab/mcp", "POST", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search_knowledge_base", arguments: { query: "Authorization Bearer 令牌" } },
    });
    const parsed = JSON.parse(search.json.result.content[0].text);
    assert.equal(parsed.hits.length, 1);
    assert.equal(parsed.hits[0].assetId, "doc1");

    const insights = await invoke(`/client-api/collab/teams/${team.id}/rag/insights`, "GET");
    assert.equal(insights.json.data.totalSearches, 1);
  } finally {
    ext.ragEngine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Folder-aware RAG filters by folder prefix and MCP instructions surface folder paths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-folder-rag-"));
  const team = {
    id: "t-folder",
    name: "项目协作组",
    role: "owner",
    revision: 1,
    folders: ["项目A", "项目A/接口", "项目B"],
    assets: [
      {
        id: "f1",
        kind: "doc",
        folder: "项目A/接口",
        slug: "auth-a",
        title: "鉴权协议",
        version: 1,
        content: "# 鉴权协议\n\n项目A 采用短期签名令牌校验。",
      },
      {
        id: "f2",
        kind: "doc",
        folder: "项目B",
        slug: "auth-b",
        title: "鉴权协议",
        version: 1,
        content: "# 鉴权协议\n\n项目B 采用双向证书校验。",
      },
    ],
  };
  let folderOps = [];
  const fakeCollab = {
    resolveActor: () => ({ uid: "1", displayName: "测试员" }),
    listTeamsForActor: () => [{ id: team.id, name: team.name, role: "owner", revision: 1, assetCount: 2 }],
    getTeamRawForActor: (_a, id) => (id === team.id ? { team } : { error: "not found" }),
    manageFolderDirect: (_a, args) => {
      folderOps.push(args);
      return { ok: true, folders: [...team.folders, args.path].filter(Boolean) };
    },
    updateAssetMetaDirect: (_a, args) => ({ ok: true, asset: { ...team.assets[0], ...args } }),
    batchAssetsDirect: (_a, args) => ({ ok: true, affected: (args.assetIds || []).length }),
  };
  const ext = createTeamSyncExtension({
    dataDir: dir,
    collabService: fakeCollab,
    readJsonBody: async (req) => req._body,
  });

  const invoke = async (pathname, method, body) => {
    let status = 200;
    let payload = "";
    const req = { method, url: pathname, headers: {}, _body: body };
    const res = {
      writableEnded: false,
      writeHead(s) { status = s; },
      end(d) { this.writableEnded = true; payload = String(d || ""); },
    };
    await ext.handleRequest(req, res, pathname);
    return { status, json: JSON.parse(payload) };
  };

  try {
    const init = await invoke("/client-api/collab/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.ok(init.json.result.instructions.includes("项目A/接口/鉴权协议"));

    const onlyA = await invoke("/client-api/collab/mcp", "POST", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search_knowledge_base", arguments: { query: "鉴权协议 校验", folder: "项目A" } },
    });
    const parsedA = JSON.parse(onlyA.json.result.content[0].text);
    assert.equal(parsedA.hits.length, 1);
    assert.equal(parsedA.hits[0].assetId, "f1");
    assert.equal(parsedA.hits[0].folder, "项目A/接口");

    const restSearch = await invoke(`/client-api/collab/teams/${team.id}/rag/search`, "POST", {
      query: "鉴权协议 校验",
      folder: "项目B",
    });
    assert.equal(restSearch.json.data.hits.length, 1);
    assert.equal(restSearch.json.data.hits[0].assetId, "f2");

    const mk = await invoke(`/client-api/collab/teams/${team.id}/folders`, "POST", { action: "create", path: "归档资料" });
    assert.equal(mk.status, 200);
    assert.equal(folderOps.length, 1);

    const patch = await invoke(`/client-api/collab/teams/${team.id}/simple-assets/f1`, "PATCH", { title: "新鉴权协议", folder: "项目A" });
    assert.equal(patch.status, 200);
    assert.equal(patch.json.data.asset.title, "新鉴权协议");

    const batch = await invoke(`/client-api/collab/teams/${team.id}/simple-assets/batch`, "POST", {
      action: "move",
      assetIds: ["f1", "f2"],
      folder: "归档资料",
    });
    assert.equal(batch.status, 200);
    assert.equal(batch.json.data.affected, 2);
  } finally {
    ext.ragEngine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Dual-layer RAG combines Design Space + Public Standard Library and exposes get_compliance_checklist", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-dual-layer-"));
  const stdTeam = {
    id: "t-std",
    name: "学院统一标准库",
    isStandardLibrary: true,
    role: "viewer",
    canWrite: false,
    revision: 3,
    assets: [
      {
        id: "std-1",
        kind: "rule",
        folder: "自检清单",
        isChecklist: true,
        slug: "drawing-redlines",
        title: "制图与布柱硬性核查表",
        version: 2,
        content: "# 制图与布柱硬性核查表\n\n1. 柱网图层必须使用 S-COL，线宽 0.35mm。\n2. 常规框架经济柱距 6.0m~9.0m，上下层柱网对齐。",
      },
      {
        id: "std-2",
        kind: "doc",
        folder: "制图规范",
        slug: "layer-naming",
        title: "标准图层命名表",
        version: 1,
        content: "# 标准图层命名\n\nA-WALL 墙体，S-COL 结构柱，A-DOOR 门窗。",
      },
    ],
  };
  const studioTeam = {
    id: "t-studio",
    name: "三年级文化馆设计空间",
    isStandardLibrary: false,
    role: "owner",
    canWrite: true,
    revision: 2,
    assets: [
      {
        id: "stu-1",
        kind: "doc",
        folder: "任务书",
        isChecklist: true,
        slug: "brief-redlines",
        title: "文化馆面积与红线指标",
        version: 1,
        content: "# 文化馆任务书红线\n\n总建筑面积 4500 平方米，误差不超过 ±5%，报告厅柱网需避开视线遮挡。",
      },
    ],
  };

  const fakeCollab = {
    resolveActor: () => ({ uid: "2", displayName: "同学A" }),
    listTeamsForActor: () => [
      { id: stdTeam.id, name: stdTeam.name, isStandardLibrary: true, canWrite: false, role: "viewer", revision: 3, assetCount: 2 },
      { id: studioTeam.id, name: studioTeam.name, isStandardLibrary: false, canWrite: true, role: "owner", revision: 2, assetCount: 1 },
    ],
    listStandardTeamsRaw: () => [stdTeam],
    getTeamRawForActor: (_a, id) => {
      if (id === stdTeam.id) return { team: stdTeam, member: { uid: "2", role: "viewer" } };
      if (id === studioTeam.id) return { team: studioTeam, member: { uid: "2", role: "owner" } };
      return { error: "not found" };
    },
  };

  const ext = createTeamSyncExtension({
    dataDir: dir,
    collabService: fakeCollab,
    readJsonBody: async (req) => req._body,
  });

  const invoke = async (pathname, method, body) => {
    let status = 200;
    let payload = "";
    const req = { method, url: pathname, headers: {}, _body: body };
    const res = {
      writableEnded: false,
      writeHead(s) { status = s; },
      end(d) { this.writableEnded = true; payload = String(d || ""); },
    };
    await ext.handleRequest(req, res, pathname);
    return { status, json: JSON.parse(payload) };
  };

  try {
    const init = await invoke("/client-api/collab/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.ok(init.json.result.instructions.includes("get_compliance_checklist"));
    assert.ok(init.json.result.instructions.includes("[公共标准库 · 学院统一标准库]"));
    assert.ok(init.json.result.instructions.includes("[自检表]"));

    // Dual-layer search from Design Space automatically includes Public Standard Library
    const dualSearch = await invoke(`/client-api/collab/teams/${studioTeam.id}/rag/search`, "POST", {
      query: "柱网 图层 S-COL 面积",
    });
    assert.equal(dualSearch.status, 200);
    assert.equal(dualSearch.json.data.searchedStandardLibrary, true);
    const layers = new Set(dualSearch.json.data.hits.map((h) => h.sourceLayer));
    assert.ok(layers.has("standard_library"));
    assert.ok(layers.has("design_space"));

    // Compliance checklist MCP tool merges studio redlines first, then standard library
    const check = await invoke("/client-api/collab/mcp", "POST", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_compliance_checklist", arguments: { teamId: studioTeam.id } },
    });
    const parsedCheck = JSON.parse(check.json.result.content[0].text);
    assert.equal(parsedCheck.usedExplicitChecklists, true);
    assert.equal(parsedCheck.checklists.length, 2);
    assert.equal(parsedCheck.checklists[0].sourceLayer, "design_space");
    assert.equal(parsedCheck.checklists[1].sourceLayer, "standard_library");

    // Viewer cannot trigger reindex on Standard Library
    const blockedReindex = await invoke(`/client-api/collab/teams/${stdTeam.id}/rag/reindex`, "POST", {});
    assert.equal(blockedReindex.status, 403);
  } finally {
    ext.ragEngine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP deterministically returns scoped activeOverrides from 设计决策备忘.md even with zero keyword overlap", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-override-test-"));
  const stdTeam = {
    id: "t-std",
    name: "公共标准库",
    isStandardLibrary: true,
    assets: [{ id: "std1", kind: "doc", slug: "grid", title: "图层规范", version: 1, content: "A-WALL 墙体，S-COL 柱网。" }],
  };
  const studioA = {
    id: "t-studio-a",
    name: "文化馆设计空间",
    isStandardLibrary: false,
    assets: [
      {
        id: "ov-a",
        kind: "doc",
        slug: "design-decisions",
        title: "设计决策备忘.md",
        version: 2,
        content: "- [柱网] 主展厅采用 18m 钢桁架无柱空间（覆盖默认 8.4m 柱距）。\n" + "x".repeat(1600),
      },
    ],
  };
  const studioB = {
    id: "t-studio-b",
    name: "住宅设计空间",
    isStandardLibrary: false,
    assets: [
      {
        id: "ov-b",
        kind: "doc",
        slug: "design-decisions",
        title: "设计决策备忘.md",
        version: 1,
        content: "- [户型] 采用错层复式结构。",
      },
    ],
  };

  const all = [stdTeam, studioA, studioB];
  const fakeCollab = {
    resolveActor: () => ({ uid: "2", displayName: "同学A" }),
    listTeamsForActor: () => all.map((t) => ({ id: t.id, name: t.name, isStandardLibrary: t.isStandardLibrary })),
    listStandardTeamsRaw: () => [stdTeam],
    getTeamRawForActor: (_a, id) => ({ team: all.find((t) => t.id === id) }),
  };

  const ext = createTeamSyncExtension({
    dataDir: dir,
    collabService: fakeCollab,
    readJsonBody: async (req) => req._body,
  });

  const invoke = async (pathname, method, body) => {
    let status = 200;
    let payload = "";
    const req = { method, url: pathname, headers: {}, _body: body };
    const res = {
      writableEnded: false,
      writeHead(s) { status = s; },
      end(d) { this.writableEnded = true; payload = String(d || ""); },
    };
    await ext.handleRequest(req, res, pathname);
    return { status, json: JSON.parse(payload) };
  };

  try {
    // Search for "A-WALL" (zero overlap with "18m 钢桁架") scoped to studioA -> MUST still return studioA's override, NOT studioB's!
    const resA = await invoke("/client-api/collab/mcp", "POST", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search_knowledge_base", arguments: { query: "A-WALL 图层", teamId: studioA.id } },
    });
    const parsedA = JSON.parse(resA.json.result.content[0].text);
    assert.equal(parsedA.activeOverrides.length, 1);
    assert.equal(parsedA.activeOverrides[0].teamId, studioA.id);
    assert.equal(parsedA.activeOverrides[0].truncated, true);
    assert.ok(parsedA.activeOverrides[0].content.includes("18m 钢桁架"));

    // Compliance checklist also carries scoped activeOverrides
    const chkB = await invoke("/client-api/collab/mcp", "POST", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_compliance_checklist", arguments: { teamId: studioB.id } },
    });
    const parsedB = JSON.parse(chkB.json.result.content[0].text);
    assert.equal(parsedB.activeOverrides.length, 1);
    assert.equal(parsedB.activeOverrides[0].teamId, studioB.id);
    assert.ok(parsedB.activeOverrides[0].content.includes("错层复式"));
  } finally {
    ext.ragEngine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("chunkDocument keeps Markdown tables intact, repeats headers on huge tables, and annotates building-code clauses", () => {
  const normalTableMd = [
    "# 防火疏散规范",
    "",
    "## 第5章 安全疏散",
    "",
    "5.5.17 公共建筑的安全疏散距离应符合表 5.5.17 的规定。",
    "",
    "表 5.5.17 直通疏散走道的房间疏散门至最近安全出口的直线距离（m）",
    "| 建筑类型 | 一、二级耐火等级（两个出口间） | 袋形走道两侧或尽端 |",
    "| --- | --- | --- |",
    "| 托儿所、幼儿园 | 25 | 20 |",
    "| 歌舞娱乐放映游艺场所 | 25 | 9 |",
    "| 教学建筑（多层） | 35 | 22 |",
    "注：设置自动喷水灭火系统时，其安全疏散距离可增加 25%。",
    "",
    "5.5.18 除本规范另有规定外，公共建筑内疏散门和安全出口的净宽度不应小于 0.90m。",
  ].join("\n");

  const chunks = chunkDocument({ title: "防火疏散规范", content: normalTableMd });
  const tableChunk = chunks.find((c) => c.content.includes("| 托儿所、幼儿园 |"));
  assert.ok(tableChunk, "expected a table chunk");
  assert.ok(tableChunk.content.includes("表 5.5.17"), "table caption should stay with table");
  assert.ok(tableChunk.content.includes("自动喷水灭火系统"), "table footnote should stay with table");
  assert.ok(tableChunk.content.includes("| 教学建筑（多层） |"), "all table rows should remain intact");
  assert.ok(chunks.some((c) => c.sectionPath.includes("5.5.17")), "clause 5.5.17 should be in sectionPath");

  // Giant table (> 1800 chars) should split cleanly by rows with repeated header + separator
  const rows = [];
  for (let i = 1; i <= 45; i++) {
    rows.push(`| 房间类型${i} | 最小净宽 ${i * 100}mm | 荷载标准 ${i}.5 kN/m2 | 备注说明字段用于撑大单行长度以触发跨块分页 |`);
  }
  const giantMd = `# 尺寸速查\n\n| 房间类型 | 最小净宽 | 荷载标准 | 备注 |\n| --- | --- | --- | --- |\n${rows.join("\n")}`;
  const giantChunks = chunkDocument({ title: "尺寸速查", content: giantMd });
  assert.ok(giantChunks.length >= 2, `expected giant table to split into >= 2 chunks, got ${giantChunks.length}`);
  for (const gc of giantChunks) {
    assert.ok(gc.content.includes("| 房间类型 | 最小净宽 | 荷载标准 | 备注 |"), "every continuation chunk must repeat table header");
    assert.ok(gc.content.includes("| --- | --- | --- | --- |"), "every continuation chunk must repeat table separator");
  }
});

test("Rerank refines hybrid retrieval order, caches repeated calls, and gracefully falls back on upstream failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-rerank-test-"));
  let rerankCalls = 0;
  let failRerank = false;
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith("/embeddings")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: body.input.map((_txt, index) => ({ index, embedding: [0.9, 0.1, 0.1, 0.1] })),
        }),
      };
    }
    if (String(url).endsWith("/rerank")) {
      rerankCalls++;
      if (failRerank) return { ok: false, status: 503, text: async () => "Rerank Down" };
      // Low-relevance query returns < 0.15 so noise-floor drops it to 0 hits
      if (String(body.query || "").includes("车库坡道")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ results: body.documents.map((_d, index) => ({ index, relevance_score: 0.04 })) }),
        };
      }
      // Promote the document mentioning "楼梯梯段净宽" to #1
      const results = body.documents.map((doc, index) => ({
        index,
        relevance_score: doc.includes("楼梯梯段净宽") ? 0.96 : 0.42,
      }));
      return { ok: true, status: 200, json: async () => ({ results }) };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const engine = createRagEngine({
    dataDir: dir,
    embeddingConfig: { baseUrl: "https://mock.sf/v1", apiKey: "test-key", model: "BAAI/bge-m3" },
    rerankConfig: { enabled: true, baseUrl: "https://mock.sf/v1", apiKey: "test-key", model: "BAAI/bge-reranker-v2-m3" },
    fetchImpl: mockFetch,
  });

  try {
    const team = {
      id: "t-rr",
      name: "规范库",
      assets: [
        { id: "c1", kind: "doc", slug: "corridor", title: "疏散走道净宽", version: 1, content: "疏散走道净宽不应小于 1.40m，教学楼双面布房疏散走道净宽 2.40m。" },
        { id: "c2", kind: "doc", slug: "stair", title: "楼梯梯段净宽", version: 1, content: "住宅楼梯梯段净宽不应小于 1.10m，公共建筑楼梯梯段净宽不应小于 1.20m。" },
      ],
    };

    const res1 = await engine.searchTeams([team], { query: "楼梯净宽 疏散", topK: 2 });
    assert.equal(res1.mode, "hybrid+rerank");
    assert.equal(res1.reranked, true);
    assert.equal(res1.hits[0].assetId, "c2");
    assert.equal(res1.hits[0].rerankScore, 96);
    assert.equal(rerankCalls, 1);

    // Repeating identical query hits rerank LRU cache (0 extra API calls)
    const res2 = await engine.searchTeams([team], { query: "楼梯净宽 疏散", topK: 2 });
    assert.equal(rerankCalls, 1);
    assert.equal(res2.hits[0].assetId, "c2");

    // Irrelevant query with rerankScore < 0.15 is filtered out to 0 hits & recorded as blind spot
    const resGap = await engine.searchTeams([team], { query: "地下车库坡道 疏散", topK: 2 });
    assert.equal(resGap.mode, "hybrid+rerank");
    assert.equal(resGap.hits.length, 0);
    const ins = engine.getTeamSearchInsights("t-rr");
    assert.ok(ins.zeroHitQueries.some((z) => z.query === "地下车库坡道 疏散"));

    // Upstream failure falls back cleanly to hybrid without throwing
    failRerank = true;
    const res3 = await engine.searchTeams([team], { query: "走道净宽 1.40m", topK: 2 });
    assert.equal(res3.mode, "hybrid");
    assert.equal(res3.reranked, false);
    assert.ok(res3.hits.length >= 1);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP attaches provenance citations and conflictArbitrationRule when hits span multiple conflicting documents", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-conflict-test-"));
  const stdTeam = {
    id: "t-std-c",
    name: "公共标准库",
    isStandardLibrary: true,
    assets: [
      {
        id: "school-draw",
        kind: "doc",
        folder: "01_学院方案画法",
        slug: "school-lineweight",
        title: "学院方案制图线宽",
        version: 2,
        updatedAt: Date.parse("2026-12-20T00:00:00Z"),
        content: "# 线宽\n\n方案阶段平面图承重墙线宽建议 0.35mm。",
      },
      {
        id: "gb-draw",
        kind: "doc",
        folder: "02_国标参考",
        slug: "gb-lineweight",
        title: "国标建筑制图标准",
        version: 1,
        updatedAt: Date.parse("2024-06-01T00:00:00Z"),
        content: "# 线宽\n\n施工图阶段承重墙剖切线宽采用 0.50mm。",
      },
    ],
  };
  const fakeCollab = {
    resolveActor: () => ({ uid: "2", displayName: "同学A" }),
    listTeamsForActor: () => [{ id: stdTeam.id, name: stdTeam.name, isStandardLibrary: true }],
    listStandardTeamsRaw: () => [stdTeam],
    getTeamRawForActor: (_a, id) => (id === stdTeam.id ? { team: stdTeam } : { error: "not found" }),
  };
  const ext = createTeamSyncExtension({
    dataDir: dir,
    collabService: fakeCollab,
    readJsonBody: async (req) => req._body,
  });

  const invoke = async (pathname, method, body) => {
    let status = 200;
    let payload = "";
    const req = { method, url: pathname, headers: {}, _body: body };
    const res = {
      writableEnded: false,
      writeHead(s) { status = s; },
      end(d) { this.writableEnded = true; payload = String(d || ""); },
    };
    await ext.handleRequest(req, res, pathname);
    return { status, json: JSON.parse(payload) };
  };

  try {
    const init = await invoke("/client-api/collab/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.ok(init.json.result.instructions.includes("CONFLICT ARBITRATION"));

    const search = await invoke("/client-api/collab/mcp", "POST", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search_knowledge_base", arguments: { query: "承重墙 线宽" } },
    });
    const parsed = JSON.parse(search.json.result.content[0].text);
    assert.equal(parsed.hits.length, 2);
    assert.ok(parsed.conflictArbitrationRule && parsed.conflictArbitrationRule.includes("出入"));
    assert.ok(parsed.hits.some((h) => h.citation.includes("[公共标准库] 01_学院方案画法/学院方案制图线宽 v2") && h.updatedDate === "2026-12-20"));
    assert.ok(parsed.hits.some((h) => h.citation.includes("[公共标准库] 02_国标参考/国标建筑制图标准 v1") && h.updatedDate === "2024-06-01"));
  } finally {
    ext.ragEngine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase B: describe-image VLM captioning, image attachment metadata, and cross-document conflict detection", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-phaseb-test-"));
  let vlmCalled = false;
  const mockFetch = async (url, init) => {
    if (String(url).endsWith("/chat/completions")) {
      vlmCalled = true;
      const body = JSON.parse(init.body);
      assert.equal(body.model, "Qwen/Qwen2.5-VL-7B-Instruct");
      const imgPart = body.messages[0].content.find((p) => p.type === "image_url");
      assert.ok(imgPart.image_url.url.startsWith("data:image/png;base64,"));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: "## 构造节点详图\n- 墙体剖切线宽：0.35mm\n- 女儿墙泛水高度：250mm",
              },
            },
          ],
        }),
      };
    }
    throw new Error(`unexpected fetch url: ${url}`);
  };

  const stdTeam = {
    id: "t-std-b",
    name: "公共标准库",
    isStandardLibrary: true,
    assets: [
      {
        id: "img-1",
        kind: "file",
        folder: "01_学院方案画法",
        slug: "wall-detail-png",
        title: "墙体构造与线宽节点.png",
        version: 1,
        updatedAt: Date.parse("2026-12-28T00:00:00Z"),
        fileMeta: { fileName: "墙体构造与线宽节点.png", mimeType: "image/png", sizeBytes: 12345, objectKey: "cocollab/teams/t-std-b/abc/wall.png" },
        content: "# 墙体构造与线宽节点\n\n方案平面图承重墙体剖切线宽采用 0.35mm，柱网图层 S-COL。",
      },
      {
        id: "gb-1",
        kind: "doc",
        folder: "02_国标参考",
        slug: "gb-wall-spec",
        title: "国标墙体线宽标准",
        version: 1,
        updatedAt: Date.parse("2025-05-01T00:00:00Z"),
        content: "# 国标墙体线宽\n\n施工图平面图承重墙体剖切线宽采用 0.50mm，柱网图层 S-COL。",
      },
    ],
  };

  const fakeCollab = {
    resolveActor: () => ({ uid: "1", displayName: "管理员" }),
    listTeamsForActor: () => [{ id: stdTeam.id, name: stdTeam.name, isStandardLibrary: true }],
    listStandardTeamsRaw: () => [stdTeam],
    getTeamRawForActor: (_a, id) => (id === stdTeam.id ? { team: stdTeam } : { error: "not found" }),
  };

  const ext = createTeamSyncExtension({
    dataDir: dir,
    collabService: fakeCollab,
    readJsonBody: async (req) => req._body,
    vlmConfig: { baseUrl: "https://mock.vlm/v1", apiKey: "test-vlm-key", model: "Qwen/Qwen2.5-VL-7B-Instruct" },
    fetchImpl: mockFetch,
  });

  const invokeJson = async (pathname, method, body) => {
    let status = 200;
    let payload = "";
    const req = { method, url: pathname, headers: {}, _body: body };
    const res = {
      writableEnded: false,
      writeHead(s) { status = s; },
      end(d) { this.writableEnded = true; payload = String(d || ""); },
    };
    await ext.handleRequest(req, res, pathname);
    return { status, json: JSON.parse(payload) };
  };

  const invokeRaw = async (pathname, buf, headers = {}) => {
    let status = 200;
    let payload = "";
    const listeners = {};
    const req = {
      method: "POST",
      url: pathname,
      headers,
      on(ev, cb) { listeners[ev] = cb; },
      destroy() {},
    };
    const res = {
      writableEnded: false,
      writeHead(s) { status = s; },
      end(d) { this.writableEnded = true; payload = String(d || ""); },
    };
    const p = ext.handleRequest(req, res, pathname);
    setImmediate(() => {
      listeners.data?.(buf);
      listeners.end?.();
    });
    await p;
    return { status, json: JSON.parse(payload) };
  };

  try {
    // 1. VLM image captioning endpoint
    const vlmRes = await invokeRaw(
      "/client-api/collab/describe-image",
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      { "content-type": "image/png", "x-file-name": encodeURIComponent("节点图.png") }
    );
    assert.equal(vlmRes.status, 200);
    assert.equal(vlmCalled, true);
    assert.ok(vlmRes.json.data.text.includes("0.35mm"));

    // 2. Search returns attachment.isImage = true for indexed image assets
    const searchRes = await invokeJson("/client-api/collab/mcp", "POST", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search_knowledge_base", arguments: { query: "承重墙体 剖切线宽 0.35mm" } },
    });
    const parsedSearch = JSON.parse(searchRes.json.result.content[0].text);
    const imgHit = parsedSearch.hits.find((h) => h.assetId === "img-1");
    assert.ok(imgHit && imgHit.attachment && imgHit.attachment.isImage === true);

    // 3. Cross-document conflict detection catches 0.35mm vs 0.50mm numeric divergence
    const confRes = await invokeJson(`/client-api/collab/teams/${stdTeam.id}/rag/conflicts`, "POST", {
      assetId: "img-1",
      includeStandard: true,
    });
    assert.equal(confRes.status, 200);
    assert.ok(confRes.json.data.conflicts.length >= 1);
    const top = confRes.json.data.conflicts[0];
    assert.equal(top.peerAssetId, "gb-1");
    assert.equal(top.divergenceType, "value_diff");
    assert.ok(top.targetValues.includes("0.35mm"));
    assert.ok(top.peerValues.includes("0.50mm"));
  } finally {
    ext.ragEngine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP exposes downloadable template metadata and get_asset_download_url for binary CAD/Rhino templates", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-tpl-pull-"));
  const stdTeam = {
    id: "t-std-tpl",
    name: "公共标准库",
    isStandardLibrary: true,
    assets: [
      {
        id: "tpl-dwt",
        kind: "file",
        folder: "出图样板",
        slug: "qut-cad-template",
        title: "QUT_Plan_A1.dwt",
        version: 1,
        fileMeta: {
          fileName: "QUT_Plan_A1.dwt",
          mimeType: "application/octet-stream",
          sizeBytes: 184320,
          sha256: "abc123def456",
          objectKey: "cocollab/teams/t-std-tpl/abc123def456/QUT_Plan_A1.dwt",
        },
        content: "# CAD 平面图标准样板\n\n内置 A-WALL、S-COL、A-DOOR 标准图层与打印标注样式。",
      },
    ],
  };

  const fakeCollab = {
    resolveActor: () => ({ uid: "2", displayName: "同学A" }),
    listTeamsForActor: () => [{ id: stdTeam.id, name: stdTeam.name, isStandardLibrary: true }],
    listStandardTeamsRaw: () => [stdTeam],
    getTeamRawForActor: (_a, id) => (id === stdTeam.id ? { team: stdTeam } : { error: "not found" }),
    presignAssetDownloadDirect: (_a, { teamId, assetId }) => {
      if (teamId === stdTeam.id && (assetId === "tpl-dwt" || assetId === "qut-cad-template")) {
        return {
          ok: true,
          mode: "s3",
          teamId,
          assetId: "tpl-dwt",
          fileName: "QUT_Plan_A1.dwt",
          sizeBytes: 184320,
          sha256: "abc123def456",
          downloadUrl: "https://s3.bitiful.net/bucket/QUT_Plan_A1.dwt?X-Amz-Signature=mock",
          expiresInSec: 300,
        };
      }
      return { ok: false, error: "未找到该条目" };
    },
  };

  const ext = createTeamSyncExtension({
    dataDir: dir,
    collabService: fakeCollab,
    readJsonBody: async (req) => req._body,
  });

  const invoke = async (body) => {
    let status = 200;
    let payload = "";
    const req = { method: "POST", url: "/client-api/collab/mcp", headers: {}, _body: body };
    const res = {
      writableEnded: false,
      writeHead(s) { status = s; },
      end(d) { this.writableEnded = true; payload = String(d || ""); },
    };
    await ext.handleRequest(req, res, "/client-api/collab/mcp");
    return { status, json: JSON.parse(payload) };
  };

  try {
    const init = await invoke({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.ok(init.json.result.instructions.includes("get_asset_download_url"));

    const search = await invoke({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search_knowledge_base", arguments: { query: "CAD 平面图 标准样板 A-WALL" } },
    });
    const parsedSearch = JSON.parse(search.json.result.content[0].text);
    assert.equal(parsedSearch.hits[0].attachment.downloadable, true);
    assert.equal(parsedSearch.hits[0].attachment.sha256, "abc123def456");

    const dl = await invoke({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_asset_download_url", arguments: { teamId: stdTeam.id, assetId: "qut-cad-template" } },
    });
    const parsedDl = JSON.parse(dl.json.result.content[0].text);
    assert.equal(parsedDl.ok, true);
    assert.equal(parsedDl.fileName, "QUT_Plan_A1.dwt");
    assert.ok(parsedDl.downloadUrl.includes("X-Amz-Signature=mock"));
    assert.ok(parsedDl.usageHint.includes("sha256"));
  } finally {
    ext.ragEngine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Auto-normalization converts raw uploads into unified YAML+table Markdown, skips skills/memos/normalized docs, and handles huge docs + fallback", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-norm-test-"));
  let llmCalls = 0;
  let failLlm = false;
  const savedAssets = [];

  const mockFetch = async (url, init) => {
    if (String(url).endsWith("/chat/completions")) {
      llmCalls++;
      if (failLlm) return { ok: false, status: 503, text: async () => "Upstream Down" };
      const body = JSON.parse(init.body);
      const prompt = String(body.messages?.[0]?.content || "");
      if (prompt.includes("不要输出正文")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: "---\n适用场景: 大型规范全文参考\n检索别名: 规范 / 条文 / 全文\n---" } }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: [
                  "---",
                  "适用场景: CAD 方案平面图图层与线宽配置",
                  "检索别名: 图层名 / 墙线 / 柱网线宽 / 打印笔宽",
                  "---",
                  "",
                  "# 图层与线宽标准",
                  "",
                  "| 图层名 | 线宽 | 说明 |",
                  "| --- | --- | --- |",
                  "| `A-WALL` | 0.35mm | 承重墙 |",
                  "| `S-COL` | 0.35mm | 结构柱 |",
                ].join("\n"),
              },
            },
          ],
        }),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const team = { id: "t-norm", name: "公共标准库", isStandardLibrary: true, assets: [] };
  const fakeCollab = {
    resolveActor: () => ({ uid: "1", displayName: "管理员" }),
    listTeamsForActor: () => [{ id: team.id, name: team.name, isStandardLibrary: true }],
    getTeamRawForActor: () => ({ team }),
    upsertAssetDirect: (_a, args) => {
      const asset = { id: `a-${savedAssets.length + 1}`, ...args, version: 1 };
      savedAssets.push(asset);
      team.assets.push(asset);
      return { ok: true, asset, revision: savedAssets.length, team };
    },
  };

  const ext = createTeamSyncExtension({
    dataDir: dir,
    collabService: fakeCollab,
    readJsonBody: async (req) => req._body,
    normalizeConfig: { enabled: true, baseUrl: "https://mock.norm/v1", apiKey: "test-key", model: "Qwen/Qwen2.5-7B-Instruct" },
    fetchImpl: mockFetch,
  });

  const postAsset = async (body) => {
    let status = 200;
    let payload = "";
    const req = { method: "POST", url: `/client-api/collab/teams/${team.id}/simple-assets`, headers: {}, _body: body };
    const res = {
      writableEnded: false,
      writeHead(s) { status = s; },
      end(d) { this.writableEnded = true; payload = String(d || ""); },
    };
    await ext.handleRequest(req, res, `/client-api/collab/teams/${team.id}/simple-assets`);
    return { status, json: JSON.parse(payload) };
  };

  try {
    // 1. Raw messy doc -> auto-normalized to unified YAML + table Markdown
    const r1 = await postAsset({
      kind: "doc",
      title: "图层杂记",
      content: "平时画图承重墙放A-WALL线宽0.35mm，结构柱放S-COL也是0.35mm，不要乱建图层。",
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.data.autoNormalized, true);
    assert.ok(r1.json.data.asset.content.startsWith("---\n适用场景:"));
    assert.ok(r1.json.data.asset.content.includes("| `A-WALL` | 0.35mm |"));
    assert.equal(llmCalls, 1);

    // 2. Already normalized doc, Skill, and 设计决策备忘.md -> 0 extra LLM calls
    const r2 = await postAsset({ kind: "doc", title: "已标准化", content: r1.json.data.asset.content });
    assert.equal(r2.json.data.autoNormalized, false);
    const r3 = await postAsset({ kind: "skill", title: "cad-skill", content: "这是一个超过三十个字的 Skill 指令正文内容，不应该被自动改写。" });
    assert.equal(r3.json.data.autoNormalized, false);
    const r4 = await postAsset({ kind: "doc", slug: "design-decisions", title: "设计决策备忘.md", content: "- [柱网] 主展厅采用 18m 无柱空间（方案创意需要，覆盖默认柱距）。" });
    assert.equal(r4.json.data.autoNormalized, false);
    assert.equal(llmCalls, 1);

    // 3. Huge doc (> 8000 chars) -> header_only mode, zero body loss
    const hugeBody = "第5.5.17条 建筑安全疏散距离须满足表内限值要求。".repeat(420);
    const r5 = await postAsset({ kind: "doc", title: "超长规范", content: hugeBody });
    assert.equal(r5.json.data.autoNormalized, true);
    assert.ok(r5.json.data.asset.content.startsWith("---\n适用场景:"));
    assert.ok(r5.json.data.asset.content.includes(hugeBody));
    assert.equal(llmCalls, 2);

    // 4. Upstream LLM error -> graceful fallback to original content without failing upload
    failLlm = true;
    const rawFallback = "这是一段容灾测试文本，上游标准化模型不可用时必须原样保留入库，不能阻塞上传。";
    const r6 = await postAsset({ kind: "doc", title: "容灾测试", content: rawFallback });
    assert.equal(r6.status, 200);
    assert.equal(r6.json.data.autoNormalized, false);
    assert.equal(r6.json.data.asset.content, rawFallback);
  } finally {
    ext.ragEngine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("getTeamVectorMap projects 1024D chunk vectors & blind spots to 2D PCA coordinates and falls back to lexical MDS", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cocollab-vmap-test-"));
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const data = body.input.map((txt, index) => {
      let vec = [0.1, 0.1, 0.9, 0.1];
      if (/图层|线宽|A-WALL/.test(txt)) vec = [0.95, 0.1, 0.05, 0.05];
      else if (/柱网|柱距|布柱/.test(txt)) vec = [0.05, 0.95, 0.05, 0.05];
      else if (/疏散|楼梯|走道/.test(txt)) vec = [0.05, 0.05, 0.05, 0.95];
      return { index, embedding: vec };
    });
    return { ok: true, status: 200, json: async () => ({ data }) };
  };

  const engine = createRagEngine({
    dataDir: dir,
    embeddingConfig: { baseUrl: "https://mock.embed/v1", apiKey: "test-key", model: "BAAI/bge-m3" },
    rerankConfig: { enabled: false },
    fetchImpl: mockFetch,
  });

  try {
    const team = {
      id: "t-map",
      name: "公共标准库",
      assets: [
        { id: "m1", kind: "doc", folder: "01_制图规范", title: "图层线宽表", version: 1, content: "# 图层\n\nA-WALL 承重墙线宽 0.35mm。" },
        { id: "m2", kind: "doc", folder: "02_结构柱网", title: "布柱模数基线", version: 1, content: "# 柱网\n\n常规框架柱距 7.2m-8.4m。" },
        { id: "m3", kind: "doc", folder: "03_安全疏散", title: "楼梯疏散宽度", version: 1, content: "# 疏散\n\n公共建筑楼梯梯段净宽 1.20m。" },
      ],
    };

    // Record a 0-hit blind spot query so it gets projected onto the map too
    await engine.searchTeams([team], { query: "地下车库坡道坡度", source: "mcp" });

    const mapData = await engine.getTeamVectorMap(team);
    assert.equal(mapData.mode, "pca_2d");
    assert.equal(mapData.points.length, 3);
    for (const p of mapData.points) {
      assert.ok(p.x >= 0 && p.x <= 1, `x out of bounds: ${p.x}`);
      assert.ok(p.y >= 0 && p.y <= 1, `y out of bounds: ${p.y}`);
      assert.equal(p.hasVector, true);
    }
    assert.equal(mapData.groups.length, 3);
    assert.equal(mapData.blindSpots.length, 1);
    assert.equal(mapData.blindSpots[0].query, "地下车库坡道坡度");

    // Lexical MDS fallback when no embedding API key is configured
    const bm25Engine = createRagEngine({ dataDir: dir, embeddingConfig: { apiKey: "" } });
    try {
      const mdsData = await bm25Engine.getTeamVectorMap(team);
      assert.equal(mdsData.mode, "lexical_mds_2d");
      assert.equal(mdsData.points.length, 3);
    } finally {
      bm25Engine.close();
    }
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("findAssetConflicts denoises frontmatter/cross-dimension false positives while catching doc-vs-skill real conflicts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qut-arag-conflict-denoise-"));
  const engine = createRagEngine({ dataDir: dir, embeddingConfig: { apiKey: "" }, rerankConfig: { enabled: false } });
  try {
    const team = {
      id: "t-std",
      name: "公共标准库",
      isStandardLibrary: true,
      assets: [
        {
          id: "doc-cad",
          kind: "doc",
          folder: "01_制图与建模规范",
          title: "CAD 底图、三档线宽与图层通用基线",
          version: 2,
          content: [
            "---",
            "适用场景: CAD 建筑方案底图初始化、图层命名、纸上线宽配置",
            "检索别名: 图层名 / 三档线宽 / 0.35mm / 0.18mm / 0.09mm / A-FURN",
            "---",
            "# CAD 底图、三档线宽与图层通用基线",
            "## 1. 线宽与打印参数",
            "模型空间统一采用 1:1 mm，纸上线宽严格分三档：粗线 0.35 mm、中线 0.18 mm、细线 0.09 mm。",
            "打印透明图层时开启 PLOTTRANSPARENCYOVERRIDE = 2，房间名文字严禁开启白底遮罩（组码 90=0）。",
            "楼梯剖切折断线 A-STAIR-CUT 采用单条细实线 0.09 mm 加闪电 Z 形折断。",
          ].join("\n"),
        },
        {
          id: "doc-board",
          kind: "doc",
          folder: "02_排版与出图规范",
          title: "建筑展板与骑马订规范",
          version: 1,
          content: [
            "---",
            "适用场景: 建筑课程设计展板与项目册排版",
            "检索别名: A1展板 / 骑马订 / 出血 / 图间净距",
            "---",
            "## 1. 展板与骑马订印前参数",
            "A1 展板图间净距至少 12 mm；A3 骑马订采用 SRA3（450 × 320 mm）输出，四周预留 3 mm 出血。",
          ].join("\n"),
        },
        {
          id: "doc-check",
          kind: "doc",
          folder: "自检清单",
          title: "交付前自检清单",
          version: 1,
          content: [
            "## 1. 出图核查表",
            "模型 1:1 mm，三档线宽 0.35 / 0.18 / 0.09 mm；楼层平面按本层完成面上 1200 mm 剖切，A1 展板图间净距 ≥ 12 mm，骑马订 3 mm 出血。",
          ].join("\n"),
        },
        {
          id: "doc-plan",
          kind: "doc",
          folder: "01_制图与建模规范",
          title: "总平面与楼层平面规范",
          version: 1,
          content: [
            "## 1. 剖切高度与文字",
            "楼层平面图按本层完成面上 +1.2 m 剖切，切墙柱重、门窗投影次之、家具轻。",
          ].join("\n"),
        },
        {
          id: "skill-conflict",
          kind: "skill",
          folder: "",
          title: "Skill: 旧版 CAD 绘图脚本（含冲突）",
          version: 1,
          content: [
            "## 1. 旧版楼梯与打印配置",
            "楼梯剖切折断线 A-STAIR-CUT 采用 45 度双线 0.18 mm；导出 PDF 时设置 PLOTTRANSPARENCYOVERRIDE = 1；房间名压线处开启文字白底遮罩 90=3。",
          ].join("\n"),
        },
      ],
    };

    // 1. Clean docs with different domains / equivalent units (1.2 m == 1200 mm) / grouped lists (0.35 / 0.18 / 0.09 mm) must have 0 false conflicts
    const boardRes = engine.findAssetConflicts([team], team.id, "doc-board");
    assert.equal(boardRes.conflicts.length, 0, `Expected 0 false conflicts for doc-board, got: ${JSON.stringify(boardRes.conflicts)}`);

    const planRes = engine.findAssetConflicts([team], team.id, "doc-plan");
    assert.equal(planRes.conflicts.length, 0, `Expected 0 false conflicts for doc-plan (1.2m == 1200mm), got: ${JSON.stringify(planRes.conflicts)}`);

    // 2. Real conflicts between doc-cad and skill-conflict (PLOTTRANSPARENCYOVERRIDE=2 vs 1, 90=0 vs 90=3, A-STAIR-CUT 0.09mm vs 0.18mm) MUST be caught!
    const cadRes = engine.findAssetConflicts([team], team.id, "doc-cad");
    assert.equal(cadRes.conflicts.length, 1, `Expected exactly 1 real conflict (vs skill-conflict), got: ${JSON.stringify(cadRes.conflicts)}`);
    const top = cadRes.conflicts[0];
    assert.equal(top.peerAssetId, "skill-conflict");
    assert.equal(top.divergenceType, "value_diff");
    assert.ok(top.targetValues.includes("PLOTTRANSPARENCYOVERRIDE=2"), `targetValues=${JSON.stringify(top.targetValues)}`);
    assert.ok(top.peerValues.includes("PLOTTRANSPARENCYOVERRIDE=1"), `peerValues=${JSON.stringify(top.peerValues)}`);
    assert.ok(top.targetValues.includes("90=0"), `targetValues=${JSON.stringify(top.targetValues)}`);
    assert.ok(top.peerValues.includes("90=3"), `peerValues=${JSON.stringify(top.peerValues)}`);
    assert.ok(top.targetValues.includes("0.09mm"), `targetValues=${JSON.stringify(top.targetValues)}`);
    assert.ok(top.peerValues.includes("0.18mm"), `peerValues=${JSON.stringify(top.peerValues)}`);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
