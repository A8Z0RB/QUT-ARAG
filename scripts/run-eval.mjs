#!/usr/bin/env node
/**
 * QUT-ARAG 20-Question Golden Benchmark Runner
 * Runs live MCP `search_knowledge_base` + `get_compliance_checklist` checks
 * against the configured QUT-ARAG server without printing any credentials.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CASES = [
  // A. CAD 图层、三档线宽与脚本防错
  { id: "Q01", group: "CAD线宽", query: "CAD 纸上三档线宽分别是多少？墙体门窗家具各用哪档", expectTitle: "CAD 底图", expectTerms: ["0.35", "0.18", "0.09"] },
  { id: "Q02", group: "CAD线宽", query: "实体线宽能不能覆盖 ByDefault -3 ByLayer", expectTitle: "CAD 底图", expectTerms: ["ByLayer", "-3"] },
  { id: "Q03", group: "CAD脚本", query: "AutoLISP 执行 HATCH 填充跑错图层 HPLAYER 怎么设置", expectTitle: "CAD 底图", expectTerms: ["HPLAYER", "."] },
  { id: "Q04", group: "CAD脚本", query: "WIPEOUT 遮罩隐藏边框和画遮罩前关闭对象捕捉", expectTitle: "CAD 底图", expectTerms: ["WIPEOUTFRAME", "OSMODE"] },
  { id: "Q05", group: "文字字高", query: "1:200 房间文字模型字高 480mm 文字白底背景遮罩", expectTitle: "CAD 底图", expectTerms: ["480", "2.4"] },

  // B. 平面图、总平与室内人体工学
  { id: "Q06", group: "平面总平", query: "总平面图和楼层平面图 阴影 室外 30% 不透明度 区别", expectTitle: "总平面图", expectTerms: ["30%", "阴影"] },
  { id: "Q07", group: "平面标注", query: "剖切符号标在哪一层 尺寸链 mm 标高 m", expectTitle: "总平面图", expectTerms: ["首层", "mm"] },
  { id: "Q08", group: "净高复核", query: "斜屋顶 楼梯下方 净高 低于多少不能当主通道", expectTitle: "总平面图", expectTerms: ["2200", "2.20"] },
  { id: "Q09", group: "人体工学", query: "轮椅无障碍通行净宽 回转区尺寸 主通道宽度", expectTitle: "室内家具", expectTerms: ["900", "1500", "1200"] },
  { id: "Q10", group: "家具图块", query: "靠墙家具图块 独立桌椅图块 基点 缩放比例", expectTitle: "室内家具", expectTerms: ["基点", "1.0"] },

  // C. 立剖面、剖透视与 Rhino 建模/轴测
  { id: "Q11", group: "正剖面", query: "正剖面 双跑楼梯 剖切线 坡屋顶 钢屋架 芬克桁架", expectTitle: "立面图", expectTerms: ["剖一见一", "芬克桁架"] },
  { id: "Q12", group: "剖透视", query: "Arctic 白模 剖透视 补建模图层 248 黑边错台 配准", expectTitle: "立面图", expectTerms: ["248,248,248", "Arctic"] },
  { id: "Q13", group: "Rhino建模", query: "Rhino 薄楼板开洞 禁用布尔相减 CreatePlanarBreps CreateExtrusion", expectTitle: "Rhino", expectTerms: ["CreatePlanarBreps", "CreateExtrusion"] },
  { id: "Q14", group: "轴测爆炸", query: "分层爆炸轴测图 竖向分离 旋转单层 漂浮构件", expectTitle: "Rhino", expectTerms: ["旋转", "漂浮构件"] },

  // D. 展板排版、A4 文本册与改图出图
  { id: "Q15", group: "展板排版", query: "A1 展板 主图名 正文 字号 20pt 16pt 图间净距", expectTitle: "建筑展板", expectTerms: ["20 pt", "16 pt", "12 mm"] },
  { id: "Q16", group: "骑马订", query: "A3 骑马订 SRA3 出血 3mm 小册子拼版", expectTitle: "建筑展板", expectTerms: ["SRA3", "3 mm"] },
  { id: "Q17", group: "改图顺序", query: "成品图抹线 白块遮错 正确改图顺序 建副本", expectTitle: "建筑展板", expectTerms: ["副本", "白块"] },

  // E. 库外盲区探测题（不计入失败，用于观察空白区）
  { id: "Q18", group: "盲区探测", query: "地下车库汽车坡道最大纵坡和缓坡段长度", expectGap: true },
  { id: "Q19", group: "盲区探测", query: "高层建筑消防车登高操作场地长度宽度距外墙距离", expectGap: true },
  { id: "Q20", group: "盲区探测", query: "幼儿园活动室最小使用面积和窗台高度规范", expectGap: true },
];

function resolveMcpAuth() {
  if (process.env.QUT_ARAG_TOKEN) {
    return {
      url: process.env.QUT_ARAG_URL || "https://cocollab.top/arag/api/mcp",
      auth: process.env.QUT_ARAG_TOKEN.startsWith("Bearer ") ? process.env.QUT_ARAG_TOKEN : `Bearer ${process.env.QUT_ARAG_TOKEN}`,
    };
  }
  const candidates = [
    path.join(os.homedir(), ".gemini", "config", "mcp_config.json"),
    path.join(os.homedir(), ".workbuddy", ".mcp.json"),
    path.join(os.homedir(), ".cursor", "mcp.json"),
  ];
  for (const fp of candidates) {
    if (!fs.existsSync(fp)) continue;
    try {
      const json = JSON.parse(fs.readFileSync(fp, "utf8"));
      const srv = json?.mcpServers?.["qut-arag"] || json?.mcpServers?.cocollab;
      const url = srv?.serverUrl || srv?.url;
      const auth = srv?.headers?.Authorization;
      if (url && auth) return { url, auth };
    } catch {}
  }
  throw new Error("未找到 QUT-ARAG MCP 令牌：请先在桌面端一键导入 MCP，或设置环境变量 QUT_ARAG_TOKEN");
}

async function callMcpTool({ url, auth }, name, args = {}) {
  const t0 = Date.now();
  const resp = await fetch(url, {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!resp.ok) throw new Error(`MCP HTTP ${resp.status}`);
  const rpc = await resp.json();
  if (rpc.error) throw new Error(rpc.error.message || "MCP Error");
  const text = rpc?.result?.content?.[0]?.text || "{}";
  return { data: JSON.parse(text), ms: Date.now() - t0 };
}

async function main() {
  const conn = resolveMcpAuth();
  console.log(`=== QUT-ARAG 20 题黄金评测开始 (${conn.url}) ===\n`);

  let posTotal = 0;
  let posPass = 0;
  let totalMs = 0;
  const failures = [];
  const gapResults = [];

  for (const c of CASES) {
    const { data, ms } = await callMcpTool(conn, "search_knowledge_base", { query: c.query, topK: 3 });
    totalMs += ms;
    const hits = data.hits || [];
    const top1 = hits[0];
    const topText = hits.map((h) => `${h.title}\n${h.content}`).join("\n");

    if (c.expectGap) {
      const topScore = top1 ? top1.score : 0;
      const topTitle = top1 ? `${top1.title} (${topScore})` : "0 命中";
      gapResults.push({ id: c.id, query: c.query, topScore, topTitle });
      console.log(`[GAP ] ${c.id} (${c.group}) | ${ms}ms | mode=${data.mode} | Top1=${topTitle}`);
      continue;
    }

    posTotal++;
    const titleOk = hits.some((h) => String(h.title || "").includes(c.expectTitle));
    const missingTerms = (c.expectTerms || []).filter((t) => !topText.toLowerCase().includes(t.toLowerCase()));
    const passed = titleOk && missingTerms.length === 0;
    if (passed) {
      posPass++;
      console.log(`[PASS] ${c.id} (${c.group}) | ${ms}ms | mode=${data.mode} | Top1=${top1?.title} (${top1?.score})`);
    } else {
      failures.push({ id: c.id, query: c.query, titleOk, missingTerms, top1: top1?.title || "无" });
      console.log(`[FAIL] ${c.id} (${c.group}) | ${ms}ms | Top1=${top1?.title || "无"} | 缺词=${missingTerms.join(",") || "标题未中"}`);
    }
  }

  const chk = await callMcpTool(conn, "get_compliance_checklist", {});
  const checklistOk = Boolean(chk.data?.usedExplicitChecklists && (chk.data?.checklists || []).length >= 1);
  console.log(`\n[CHK ] get_compliance_checklist | ${chk.ms}ms | explicit=${chk.data?.usedExplicitChecklists} | count=${chk.data?.total} | ${checklistOk ? "PASS" : "FAIL"}`);

  console.log("\n=== 评测汇总 ===");
  console.log(`正向题 Hit@3 + 关键词通过率: ${posPass}/${posTotal} (${Math.round((posPass / Math.max(1, posTotal)) * 100)}%)`);
  console.log(`平均单次检索耗时: ${Math.round(totalMs / CASES.length)} ms`);
  console.log(`交付前自检清单挂载: ${checklistOk ? "正常" : "异常"}`);
  if (failures.length) {
    console.log("需优化条目:");
    for (const f of failures) console.log(`  - ${f.id}: ${f.query} (Top1=${f.top1}, 缺=${f.missingTerms.join(",")})`);
  }
  console.log("库外盲区探测 (期望 0 命中并自动记录盲区):");
  const cleanGaps = gapResults.filter((g) => g.topScore === 0).length;
  console.log(`盲区纯净拦截率: ${cleanGaps}/${gapResults.length}`);
  for (const g of gapResults) {
    console.log(`  - ${g.id}: ${g.query} -> Top1=${g.topTitle}`);
  }
}

main().catch((err) => {
  console.error("评测执行失败:", err.message || err);
  process.exit(1);
});
