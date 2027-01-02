import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createQutAragServer } from "./index.mjs";

async function startTestServer(opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "qut-arag-srv-"));
  const app = createQutAragServer({
    dataDir,
    bootstrapAdminUids: "",
    normalizeConfig: { enabled: false },
    ...opts,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function req(method, apiPath, { token = "", body } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const resp = await fetch(`${baseUrl}${apiPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await resp.json();
    return { status: resp.status, json };
  }

  function cleanup() {
    app.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }

  return { baseUrl, app, req, cleanup };
}

test("QUT-ARAG standalone server: auth, 3-role RBAC, course spaces, and 3-tier MCP end-to-end", async () => {
  const srv = await startTestServer({ registerCode: "QUT2026" });
  try {
    const health = await srv.req("GET", "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.data.service, "qut-arag");

    const cfg = await srv.req("GET", "/api/auth/config");
    assert.equal(cfg.json.data.requireRegisterCode, true);

    // 1. First user registers without needing register code -> becomes bootstrap admin + auto Public Standard Library
    const regAdmin = await srv.req("POST", "/api/auth/register", {
      body: { username: "admin_qut", displayName: "学院管理员", password: "password123" },
    });
    assert.equal(regAdmin.status, 200);
    const adminToken = regAdmin.json.data.token;
    assert.equal(regAdmin.json.data.user.globalRole, "admin");

    const meAdmin = await srv.req("GET", "/api/me", { token: adminToken });
    assert.equal(meAdmin.status, 200);
    assert.equal(meAdmin.json.data.teams.length, 1);
    const stdSpace = meAdmin.json.data.teams[0];
    assert.equal(stdSpace.isStandardLibrary, true);
    assert.equal(stdSpace.canWrite, true);

    // Admin adds standard rule
    const addStd = await srv.req("POST", `/api/spaces/${stdSpace.id}/simple-assets`, {
      token: adminToken,
      body: { kind: "rule", title: "CAD三档线宽基线", content: "承重墙粗线宽 0.35mm，门窗中线宽 0.18mm。" },
    });
    assert.equal(addStd.status, 200);

    // 2. Subsequent registration enforces CAMPUS_REGISTER_CODE
    const badReg = await srv.req("POST", "/api/auth/register", {
      body: { username: "20230001", displayName: "王同学", password: "password123", registerCode: "WRONG" },
    });
    assert.equal(badReg.status, 403);

    const regStu = await srv.req("POST", "/api/auth/register", {
      body: { username: "20230001", displayName: "王同学", password: "password123", registerCode: "QUT2026" },
    });
    assert.equal(regStu.status, 200);
    const stuToken = regStu.json.data.token;
    assert.equal(regStu.json.data.user.globalRole, "student");

    // Student cannot create course space or write to Public Standard Library
    const stuCourse = await srv.req("POST", "/api/spaces", {
      token: stuToken,
      body: { name: "非法课程", studioKind: "course" },
    });
    assert.equal(stuCourse.status, 403);

    const stuWriteStd = await srv.req("POST", `/api/spaces/${stdSpace.id}/simple-assets`, {
      token: stuToken,
      body: { kind: "doc", title: "越权修改", content: "不允许" },
    });
    assert.equal(stuWriteStd.status, 400);
    assert.match(stuWriteStd.json.error.message, /仅管理员可编辑/);

    // 3. Admin creates teacher invite code; Teacher registers & redeems
    const inv = await srv.req("POST", "/api/admin/role-invites", {
      token: adminToken,
      body: { label: "大三导师", maxUses: 10, expiresInDays: 30 },
    });
    assert.equal(inv.status, 200);
    const tCode = inv.json.data.invite.code;
    assert.match(tCode, /^TCH-/);

    const regTeacher = await srv.req("POST", "/api/auth/register", {
      body: { username: "prof_li", displayName: "李老师", password: "password123", registerCode: "QUT2026" },
    });
    const teacherToken = regTeacher.json.data.token;
    const redeem = await srv.req("POST", "/api/roles/redeem-code", {
      token: teacherToken,
      body: { code: tCode },
    });
    assert.equal(redeem.status, 200);
    assert.equal(redeem.json.data.user.globalRole, "teacher");

    // Teacher creates Course Space & uploads course rule
    const courseRes = await srv.req("POST", "/api/spaces", {
      token: teacherToken,
      body: { name: "2026春·历史街区更新课程", studioKind: "course" },
    });
    assert.equal(courseRes.status, 200);
    const courseId = courseRes.json.data.team.id;
    const courseInvite = courseRes.json.data.team.inviteCode;

    const addCourseDoc = await srv.req("POST", `/api/spaces/${courseId}/simple-assets`, {
      token: teacherToken,
      body: { kind: "rule", title: "课程立面线宽补充", content: "本课程历史街区立面墙体主轮廓线宽调整为 0.40mm。" },
    });
    assert.equal(addCourseDoc.status, 200);

    // Student joins Course Space (read-only) & creates Personal Space
    const joinCourse = await srv.req("POST", "/api/spaces/join-by-code", {
      token: stuToken,
      body: { inviteCode: courseInvite },
    });
    assert.equal(joinCourse.status, 200);
    assert.equal(joinCourse.json.data.team.canWrite, false);

    const personalRes = await srv.req("POST", "/api/spaces", {
      token: stuToken,
      body: { name: "王同学·个人空间", studioKind: "personal" },
    });
    const personalId = personalRes.json.data.team.id;

    await srv.req("POST", `/api/spaces/${personalId}/simple-assets`, {
      token: stuToken,
      body: { kind: "doc", title: "设计决策备忘.md", content: "- [线宽] 局部钢结构连廊采用 0.25mm 表达（导师确认）" },
    });

    // 4. Student mints qar_pat_* and calls /api/mcp
    const patRes = await srv.req("POST", "/api/auth/tokens", {
      token: stuToken,
      body: { name: "Codex-MCP" },
    });
    assert.equal(patRes.status, 200);
    const pat = patRes.json.data.token;
    assert.match(pat, /^qar_pat_/);

    // MCP save_team_asset to Course Space is blocked for student
    const mcpWriteCourse = await srv.req("POST", "/api/mcp", {
      token: pat,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "save_team_asset",
          arguments: { teamId: courseId, kind: "doc", title: "AI越权写入", content: "测试拦截" },
        },
      },
    });
    assert.equal(mcpWriteCourse.json.result.isError, true);
    assert.match(mcpWriteCourse.json.result.content[0].text, /课程空间为只读模式/);

    // MCP search_knowledge_base from Personal Space merges Standard + Course + activeOverrides
    const mcpSearch = await srv.req("POST", "/api/mcp", {
      token: pat,
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "search_knowledge_base",
          arguments: { teamId: personalId, query: "墙体 线宽 0.35mm 0.40mm" },
        },
      },
    });
    const payload = JSON.parse(mcpSearch.json.result.content[0].text);
    const layers = new Set(payload.hits.map((h) => h.sourceLayer));
    assert.ok(layers.has("standard_library"));
    assert.ok(layers.has("course_space"));
    assert.equal(payload.activeOverrides.length, 1);

    // 4.5 MCP Safe Iteration & Structure Lock tests (admin vs student permissions)
    const adminPatRes = await srv.req("POST", "/api/auth/tokens", {
      token: adminToken,
      body: { name: "Admin-MCP" },
    });
    const adminPat = adminPatRes.json.data.token;

    // Seed a long standard doc in an existing folder "01_制图规范"
    const longStdBody = "# CAD 制图规范\n\n" + "1:200 房间文字模型字高 480mm，纸上 2.4mm。\n" + "其余详细图层与线宽说明条款。".repeat(30);
    const stdLongRes = await srv.req("POST", `/api/spaces/${stdSpace.id}/simple-assets`, {
      token: adminToken,
      body: { kind: "rule", folder: "01_制图规范", title: "CAD字高详解", content: longStdBody },
    });
    const stdLongId = stdLongRes.json.data.asset.id;

    // (a) Student PAT CANNOT patch Public Standard Library (strict user permission parity!)
    const stuPatchStd = await srv.req("POST", "/api/mcp", {
      token: pat,
      body: {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "patch_team_asset", arguments: { teamId: stdSpace.id, assetId: stdLongId, oldText: "480mm", newText: "999mm" } },
      },
    });
    assert.equal(stuPatchStd.json.result.isError, true);
    assert.match(stuPatchStd.json.result.content[0].text, /仅管理员可编辑/);

    // (b) Admin PAT CAN safely patch via patch_team_asset -> increments to v2 and keeps folder locked
    const adminPatchOk = await srv.req("POST", "/api/mcp", {
      token: adminPat,
      body: {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "patch_team_asset", arguments: { teamId: stdSpace.id, assetId: stdLongId, oldText: "480mm", newText: "500mm", changeNote: "字高微调" } },
      },
    });
    assert.equal(Boolean(adminPatchOk.json.result.isError), false);
    const patchedObj = JSON.parse(adminPatchOk.json.result.content[0].text);
    assert.equal(patchedObj.version, 2);
    assert.equal(patchedObj.folder, "01_制图规范");

    // (c) Admin PAT CANNOT move an existing doc's folder via save_team_asset (FOLDER_LOCKED)
    const adminMoveBlocked = await srv.req("POST", "/api/mcp", {
      token: adminPat,
      body: {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "save_team_asset", arguments: { teamId: stdSpace.id, targetAssetId: stdLongId, folder: "99_乱建目录", kind: "rule", title: "CAD字高详解", content: longStdBody } },
      },
    });
    assert.equal(adminMoveBlocked.json.result.isError, true);
    assert.match(adminMoveBlocked.json.result.content[0].text, /FOLDER_LOCKED/);

    // (d) Admin PAT CANNOT silently truncate existing long doc by >50% (CONTENT_TRUNCATION_BLOCKED)
    const adminTruncBlocked = await srv.req("POST", "/api/mcp", {
      token: adminPat,
      body: {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "save_team_asset", arguments: { teamId: stdSpace.id, targetAssetId: stdLongId, kind: "rule", title: "CAD字高详解", content: "# 简略摘要\n其余省略" } },
      },
    });
    assert.equal(adminTruncBlocked.json.result.isError, true);
    assert.match(adminTruncBlocked.json.result.content[0].text, /CONTENT_TRUNCATION_BLOCKED/);

    // (e) Admin PAT CANNOT invent an undefined folder when creating a new doc (UNKNOWN_FOLDER)
    const adminNewDirBlocked = await srv.req("POST", "/api/mcp", {
      token: adminPat,
      body: {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "save_team_asset", arguments: { teamId: stdSpace.id, folder: "AI自创目录", kind: "doc", title: "杂项", content: "正文内容测试" } },
      },
    });
    assert.equal(adminNewDirBlocked.json.result.isError, true);
    assert.match(adminNewDirBlocked.json.result.content[0].text, /UNKNOWN_FOLDER/);

    // (f) Verify MCP exposes zero delete/move/folder-mutation tools
    const toolsListRes = await srv.req("POST", "/api/mcp", {
      token: adminPat,
      body: { jsonrpc: "2.0", id: 15, method: "tools/list", params: {} },
    });
    const toolNames = toolsListRes.json.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("patch_team_asset"));
    assert.ok(toolNames.includes("presign_asset_upload"));
    assert.equal(toolNames.some((n) => /delete|remove|move|folder/i.test(n)), false);

    // (g) Security hardening: PAT cannot bypass MCP guardrails via desktop HTTP routes or query strings
    const patDelBlocked = await srv.req("DELETE", `/api/spaces/${stdSpace.id}/simple-assets/${stdLongId}`, { token: adminPat });
    assert.equal(patDelBlocked.status, 401);
    const patFolderBlocked = await srv.req("POST", `/api/spaces/${stdSpace.id}/folders`, {
      token: adminPat,
      body: { action: "create", path: "非法绕过目录" },
    });
    assert.equal(patFolderBlocked.status, 401);
    const patQueryBlocked = await srv.req("GET", `/api/mcp?token=${encodeURIComponent(adminPat)}`);
    assert.equal(patQueryBlocked.status, 401);

    // (h) Security hardening: students cannot configure BYOS storage even on personal spaces
    const stuStorageBlocked = await srv.req("POST", `/api/spaces/${personalId}/storage`, {
      token: stuToken,
      body: { mode: "webdav", provider: "webdav", endpoint: "https://example.com/dav", username: "u", password: "p" },
    });
    assert.equal(stuStorageBlocked.status, 403);

    // (i) History revert works cleanly with { version } (and backward-compatible targetVersion)
    const revRes = await srv.req("POST", `/api/spaces/${stdSpace.id}/assets/${stdLongId}/revert`, {
      token: adminToken,
      body: { version: 1 },
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.json.data.asset.version, 3);
    assert.match(revRes.json.data.asset.content, /480mm/);

    // (j) Eval search with log:false does not pollute zero-hit blind spots
    const evalSearch = await srv.req("POST", `/api/spaces/${stdSpace.id}/rag/search`, {
      token: adminToken,
      body: { query: "评测专用的零命中测试词XYZ999", log: false },
    });
    assert.equal(evalSearch.status, 200);
    const insights = await srv.req("GET", `/api/spaces/${stdSpace.id}/rag/insights`, { token: adminToken });
    assert.equal(
      (insights.json.data.zeroHitQueries || []).some((z) => z.query.includes("XYZ999")),
      false
    );

    // (k) Outdated MCP config detection guides AI in conversation to prompt re-import & restart
    const outdatedResp = await fetch(`${srv.baseUrl}/api/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pat}`,
        "Content-Type": "application/json",
        "X-QUT-ARAG-Client-Ver": "2026.01.01",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "list_teams", arguments: {} } }),
    });
    const outdatedJson = await outdatedResp.json();
    const outdatedBody = JSON.parse(outdatedJson.result.content[0].text);
    assert.match(outdatedBody.mcpUpdateNotice || "", /重新导入重启/);

    const badAuthResp = await fetch(`${srv.baseUrl}/api/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer qar_pat_revoked_or_invalid", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/list", params: {} }),
    });
    assert.equal(badAuthResp.status, 401);
    const badAuthJson = await badAuthResp.json();
    assert.match(badAuthJson.error.message, /重新导入重启/);

    // 5. Profile display name update, course member promote/remove, leave & delete space
    const profRes = await srv.req("POST", "/api/auth/profile", {
      token: stuToken,
      body: { displayName: "王建国" },
    });
    assert.equal(profRes.status, 200);
    assert.equal(profRes.json.data.user.displayName, "王建国");

    // Teacher promotes student to course admin (TA), then removes them
    const stuUid = regStu.json.data.user.uid;
    const promTa = await srv.req("POST", `/api/spaces/${courseId}/members/${stuUid}/role`, {
      token: teacherToken,
      body: { role: "admin" },
    });
    assert.equal(promTa.status, 200);
    assert.equal(promTa.json.data.members.find((m) => m.uid === stuUid)?.role, "admin");

    const rmMem = await srv.req("DELETE", `/api/spaces/${courseId}/members/${stuUid}`, {
      token: teacherToken,
    });
    assert.equal(rmMem.status, 200);
    assert.equal(rmMem.json.data.members.some((m) => m.uid === stuUid), false);

    // Re-join then leave cleanly
    await srv.req("POST", "/api/spaces/join-by-code", { token: stuToken, body: { inviteCode: courseInvite } });
    const leaveRes = await srv.req("POST", `/api/spaces/${courseId}/leave`, { token: stuToken, body: {} });
    assert.equal(leaveRes.status, 200);

    // Student deletes own personal space (cannot delete Public Standard Library)
    const delStd = await srv.req("DELETE", `/api/spaces/${stdSpace.id}`, { token: adminToken });
    assert.equal(delStd.status, 400);
    const delPersonal = await srv.req("DELETE", `/api/spaces/${personalId}`, { token: stuToken });
    assert.equal(delPersonal.status, 200);

    // 6. Password change invalidates old session token
    const chg = await srv.req("POST", "/api/auth/change-password", {
      token: stuToken,
      body: { oldPassword: "password123", newPassword: "newpassword456" },
    });
    assert.equal(chg.status, 200);
    const oldCheck = await srv.req("GET", "/api/me", { token: stuToken });
    assert.equal(oldCheck.status, 401);
    const newCheck = await srv.req("GET", "/api/me", { token: chg.json.data.token });
    assert.equal(newCheck.status, 200);
  } finally {
    srv.cleanup();
  }
});
