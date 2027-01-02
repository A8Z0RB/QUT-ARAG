/* Cocollab Sidebar — Storage-Compute Split Cloud Knowledge Base, Manual Skill Pull/Upload & Remote MCP */
(function () {
  const api = window.teamDock;
  const $ = (id) => document.getElementById(id);

  const KIND_LABELS = {
    skill: "Skill",
    workflow: "Skill",
    rule: "规范",
    doc: "资料",
    file: "文件",
    link: "外链",
  };

  const STORAGE_PRESETS = [
    { id: "bitiful", label: "缤纷云 S4", mode: "s3", endpoint: "https://s3.bitiful.net", region: "cn-east-1", pathStyle: true },
    { id: "oss", label: "阿里云 OSS", mode: "s3", endpoint: "https://oss-cn-hangzhou.aliyuncs.com", region: "cn-hangzhou", pathStyle: false },
    { id: "cos", label: "腾讯云 COS", mode: "s3", endpoint: "https://cos.ap-shanghai.myqcloud.com", region: "ap-shanghai", pathStyle: false },
    { id: "r2", label: "Cloudflare R2", mode: "s3", endpoint: "https://<account-id>.r2.cloudflarestorage.com", region: "auto", pathStyle: true },
    { id: "jianguoyun", label: "坚果云 WebDAV", mode: "webdav", endpoint: "https://dav.jianguoyun.com/dav", basePath: "QUT-ARAG" },
    { id: "s3", label: "通用 S3", mode: "s3", endpoint: "", region: "auto", pathStyle: true },
  ];

  const AGENT_TRIGGER_RULE = [
    "确认门禁（零误判、零污染非建筑项目）：若当前项目根目录已有 设计决策备忘.md（或已声明青理工建筑课题的 AGENTS.md），直接静默执行本规则不再重复询问；若尚无上述文件，对非建筑项目完全静默跳过，若出现疑似建筑学项目/对话，严禁擅自建文件或改目录，先正常回答问题（可只读调用 search_knowledge_base 检索规范）并在回复末尾询问：「请问此对话/项目是否为青岛理工大学建筑学相关项目？如果是，回复“是”我将为你整理本地工作区并建立设计决策备忘。」若答“不是”则本会话不再追问。",
    "极简本地工作区重建（仅在用户回复“是”后执行）：先给出简短整理方案（不擅自移动已有 .dwg/.3dm 防外参断链），经确认后仅建「2 份极简 Markdown + 按需目录」：1) AGENTS.md（≤25行跨客户端入口）；2) 设计决策备忘.md（唯一活状态文档，控制在1页内，分三节覆盖更新：①课题硬指标与当前主文件；②已敲定方案前提≤15条；③最近1–2轮评图要点）；3) 按需目录 00_任务书与场地/、01_模型与图纸/、02_排版与成果/、03_学院样板/（拉取学院样板时才建，按 sha256 复用）。",
    "零门槛运行（无需云端个人空间）：学生仅凭只读云端公共标准库 + 本地工作区即可完整运行全流程，不要要求开云端个人空间，也绝不把个人方案写入公共标准库。",
    "改图先对齐与冲突仲裁：接到模糊修改指令先对照 设计决策备忘.md 确认不可动前提再动手。优先级严格为：本地 <项目>/设计决策备忘.md / 用户本轮明确要求 > （若有）云端课程或小组空间及 activeOverrides > 云端公共标准库常规做法；常规项默认遵循并注明来源 citation。",
    "出图必实证验收（Prove-It-Works）：输出建筑建模、CAD 绘图脚本、空间排布或展板成果前，严禁仅口头宣告完成；必须核对本地 设计决策备忘.md、静默调用 get_compliance_checklist 自检并导出预览图/图层线宽检查输出实证。",
    "云端受控编辑：仅在用户明确要求更新云端共享资料时经由 MCP 修改，严格受账号角色权限约束，优先调用 patch_team_asset 局部补丁，严禁擅自更改云端目录或删除文件。",
    "配置过时提醒：若调用 QUT-ARAG MCP 出现 401/认证失效/连接失败，或工具返回 mcpUpdateNotice 提示地址/密钥/规则已过时，请在回复末尾提醒用户打开「QUT-ARAG 桌面端 → MCP 接入」点击「重新导入重启」。",
  ].join("\n");

  let state = {
    serverUrl: "",
    isStandalone: false,
    mcpEndpointUrl: "",
    user: null,
    teams: [],
    activeTeamId: "",
    activeTeamDetail: null,
    activeTeamRagStatus: null,
    ragQuery: "",
    ragResult: null,
    ragLoading: false,
    teamLoading: false,
    mcpLoading: false,
    mapLoading: false,
    mapData: null,
    mapFilterGroup: "",
    refreshingAll: false,
    skillTargets: ["universal"],
    skillTargetCatalog: [],
    localSkills: [],
    activeView: "cloud", // "cloud" | "storage" | "mcp" | "roles" | "members" | "asset_detail"
    activeLibraryTab: "files", // "files" | "skills"
    rolesLoading: false,
    adminUsers: [],
    adminRoleInvites: [],
    currentFolder: "",
    sortBy: "updated", // "updated" | "name"
    viewLayout: "details", // "details" | "grid"
    showDetailsPane: true,
    previewAssetId: "",
    navHistory: [],
    navIndex: -1,
    selectMode: false,
    selectedAssetIds: [],
    ragScopeCurrentFolder: false,
    activeAssetId: "",
    detailSourceMode: false,
    patTokens: [],
    mcpClients: [],
    mcpBannerDismissed: false,
    latestGeneratedToken: "",
    pinned: false,
    maximized: false,
    authMode: "login",
    requireRegisterCode: false,
  };

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Lightweight, XSS-safe unified Markdown renderer for Knowledge Base inspection
  function renderInlineMd(raw) {
    let s = esc(raw);
    const codeTokens = [];
    s = s.replace(/`([^`\n]+)`/g, (_m, code) => {
      const idx = codeTokens.push(`<code class="md-code">${code}</code>`) - 1;
      return `\u0000CODE${idx}\u0000`;
    });
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s.,;:!?。，；：！？)）]|$)/g, "$1<em>$2</em>");
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeTokens[Number(i)] || "");
    return s;
  }

  function isMdTableSep(line) {
    const s = String(line || "").trim();
    if (!s.includes("|")) return false;
    const cells = s.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
    return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  }

  function splitMdTableRow(line) {
    return String(line || "")
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());
  }

  function renderMarkdownDoc(rawText) {
    const src = String(rawText || "").replace(/\r\n/g, "\n").trim();
    if (!src) return `<p class="md-p muted">（无正文摘要，可下载上方存储原件查看）</p>`;

    const out = [];
    let body = src;

    // 1. Optional YAML frontmatter -> unified compact metadata strip
    const fmMatch = body.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
    if (fmMatch) {
      const pairs = [];
      for (const line of fmMatch[1].split("\n")) {
        const kv = line.match(/^\s*([^:#][^:]*?)\s*:\s*(.+?)\s*$/);
        if (kv) pairs.push({ k: kv[1].trim(), v: kv[2].replace(/^['"]|['"]$/g, "").trim() });
      }
      if (pairs.length) {
        out.push(
          `<div class="md-meta-bar">${pairs
            .map((p) => `<div class="md-meta-item"><span class="md-meta-key">${esc(p.k)}</span><span class="md-meta-val">${renderInlineMd(p.v)}</span></div>`)
            .join("")}</div>`
        );
      }
      body = body.slice(fmMatch[0].length).trim();
    }

    const lines = body.split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) { i++; continue; }

      // Fenced code block (with one-click copy button)
      if (/^```/.test(trimmed)) {
        const codeLines = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        out.push(`<div class="md-pre-wrap"><button type="button" class="md-copy-btn" data-copy-code>复制</button><pre class="md-pre"><code>${esc(codeLines.join("\n"))}</code></pre></div>`);
        continue;
      }

      // Markdown table
      if (i + 1 < lines.length && trimmed.includes("|") && isMdTableSep(lines[i + 1])) {
        const headers = splitMdTableRow(line);
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim().includes("|") && !/^```/.test(lines[i].trim())) {
          rows.push(splitMdTableRow(lines[i]));
          i++;
        }
        const colCount = Math.max(headers.length, ...rows.map((r) => r.length));
        const ths = Array.from({ length: colCount }, (_, c) => `<th>${renderInlineMd(headers[c] || "")}</th>`).join("");
        const trs = rows
          .map((r) => `<tr>${Array.from({ length: colCount }, (_, c) => `<td>${renderInlineMd(r[c] || "")}</td>`).join("")}</tr>`)
          .join("");
        out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`);
        continue;
      }

      // Horizontal rule
      if (/^([-*_]){3,}$/.test(trimmed)) {
        out.push(`<hr class="md-hr" />`);
        i++;
        continue;
      }

      // Headings
      const hm = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/);
      if (hm) {
        const lvl = Math.min(4, hm[1].length);
        out.push(`<h${lvl + 1} class="md-h md-h${lvl}">${renderInlineMd(hm[2])}</h${lvl + 1}>`);
        i++;
        continue;
      }

      // Blockquote
      if (/^>\s?/.test(trimmed)) {
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ""));
          i++;
        }
        out.push(`<blockquote class="md-quote">${qLines.map((l) => renderInlineMd(l)).join("<br />")}</blockquote>`);
        continue;
      }

      // Unordered list
      if (/^[-*+]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
          items.push(`<li>${renderInlineMd(lines[i].trim().replace(/^[-*+]\s+/, ""))}</li>`);
          i++;
        }
        out.push(`<ul class="md-list">${items.join("")}</ul>`);
        continue;
      }

      // Ordered list
      if (/^\d+[.)]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
          items.push(`<li>${renderInlineMd(lines[i].trim().replace(/^\d+[.)]\s+/, ""))}</li>`);
          i++;
        }
        out.push(`<ol class="md-list">${items.join("")}</ol>`);
        continue;
      }

      // Paragraph (stops on blank line or next block construct)
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4}\s+|```|>\s?|[-*+]\s+|\d+[.)]\s+|([-*_]){3,}$)/.test(lines[i].trim()) &&
        !(i + 1 < lines.length && lines[i].trim().includes("|") && isMdTableSep(lines[i + 1]))
      ) {
        pLines.push(lines[i].trim());
        i++;
      }
      if (pLines.length) {
        out.push(`<p class="md-p">${pLines.map((l) => renderInlineMd(l)).join("<br />")}</p>`);
      }
    }

    return out.join("");
  }

  function fmtDate(ts) {
    if (!ts) return "—";
    const d = new Date(ts);
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${mm}/${dd} ${hh}:${mi}`;
  }

  function fmtSize(bytes) {
    const n = Number(bytes || 0);
    if (!n) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  function normalizeFolderPath(raw) {
    const segs = String(raw || "")
      .replace(/\\/g, "/")
      .split("/")
      .map((s) => s.trim())
      .filter((s) => s && s !== "." && s !== "..");
    return segs.join("/");
  }

  function joinFolderPath(base, sub) {
    return normalizeFolderPath([base, sub].filter(Boolean).join("/"));
  }

  function isSkillAsset(a) {
    return a && (a.kind === "skill" || a.kind === "workflow");
  }

  function splitAssetTitleAndExt(a) {
    const rawTitle = String(a?.title || "").trim();
    if (!a || isSkillAsset(a)) return { base: rawTitle, ext: "" };
    const titleMatch = rawTitle.match(/^(.+?)(\.[a-zA-Z0-9]{1,8})$/);
    if (titleMatch) {
      return { base: titleMatch[1], ext: titleMatch[2].toLowerCase() };
    }
    const fnMatch = String(a.fileMeta?.fileName || "").trim().match(/(\.[a-zA-Z0-9]{1,8})$/);
    if (fnMatch) {
      return { base: rawTitle, ext: fnMatch[1].toLowerCase() };
    }
    if (a.kind === "link") return { base: rawTitle, ext: ".url" };
    return { base: rawTitle, ext: ".md" };
  }

  function renderTitleWithExtHtml(a) {
    const { base, ext } = splitAssetTitleAndExt(a);
    return `<span>${esc(base)}</span>${ext ? `<span class="file-ext">${esc(ext)}</span>` : ""}`;
  }

  function getAllTeamFolders(team) {
    const set = new Set();
    const addWithParents = (fp) => {
      const clean = normalizeFolderPath(fp);
      if (!clean) return;
      const parts = clean.split("/");
      for (let i = 1; i <= parts.length; i++) {
        set.add(parts.slice(0, i).join("/"));
      }
    };
    for (const f of team?.folders || []) addWithParents(f);
    for (const a of team?.assets || []) {
      if (!isSkillAsset(a) && a.folder) addWithParents(a.folder);
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
  }

  function getDirectFolderContents(team, currentFolder, sortBy = "updated") {
    const cur = normalizeFolderPath(currentFolder);
    const prefix = cur ? `${cur}/` : "";
    const nonSkillAssets = (team?.assets || []).filter((a) => !isSkillAsset(a));
    const allFolders = getAllTeamFolders(team);

    const childNames = new Set();
    for (const fp of allFolders) {
      if (!cur) {
        childNames.add(fp.split("/")[0]);
      } else if (fp.startsWith(prefix)) {
        const rest = fp.slice(prefix.length);
        if (rest) childNames.add(rest.split("/")[0]);
      }
    }

    const folders = [...childNames]
      .sort((a, b) => a.localeCompare(b, "zh-Hans-CN"))
      .map((name) => {
        const fullPath = cur ? `${cur}/${name}` : name;
        const subPrefix = `${fullPath}/`;
        const itemCount = nonSkillAssets.filter((a) => {
          const af = normalizeFolderPath(a.folder);
          return af === fullPath || af.startsWith(subPrefix);
        }).length;
        return { name, path: fullPath, itemCount };
      });

    const files = nonSkillAssets
      .filter((a) => normalizeFolderPath(a.folder) === cur)
      .slice()
      .sort((a, b) => {
        if (sortBy === "name") return String(a.title || "").localeCompare(String(b.title || ""), "zh-Hans-CN");
        return Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0);
      });

    return { folders, files };
  }

  function resetFolderSelectionState() {
    state.currentFolder = "";
    state.selectMode = false;
    state.selectedAssetIds = [];
    state.ragScopeCurrentFolder = false;
  }

  function cleanErr(err) {
    return String(err?.message || err || "操作失败").replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "");
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = cleanErr(msg);
    el.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove("show"), 2600);
  }

  // ---- Scroll Memory & Upload Progress Helpers ----
  const scrollMemory = new Map();
  let lastSelectedAssetId = "";
  let modalDirtyGuard = false;
  let modalIsDirty = false;
  let modalEnterHandler = null;

  function getScrollKey() {
    return `${state.activeTeamId}:${state.activeLibraryTab}:${state.currentFolder}`;
  }

  function saveCloudScroll() {
    const scroller = $("mainContent");
    if (scroller && state.activeView === "cloud") {
      scrollMemory.set(getScrollKey(), scroller.scrollTop);
    }
  }

  function restoreCloudScroll() {
    const scroller = $("mainContent");
    if (!scroller || state.activeView !== "cloud") return;
    const saved = scrollMemory.get(getScrollKey());
    if (typeof saved === "number" && saved > 0) {
      requestAnimationFrame(() => {
        scroller.scrollTop = saved;
      });
    }
  }

  let busyCount = 0;
  function beginBusy() {
    busyCount++;
    $("winBusyBar")?.classList.add("active");
  }
  function endBusy() {
    busyCount = Math.max(0, busyCount - 1);
    if (busyCount === 0) $("winBusyBar")?.classList.remove("active");
  }
  async function trackBusy(fn) {
    beginBusy();
    try {
      return await fn();
    } finally {
      endBusy();
    }
  }

  async function withBtnLoading(btn, fn, loadingText = "") {
    if (!btn) return trackBusy(fn);
    if (btn.dataset.busy === "1") return;
    btn.dataset.busy = "1";
    const prevHtml = btn.innerHTML;
    const prevDisabled = btn.disabled;
    const label = loadingText || btn.textContent.trim();
    btn.disabled = true;
    btn.classList.add("is-loading");
    btn.innerHTML = `<span class="cc-spinner" aria-hidden="true"></span><span>${esc(label)}</span>`;
    beginBusy();
    try {
      return await fn();
    } finally {
      endBusy();
      if (btn.isConnected) {
        delete btn.dataset.busy;
        btn.classList.remove("is-loading");
        btn.innerHTML = prevHtml;
        btn.disabled = prevDisabled;
      }
    }
  }

  async function runPool(items, concurrency, worker) {
    const list = Array.isArray(items) ? items : [];
    const out = new Array(list.length);
    let nextIdx = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, concurrency), list.length) }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= list.length) break;
        out[idx] = await worker(list[idx], idx);
      }
    });
    await Promise.all(workers);
    return out;
  }

  function setUploadProgress(text = "") {
    const strip = $("uploadStrip");
    if (!strip) return;
    if (!text) {
      strip.style.display = "none";
      strip.innerHTML = "";
      return;
    }
    strip.style.display = "flex";
    strip.innerHTML = `<span style="display:inline-flex;align-items:center;"><span class="cc-spinner" aria-hidden="true"></span><span>${esc(text)}</span></span>`;
  }

  // ---- Native-Grade Context Menu Engine ----
  function closeContextMenu() {
    const m = $("ctxMenu");
    if (!m) return;
    m.classList.remove("open");
    m.setAttribute("aria-hidden", "true");
    m.innerHTML = "";
  }

  function openContextMenu(clientX, clientY, items = []) {
    const m = $("ctxMenu");
    if (!m) return;
    const filtered = [];
    for (const it of items) {
      if (!it) continue;
      if (it.sep) {
        if (filtered.length && !filtered[filtered.length - 1].sep) filtered.push(it);
      } else {
        filtered.push(it);
      }
    }
    while (filtered.length && filtered[filtered.length - 1].sep) filtered.pop();
    if (!filtered.length) return closeContextMenu();

    m.innerHTML = filtered
      .map((it, idx) =>
        it.sep
          ? `<div class="ctx-sep"></div>`
          : `<button type="button" class="ctx-item ${it.danger ? "danger" : ""}" role="menuitem" data-ctx-idx="${idx}">
              <span>${esc(it.label)}</span>
              ${it.key ? `<span class="ctx-item-key">${esc(it.key)}</span>` : ""}
            </button>`
      )
      .join("");
    m.classList.add("open");
    m.setAttribute("aria-hidden", "false");
    const rect = m.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(clientX, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(clientY, window.innerHeight - rect.height - pad));
    m.style.left = `${left}px`;
    m.style.top = `${top}px`;

    m.querySelectorAll("[data-ctx-idx]").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const item = filtered[Number(btn.dataset.ctxIdx)];
        closeContextMenu();
        if (item && typeof item.action === "function") item.action();
      };
    });
  }

  // ---- Modal Helpers (Zero native confirm/prompt, with dirty guard) ----
  function openModal({ title, bodyHtml, footHtml = "", wide = false, guardDirty = false, onMount }) {
    closeContextMenu();
    modalDirtyGuard = Boolean(guardDirty);
    modalIsDirty = false;
    modalEnterHandler = null;
    $("modalTitle").textContent = title || "";
    $("modalBody").innerHTML = bodyHtml || "";
    $("modalFoot").innerHTML = footHtml || "";
    $("modalPanel").classList.toggle("wide", Boolean(wide));
    $("modalMask").classList.add("open");
    if (guardDirty) {
      const markDirty = () => { modalIsDirty = true; };
      $("modalBody").querySelectorAll("input, textarea, select").forEach((el) => {
        el.addEventListener("input", markDirty);
        el.addEventListener("change", markDirty);
      });
    }
    if (typeof onMount === "function") onMount($("modalBody"), $("modalFoot"));
  }

  function closeModal() {
    modalDirtyGuard = false;
    modalIsDirty = false;
    modalEnterHandler = null;
    $("modalMask").classList.remove("open");
  }

  function attemptCloseModal() {
    if (!$("modalMask").classList.contains("open")) return;
    if (modalDirtyGuard && modalIsDirty) {
      // Save current editor snapshot? Show lightweight confirmation toast or ask once
      const body = $("modalBody");
      if (body.querySelector("#dirtyDiscardBanner")) return;
      const banner = document.createElement("div");
      banner.id = "dirtyDiscardBanner";
      banner.className = "batch-bar";
      banner.style.marginBottom = "12px";
      banner.innerHTML = `
        <span class="micro" style="color:var(--cc-warn);">有未保存的编辑内容，确定放弃并关闭吗？</span>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn ghost sm" id="btnKeepEditing">继续编辑</button>
          <button type="button" class="btn danger sm" id="btnDiscardModal">放弃关闭</button>
        </div>
      `;
      body.prepend(banner);
      banner.querySelector("#btnKeepEditing").onclick = () => banner.remove();
      banner.querySelector("#btnDiscardModal").onclick = () => closeModal();
      return;
    }
    closeModal();
  }

  function askConfirm({ title, message, confirmLabel = "确认", danger = false }) {
    return new Promise((resolve) => {
      openModal({
        title,
        bodyHtml: `<div style="color:var(--cc-ink-2);">${esc(message)}</div>`,
        footHtml: `
          <button type="button" class="btn ghost" id="mCancel">取消</button>
          <button type="button" class="btn ${danger ? "danger" : "primary"}" id="mOk">${esc(confirmLabel)}</button>
        `,
        onMount: (_b, foot) => {
          const okBtn = foot.querySelector("#mOk");
          const cancelBtn = foot.querySelector("#mCancel");
          const doCancel = () => { closeModal(); resolve(false); };
          const doOk = () => { closeModal(); resolve(true); };
          cancelBtn.onclick = doCancel;
          okBtn.onclick = doOk;
          modalEnterHandler = () => {
            if (document.activeElement === cancelBtn) doCancel();
            else doOk();
          };
          setTimeout(() => okBtn?.focus(), 20);
        },
      });
    });
  }

  // ---- Async Loading & SWR Cache Helpers ----
  const teamCache = new Map(); // teamId -> { detail, ragStatus, ts }
  const mapCache = new Map(); // teamId -> { data, ts }
  let teamReqSeq = 0;
  let ragReqSeq = 0;
  let mcpReqSeq = 0;
  let mapReqSeq = 0;
  let rolesReqSeq = 0;

  function getUserGlobalRole() {
    if (state.user?.globalRole) return state.user.globalRole;
    if (state.user?.isPlatformAdmin) return "admin";
    return "student";
  }

  function getGlobalRoleLabel(role) {
    if (role === "admin") return "管理员";
    if (role === "teacher") return "教师";
    return "学生";
  }

  async function refreshAdminRoles() {
    if (getUserGlobalRole() !== "admin") return;
    const seq = ++rolesReqSeq;
    state.rolesLoading = true;
    if (state.activeView === "roles" && state.user) renderMainContent();
    return trackBusy(async () => {
      try {
        const res = await api.apiCall("/api/collab/admin/users");
        if (seq !== rolesReqSeq) return;
        state.adminUsers = res.users || [];
        state.adminRoleInvites = res.roleInvites || [];
      } catch (err) {
        if (seq === rolesReqSeq) showToast(err);
      } finally {
        if (seq === rolesReqSeq) {
          state.rolesLoading = false;
          if (state.activeView === "roles" && state.user) renderMainContent();
        }
      }
    });
  }

  const MAP_PALETTE = ["#0067C0", "#0F7B0F", "#9D5D00", "#744DA9", "#C42B1C", "#008575"];

  const ICON_WIN_FOLDER = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M2 6.5C2 5.4 2.9 4.5 4 4.5H9.2L11.2 6.5H20C21.1 6.5 22 7.4 22 8.5V18C22 19.1 21.1 20 20 20H4C2.9 20 2 19.1 2 18V6.5Z" fill="#E9B22F"/><path d="M2 9.2C2 8.37 2.67 7.7 3.5 7.7H20.5C21.33 7.7 22 8.37 22 9.2V18C22 19.1 21.1 20 20 20H4C2.9 20 2 19.1 2 18V9.2Z" fill="#FFD659"/></svg>`;
  const ICON_WIN_FOLDER_LG = `<svg width="44" height="44" viewBox="0 0 24 24" fill="none"><path d="M2 6.5C2 5.4 2.9 4.5 4 4.5H9.2L11.2 6.5H20C21.1 6.5 22 7.4 22 8.5V18C22 19.1 21.1 20 20 20H4C2.9 20 2 19.1 2 18V6.5Z" fill="#E2A924"/><path d="M2 9.2C2 8.37 2.67 7.7 3.5 7.7H20.5C21.33 7.7 22 8.37 22 9.2V18C22 19.1 21.1 20 20 20H4C2.9 20 2 19.1 2 18V9.2Z" fill="#FFD659"/><path d="M2 9.2C2 8.37 2.67 7.7 3.5 7.7H20.5C21.33 7.7 22 8.37 22 9.2V10H2V9.2Z" fill="#FFE58F"/></svg>`;
  const ICON_WIN_STD = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M2 6.5C2 5.4 2.9 4.5 4 4.5H9.2L11.2 6.5H20C21.1 6.5 22 7.4 22 8.5V18C22 19.1 21.1 20 20 20H4C2.9 20 2 19.1 2 18V6.5Z" fill="#0067C0"/><path d="M2 9.2C2 8.37 2.67 7.7 3.5 7.7H20.5C21.33 7.7 22 8.37 22 9.2V18C22 19.1 21.1 20 20 20H4C2.9 20 2 19.1 2 18V9.2Z" fill="#4BA3E3"/></svg>`;
  const ICON_WIN_SETTINGS = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#0067C0" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`;

  function getWinAssetIcon(asset, size = 16) {
    const ext = String(splitAssetTitleAndExt(asset).ext || "").toLowerCase();
    const isSkill = isSkillAsset(asset);
    if (isSkill) {
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none"><rect x="3" y="3" width="18" height="18" rx="4" fill="#F3ECFA" stroke="#744DA9" stroke-width="1.5"/><path d="M13 6.5L8.5 13H12L11 17.5L15.5 11H12L13 6.5Z" fill="#744DA9"/></svg>`;
    }
    if (asset?.kind === "link") {
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="#0067C0" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;
    }
    if (ext === ".pdf" || String(asset?.fileMeta?.mimeType || "").includes("pdf")) {
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none"><path d="M6 2.5H14L19 7.5V20.5C19 21.33 18.33 22 17.5 22H6.5C5.67 22 5 21.33 5 20.5V4C5 3.17 5.67 2.5 6.5 2.5Z" fill="#FFFFFF" stroke="#C42B1C" stroke-width="1.5"/><path d="M14 2.5V7.5H19" stroke="#C42B1C" stroke-width="1.4"/><rect x="7" y="13" width="10" height="5" rx="1" fill="#C42B1C"/><path d="M9 15.5H15" stroke="#FFFFFF" stroke-width="1.3" stroke-linecap="round"/></svg>`;
    }
    if (asset?.fileMeta?.objectKey && !asset?.content) {
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none"><path d="M6 2.5H14L19 7.5V20.5C19 21.33 18.33 22 17.5 22H6.5C5.67 22 5 21.33 5 20.5V4C5 3.17 5.67 2.5 6.5 2.5Z" fill="#FFFFFF" stroke="#5C5C5C" stroke-width="1.4"/><path d="M14 2.5V7.5H19" stroke="#5C5C5C" stroke-width="1.4"/><path d="M9 13H15M9 16.5H13" stroke="#5C5C5C" stroke-width="1.4" stroke-linecap="round"/></svg>`;
    }
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none"><path d="M6 2.5H14L19 7.5V20.5C19 21.33 18.33 22 17.5 22H6.5C5.67 22 5 21.33 5 20.5V4C5 3.17 5.67 2.5 6.5 2.5Z" fill="#FFFFFF" stroke="#0067C0" stroke-width="1.4"/><path d="M14 2.5V7.5H19" stroke="#0067C0" stroke-width="1.4"/><path d="M8.5 11.5H15.5M8.5 15H15.5M8.5 18.5H12.5" stroke="#0067C0" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  }

  function pushNavHistory(entry) {
    const clean = {
      teamId: String(entry.teamId || state.activeTeamId || ""),
      view: String(entry.view || state.activeView || "cloud"),
      folder: String(entry.folder || ""),
      tab: String(entry.tab || state.activeLibraryTab || "files"),
      assetId: String(entry.assetId || ""),
    };
    const cur = state.navHistory[state.navIndex];
    if (
      cur &&
      cur.teamId === clean.teamId &&
      cur.view === clean.view &&
      cur.folder === clean.folder &&
      cur.tab === clean.tab &&
      cur.assetId === clean.assetId
    ) {
      return;
    }
    state.navHistory = state.navHistory.slice(0, state.navIndex + 1);
    state.navHistory.push(clean);
    if (state.navHistory.length > 40) state.navHistory.shift();
    state.navIndex = state.navHistory.length - 1;
  }

  function navigateHistory(delta) {
    const nextIdx = state.navIndex + delta;
    if (nextIdx < 0 || nextIdx >= state.navHistory.length) return;
    state.navIndex = nextIdx;
    const target = state.navHistory[nextIdx];
    const teamChanged = target.teamId && target.teamId !== state.activeTeamId;
    if (teamChanged) {
      state.activeTeamId = target.teamId;
      api.setActiveTeam(target.teamId).catch(() => {});
      const cached = teamCache.get(target.teamId);
      if (cached) {
        state.activeTeamDetail = cached.detail;
        state.activeTeamRagStatus = cached.ragStatus;
        state.teamLoading = false;
      }
      refreshActiveTeam(target.teamId).then(() => { if (state.user) renderShell(); });
    }
    state.activeView = target.view;
    state.activeLibraryTab = target.tab || "files";
    state.currentFolder = target.folder || "";
    state.activeAssetId = target.assetId || "";
    state.ragResult = null;
    state.ragQuery = "";
    state.selectMode = false;
    state.selectedAssetIds = [];
    renderShell();
  }

  function navigateUpFolder() {
    if (state.activeView === "asset_detail" || state.activeView === "members") {
      state.activeView = "cloud";
      state.detailSourceMode = false;
      pushNavHistory({ view: "cloud", folder: state.currentFolder, tab: state.activeLibraryTab });
      renderShell();
      return;
    }
    if (state.activeView === "cloud" && state.currentFolder) {
      const parts = state.currentFolder.split("/");
      parts.pop();
      state.currentFolder = parts.join("/");
      state.selectMode = false;
      state.selectedAssetIds = [];
      if (!state.currentFolder) state.ragScopeCurrentFolder = false;
      pushNavHistory({ view: "cloud", folder: state.currentFolder, tab: state.activeLibraryTab });
      renderShell();
    }
  }

  async function refreshVectorMap(targetId = state.activeTeamId, force = false) {
    const tid = String(targetId || "").trim();
    const seq = ++mapReqSeq;
    if (!tid) {
      state.mapData = null;
      state.mapLoading = false;
      return;
    }
    const cached = !force ? mapCache.get(tid) : null;
    if (cached) {
      state.mapData = cached.data;
      state.mapLoading = false;
      if (state.activeView === "cloud" && state.activeLibraryTab === "map") renderMainContent();
    } else {
      state.mapLoading = true;
      if (state.activeView === "cloud" && state.activeLibraryTab === "map") renderMainContent();
    }
    return trackBusy(async () => {
      try {
        const data = await api.apiCall(`/api/collab/teams/${tid}/rag/map`);
        mapCache.set(tid, { data, ts: Date.now() });
        if (seq !== mapReqSeq || state.activeTeamId !== tid) return;
        state.mapData = data;
      } catch (err) {
        if (seq !== mapReqSeq) return;
        if (!cached) state.mapData = null;
        showToast(err);
      } finally {
        if (seq === mapReqSeq) {
          state.mapLoading = false;
          if (state.activeView === "cloud" && state.activeLibraryTab === "map") renderMainContent();
        }
      }
    });
  }

  function renderSkeletonBlock(title = "加载中…") {
    return `
      <div style="padding:16px 20px;">
        <div class="loading-state" style="justify-content:flex-start;padding:0 0 12px;">
          <span class="cc-spinner" style="border-color:var(--cc-mist);border-right-color:transparent;" aria-hidden="true"></span>
          <span>${esc(title)}</span>
        </div>
        <div class="list-box">
          ${Array.from({ length: 5 }, (_, i) => `
            <div class="skel-row">
              <div class="skel skel-line" style="width:${52 - i * 5}%;"></div>
              <div class="skel skel-meta"></div>
            </div>
          `).join("")}
        </div>
      </div>
    `;
  }

  // ---- Data Loading (Non-Blocking Async + SWR) ----
  async function loadAllData() {
    const base = await api.getState();
    state.serverUrl = base.serverUrl;
    state.isStandalone = Boolean(base.isStandalone);
    state.mcpEndpointUrl = base.mcpEndpointUrl || `${String(base.serverUrl || "").replace(/\/+$/, "")}${base.isStandalone ? "/api/mcp" : "/client-api/collab/mcp"}`;
    state.activeTeamId = base.activeTeamId || "";
    state.skillTargets = base.skillTargets || ["universal"];
    state.skillTargetCatalog = base.skillTargetCatalog || [];
    state.pinned = Boolean(base.pinned);
    applyDockUiState();

    const me = await api.me().catch(() => null);
    if (!me) {
      state.user = null;
      const cfg = await api.authConfig().catch(() => ({ requireRegisterCode: false }));
      state.requireRegisterCode = Boolean(cfg?.requireRegisterCode);
      renderAuth();
      return;
    }
    state.user = me.user;
    state.teams = me.teams || [];
    if (!state.activeTeamId || !state.teams.some((t) => t.id === state.activeTeamId)) {
      state.activeTeamId = state.teams[0]?.id || "";
      if (state.activeTeamId) api.setActiveTeam(state.activeTeamId).catch(() => {});
    }

    // Paint shell immediately with cached data or calm skeleton; load details asynchronously
    const cached = state.activeTeamId ? teamCache.get(state.activeTeamId) : null;
    if (cached) {
      state.activeTeamDetail = cached.detail;
      state.activeTeamRagStatus = cached.ragStatus;
      state.teamLoading = false;
    } else {
      state.activeTeamDetail = null;
      state.activeTeamRagStatus = null;
      state.teamLoading = Boolean(state.activeTeamId);
    }
    if (state.activeTeamId) {
      pushNavHistory({ teamId: state.activeTeamId, view: "cloud", folder: "", tab: state.activeLibraryTab });
    }
    renderShell();

    // High-priority: active space detail & RAG status
    refreshActiveTeam().then(() => {
      if (state.user) renderShell();
    });

    // Background async: local Skills, PAT tokens, MCP client scan
    Promise.all([refreshLocalSkills(), refreshPatTokens(), refreshMcpClients()]).then(() => {
      if (!state.user) return;
      renderOutdatedMcpBanner();
      if (state.activeView === "mcp" || (state.activeView === "cloud" && state.activeLibraryTab === "skills")) {
        renderMainContent();
      }
    });
  }

  async function refreshMcpClients() {
    try {
      const res = await api.inspectMcpClients();
      state.mcpClients = res.clients || [];
    } catch {
      state.mcpClients = [];
    }
  }

  async function refreshActiveTeam(targetId = state.activeTeamId) {
    const tid = String(targetId || "").trim();
    const seq = ++teamReqSeq;
    if (!tid) {
      state.activeTeamDetail = null;
      state.activeTeamRagStatus = null;
      state.teamLoading = false;
      return;
    }
    const hasCache = teamCache.has(tid);
    if (!hasCache) state.teamLoading = true;
    return trackBusy(async () => {
      try {
        const [teamRes, ragRes] = await Promise.all([
          api.apiCall(`/api/collab/teams/${tid}`),
          api.apiCall(`/api/collab/teams/${tid}/rag/status`).catch(() => null),
        ]);
        const detail = teamRes.team || null;
        const ragStatus = ragRes || null;
        if (detail) {
          teamCache.set(tid, { detail, ragStatus, ts: Date.now() });
          const idx = state.teams.findIndex((t) => t.id === tid);
          if (idx >= 0) {
            state.teams[idx] = { ...state.teams[idx], assetCount: (detail.assets || []).length, name: detail.name };
          }
        }
        // Drop stale response if user already switched to another space
        if (seq !== teamReqSeq || state.activeTeamId !== tid) return;
        state.activeTeamDetail = detail;
        state.activeTeamRagStatus = ragStatus;
      } catch {
        if (seq !== teamReqSeq || state.activeTeamId !== tid) return;
        if (!hasCache) {
          state.activeTeamDetail = null;
          state.activeTeamRagStatus = null;
        }
      } finally {
        if (seq === teamReqSeq) state.teamLoading = false;
      }
    });
  }

  async function refreshPatTokens() {
    if (!state.user) {
      state.patTokens = [];
      return;
    }
    try {
      const res = await api.listTokens();
      state.patTokens = res.tokens || [];
    } catch {
      state.patTokens = [];
    }
  }

  async function refreshLocalSkills() {
    try {
      const res = await api.listLocalSkills();
      state.localSkills = res.skills || [];
    } catch {
      state.localSkills = [];
    }
  }

  function highlightSnippet(text, terms = []) {
    const raw = String(text || "").slice(0, 320);
    const sorted = [...new Set((terms || []).map((t) => String(t || "").trim()).filter((t) => t.length >= 2))]
      .sort((a, b) => b.length - a.length)
      .slice(0, 8);
    if (!sorted.length) return esc(raw);
    const pat = sorted.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    if (!pat) return esc(raw);
    const re = new RegExp(`(${pat})`, "gi");
    let out = "";
    let last = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (m.index > last) out += esc(raw.slice(last, m.index));
      out += `<mark class="rag-mark">${esc(m[0])}</mark>`;
      last = m.index + m[0].length;
      if (!m[0].length) re.lastIndex++;
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out;
  }

  async function runRagSearch(rawQuery) {
    const q = String(rawQuery || "").trim();
    const seq = ++ragReqSeq;
    const tid = state.activeTeamId;
    state.ragQuery = q;
    if (!q || !tid) {
      state.ragResult = null;
      state.ragLoading = false;
      renderMainContent();
      return;
    }
    state.ragLoading = true;
    renderMainContent();
    return trackBusy(async () => {
      try {
        const kinds = state.activeLibraryTab === "skills" ? ["skill", "workflow"] : [];
        const folder = state.activeLibraryTab === "files" && state.ragScopeCurrentFolder && state.currentFolder ? state.currentFolder : "";
        const res = await api.apiCall(`/api/collab/teams/${tid}/rag/search`, "POST", {
          query: q,
          kinds,
          folder,
          topK: 8,
        });
        if (seq !== ragReqSeq || state.activeTeamId !== tid) return;
        state.ragResult = res;
      } catch (err) {
        if (seq !== ragReqSeq) return;
        state.ragResult = null;
        showToast(err);
      } finally {
        if (seq === ragReqSeq) {
          state.ragLoading = false;
          renderMainContent();
        }
      }
    });
  }

  function applyDockUiState() {
    $("btnPin").title = state.pinned ? "取消置顶" : "置顶窗口";
    $("btnPin")?.classList.toggle("active", Boolean(state.pinned));
    if ($("btnMaximize")) $("btnMaximize").title = state.maximized ? "还原窗口" : "最大化";
  }

  // ---- Render Auth ----
  function renderAuth() {
    $("authView").style.display = "flex";
    $("mainShell").style.display = "none";
    const isReg = state.authMode === "register";
    $("tabLogin").classList.toggle("active", !isReg);
    $("tabRegister").classList.toggle("active", isReg);
    if ($("authNickField")) $("authNickField").style.display = isReg ? "block" : "none";
    if ($("authRegCodeField")) $("authRegCodeField").style.display = isReg && state.requireRegisterCode ? "block" : "none";
    $("btnAuthSubmit").textContent = isReg ? "创建账号" : "登录";
  }

  // ---- Render Logged-in Shell ----
  function renderShell() {
    $("authView").style.display = "none";
    $("mainShell").style.display = "flex";
    const displayName = state.user?.displayName || state.user?.username || "—";
    const globalRole = getUserGlobalRole();
    const isSysAdmin = globalRole === "admin";
    const isStudent = globalRole === "student";
    $("sideUserName").textContent = displayName;
    if ($("sideUserRole")) $("sideUserRole").textContent = getGlobalRoleLabel(globalRole);
    if ($("btnRedeemTeacher")) $("btnRedeemTeacher").style.display = isStudent ? "" : "none";

    const stdSpaces = state.teams.filter((t) => Boolean(t.isStandardLibrary));
    const studioSpaces = state.teams.filter((t) => !t.isStandardLibrary);
    const primaryStd = stdSpaces[0] || null;

    // Show Role Governance & Global Storage tabs ONLY to system admin
    if ($("navRoles")) $("navRoles").style.display = isSysAdmin ? "" : "none";
    if (!isSysAdmin && state.activeView === "roles") {
      state.activeView = "cloud";
    }
    const canManageStorage = isSysAdmin;
    if ($("navStorage")) $("navStorage").style.display = canManageStorage ? "" : "none";
    if (!canManageStorage && state.activeView === "storage") {
      state.activeView = "cloud";
    }

    // Active tab highlight
    const primaryTab = ["cloud", "asset_detail", "members"].includes(state.activeView) ? "cloud" : state.activeView;
    document.querySelectorAll(".sidebar [data-side-view]").forEach((row) => {
      row.classList.toggle("active", row.dataset.sideView === primaryTab);
    });

    const wireSpaceSwitch = (container) => {
      container?.querySelectorAll("[data-side-team]").forEach((el) => {
        el.onclick = () => {
          const nextId = el.dataset.sideTeam;
          if (!nextId) return;
          state.activeTeamId = nextId;
          state.ragQuery = "";
          state.ragResult = null;
          state.ragLoading = false;
          state.detailSourceMode = false;
          state.mapFilterGroup = "";
          state.mapData = mapCache.get(nextId)?.data || null;
          resetFolderSelectionState();
          api.setActiveTeam(nextId).catch(() => {});
          if (state.activeView !== "cloud") {
            state.activeView = "cloud";
          }
          pushNavHistory({ teamId: nextId, view: "cloud", folder: "", tab: state.activeLibraryTab });
          // Instant UI switch using SWR cache or skeleton shimmer
          const cached = teamCache.get(nextId);
          if (cached) {
            state.activeTeamDetail = cached.detail;
            state.activeTeamRagStatus = cached.ragStatus;
            state.teamLoading = false;
          } else {
            state.activeTeamDetail = null;
            state.activeTeamRagStatus = null;
            state.teamLoading = true;
          }
          renderShell();
          refreshActiveTeam(nextId).then(() => {
            if (state.activeTeamId === nextId && state.user) renderShell();
          });
          if (state.activeLibraryTab === "map") {
            refreshVectorMap(nextId);
          }
        };
      });
    };

    // Update Windows 11 Top Tab Title & Icon
    const tabTitleEl = $("winTabTitle");
    const tabIconEl = $("winTabIcon");
    const activeSpaceSummary = state.teams.find((t) => t.id === state.activeTeamId);
    if (tabTitleEl) {
      if (state.activeView === "mcp") tabTitleEl.textContent = "MCP 接入 · 设置";
      else if (state.activeView === "roles") tabTitleEl.textContent = "角色权限 · 设置";
      else if (state.activeView === "storage") tabTitleEl.textContent = "总存储设置";
      else if (state.activeView === "members") tabTitleEl.textContent = `${activeSpaceSummary?.name || "空间"} · 成员管理`;
      else if (state.activeView === "asset_detail") {
        const curAsset = (state.activeTeamDetail?.assets || []).find((a) => a.id === state.activeAssetId);
        tabTitleEl.textContent = curAsset ? curAsset.title : (activeSpaceSummary?.name || "QUT-ARAG");
      } else {
        tabTitleEl.textContent = state.currentFolder
          ? `${state.currentFolder.split("/").pop()} — ${activeSpaceSummary?.name || "QUT-ARAG"}`
          : (activeSpaceSummary?.name || "QUT-ARAG");
      }
    }
    if (tabIconEl) {
      const isSettingsTab = ["mcp", "roles", "storage", "members"].includes(state.activeView);
      tabIconEl.innerHTML = isSettingsTab
        ? ICON_WIN_SETTINGS
        : activeSpaceSummary?.isStandardLibrary
        ? ICON_WIN_STD
        : ICON_WIN_FOLDER;
    }

    // Left sidebar org root header + Public Standard Library
    if ($("sideOrgName")) {
      $("sideOrgName").textContent = "此知识库";
    }
    if ($("sideOrgSub")) {
      $("sideOrgSub").textContent = primaryStd && primaryStd.name !== "公共标准库" ? primaryStd.name : "青岛理工大学建筑知识库";
    }

    const renderSubfolderTreeHtml = (teamId) => {
      if (teamId !== state.activeTeamId || !state.activeTeamDetail || state.activeTeamDetail.id !== teamId) return "";
      const { folders } = getDirectFolderContents(state.activeTeamDetail, "", "name");
      if (!folders.length) return "";
      return folders
        .map((f) => {
          const isCur = state.activeView === "cloud" && state.activeLibraryTab === "files" && (state.currentFolder === f.path || state.currentFolder.startsWith(`${f.path}/`));
          return `<div class="nav-row tree-child ${isCur ? "active" : ""}" data-tree-folder="${esc(f.path)}">
            <span class="nav-icon" aria-hidden="true">${ICON_WIN_FOLDER}</span>
            <span class="nav-row-title">${esc(f.name)}</span>
          </div>`;
        })
        .join("");
    };

    const wireTreeFolders = (container) => {
      container?.querySelectorAll("[data-tree-folder]").forEach((el) => {
        el.onclick = () => {
          const fp = el.dataset.treeFolder || "";
          state.activeView = "cloud";
          state.activeLibraryTab = "files";
          state.currentFolder = fp;
          state.ragResult = null;
          state.ragQuery = "";
          state.selectMode = false;
          state.selectedAssetIds = [];
          pushNavHistory({ view: "cloud", folder: fp, tab: "files" });
          renderShell();
        };
        el.addEventListener("dragover", (ev) => {
          if (!ev.dataTransfer?.types?.includes("application/x-qut-arag-assets")) return;
          ev.preventDefault();
          el.classList.add("drop-folder-target");
        });
        el.addEventListener("dragleave", () => el.classList.remove("drop-folder-target"));
        el.addEventListener("drop", async (ev) => {
          const raw = ev.dataTransfer?.getData("application/x-qut-arag-assets");
          if (!raw || !state.activeTeamDetail) return;
          ev.preventDefault();
          el.classList.remove("drop-folder-target");
          try {
            const ids = JSON.parse(raw);
            if (Array.isArray(ids) && ids.length) await moveAssetsToFolder(state.activeTeamDetail, ids, el.dataset.treeFolder || "");
          } catch {}
        });
      });
    };

    const stdHost = $("sideStandardList");
    if (stdHost) {
      if (stdSpaces.length) {
        stdHost.innerHTML = stdSpaces
          .map((t) => {
            const active = t.id === state.activeTeamId && state.activeView === "cloud" && !state.currentFolder;
            return `<div class="nav-row ${active ? "active" : ""}" data-side-team="${esc(t.id)}">
              <span class="nav-icon" aria-hidden="true">${ICON_WIN_STD}</span>
              <span class="nav-row-title">${esc(stdSpaces.length === 1 ? "公共标准库" : t.name)}</span>
              <span class="micro tabular">${t.canWrite ? `${t.assetCount || 0}` : "只读"}</span>
            </div>${renderSubfolderTreeHtml(t.id)}`;
          })
          .join("");
        wireSpaceSwitch(stdHost);
        wireTreeFolders(stdHost);
      } else {
        stdHost.innerHTML = "";
      }
    }

    // Left sidebar: Subordinate Design Spaces under School Root
    const teamHost = $("sideTeamList");
    if (!studioSpaces.length) {
      teamHost.innerHTML = `<div class="micro" style="padding:4px 10px;">点击「+」新建或加入空间</div>`;
    } else {
      teamHost.innerHTML = studioSpaces
        .map((t) => {
          const active = t.id === state.activeTeamId && state.activeView === "cloud" && !state.currentFolder;
          const isCourse = t.studioKind === "course";
          const rightMeta = t.archived
            ? "归档"
            : isCourse
            ? (t.canWrite ? "课程" : "只读")
            : `${t.assetCount || 0}`;
          return `<div class="nav-row ${active ? "active" : ""}" data-side-team="${esc(t.id)}">
            <span class="nav-icon" aria-hidden="true">${ICON_WIN_FOLDER}</span>
            <span class="nav-row-title">${esc(t.name)}</span>
            <span class="micro tabular">${rightMeta}</span>
          </div>${renderSubfolderTreeHtml(t.id)}`;
        })
        .join("");
      wireSpaceSwitch(teamHost);
      wireTreeFolders(teamHost);
    }

    renderOutdatedMcpBanner();
    renderMainContent();
  }

  function renderOutdatedMcpBanner() {
    const outdated = (state.mcpClients || []).filter((c) => Boolean(c.outdated));
    const navMcp = $("navMcpSetup");
    if (navMcp) {
      let tag = navMcp.querySelector(".side-warn-tag");
      if (outdated.length > 0) {
        if (!tag) {
          tag = document.createElement("span");
          tag.className = "side-warn-tag";
          navMcp.appendChild(tag);
        }
        tag.textContent = "已过时";
      } else if (tag) {
        tag.remove();
      }
    }

    const banner = $("mcpOutdatedBanner");
    if (!banner) return;
    if (!outdated.length || state.mcpBannerDismissed) {
      banner.style.display = "none";
      banner.innerHTML = "";
      return;
    }
    const names = outdated.map((c) => c.label).join("、");
    const reasonSet = [...new Set(outdated.flatMap((c) => c.outdatedReasons || []))];
    const reasonNote = reasonSet.length ? `（${reasonSet.join(" · ")}）` : "";
    banner.style.display = "flex";
    banner.innerHTML = `
      <div class="outdated-strip-main">
        <span class="outdated-strip-text" title="${esc(`${names} 已过时，需要重新导入重启${reasonNote}`)}">${esc(names)} 已过时，需要重新导入重启${esc(reasonNote)}</span>
      </div>
      <div class="outdated-strip-actions">
        ${state.activeView !== "mcp" ? `<button type="button" id="btnBannerGoMcp" class="btn sm" style="height:24px;padding:0 10px;">去重新导入</button>` : ""}
        <button type="button" id="btnBannerDismiss" class="btn ghost sm" style="height:24px;padding:0 6px;" title="本次会话暂不提示" aria-label="关闭提示">✕</button>
      </div>
    `;
    $("btnBannerGoMcp")?.addEventListener("click", () => {
      state.activeView = "mcp";
      pushNavHistory({ view: "mcp", folder: state.currentFolder, tab: state.activeLibraryTab });
      renderShell();
    });
    $("btnBannerDismiss")?.addEventListener("click", () => {
      state.mcpBannerDismissed = true;
      renderOutdatedMcpBanner();
    });
  }

  function renderSettingsTopChrome(sectionLabel, statusText = "") {
    const chrome = $("explorerTopChrome");
    const details = $("detailsPane");
    if (details) details.style.display = "none";
    if (chrome) {
      const canBack = state.navIndex > 0;
      const canFwd = state.navIndex >= 0 && state.navIndex < state.navHistory.length - 1;
      chrome.innerHTML = `
        <div class="win-nav-bar">
          <div class="win-nav-btns">
            <button type="button" id="winNavBack" class="win-nav-btn" title="后退" ${!canBack ? "disabled" : ""}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg>
            </button>
            <button type="button" id="winNavFwd" class="win-nav-btn" title="前进" ${!canFwd ? "disabled" : ""}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg>
            </button>
            <button type="button" id="winNavUp" class="win-nav-btn" title="返回资源浏览器">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10l5-5 5 5"/></svg>
            </button>
          </div>
          <div class="win-address-bar">
            <span class="win-address-icon" aria-hidden="true">${ICON_WIN_SETTINGS}</span>
            <div class="crumbs">
              <button type="button" class="crumb-btn" id="winSettingsBackCloud">QUT-ARAG</button>
              <span class="crumb-sep">›</span>
              <button type="button" class="crumb-btn current" disabled>${esc(sectionLabel)}</button>
            </div>
          </div>
        </div>
      `;
      $("winNavBack")?.addEventListener("click", () => navigateHistory(-1));
      $("winNavFwd")?.addEventListener("click", () => navigateHistory(1));
      const goCloud = () => { state.activeView = "cloud"; pushNavHistory({ view: "cloud", folder: state.currentFolder, tab: state.activeLibraryTab }); renderShell(); };
      $("winNavUp")?.addEventListener("click", goCloud);
      $("winSettingsBackCloud")?.addEventListener("click", goCloud);
    }
    if ($("statusLeft")) $("statusLeft").textContent = statusText || `Windows 11 设置视图 · ${sectionLabel}`;
    if ($("statusRight")) $("statusRight").innerHTML = "";
  }

  function renderMainContent() {
    const host = $("mainContent");
    host.classList.remove("settings-mode", "reader-mode", "map-mode");
    if (state.activeView === "cloud") {
      if (state.activeLibraryTab === "map") host.classList.add("map-mode");
      renderTeamCloudView(host);
    } else if (state.activeView === "storage") {
      host.classList.add("settings-mode");
      renderSettingsTopChrome("总存储设置", "对象存储 / WebDAV 存算分离配置");
      renderTeamStorageView(host);
    } else if (state.activeView === "mcp") {
      host.classList.add("settings-mode");
      renderSettingsTopChrome("MCP 接入", "远程 MCP 令牌与本机 AI 客户端一键同步");
      renderMcpSetupView(host);
    } else if (state.activeView === "roles") {
      host.classList.add("settings-mode");
      renderSettingsTopChrome("角色权限", "管理员 / 教师 / 学生分级权限管理");
      renderRolesView(host);
    } else if (state.activeView === "members") {
      host.classList.add("settings-mode");
      renderSettingsTopChrome(`${state.activeTeamDetail?.name || "空间"} · 成员与管理`, "空间成员与访问权限");
      renderMembersView(host);
    } else if (state.activeView === "asset_detail") {
      host.classList.add("reader-mode");
      renderAssetDetailView(host);
    }
  }

  function getStorageProviderLabel(storage) {
    if (!storage?.configured) return "未配置团队存储";
    const found = STORAGE_PRESETS.find((p) => p.id === storage.provider);
    if (found) return found.label;
    return storage.mode === "webdav" ? "WebDAV 存储" : "S3 对象存储";
  }

  // ---- VIEW 1: Team Cloud Knowledge Base (Folder File Manager + Dedicated Skills Tab) ----
  const ICON_FOLDER = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
  const ICON_DOC = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  const ICON_LINK = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;
  const ICON_CLIP = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>`;

  function findMatchingAssetInFolder(team, folderPath, title, fileName = "") {
    const cleanFolder = normalizeFolderPath(folderPath);
    const stripExt = (s) => String(s || "").trim().toLowerCase().replace(/\.[a-z0-9]{1,8}$/i, "");
    const rawT = String(title || "").trim().toLowerCase();
    const rawF = String(fileName || "").trim().toLowerCase();
    const baseT = stripExt(title);
    const baseF = stripExt(fileName);
    return (
      (team?.assets || []).find((a) => {
        if (!a || a.archived || isSkillAsset(a)) return false;
        if (normalizeFolderPath(a.folder || "") !== cleanFolder) return false;
        const at = String(a.title || "").trim().toLowerCase();
        const af = String(a.fileMeta?.fileName || "").trim().toLowerCase();
        if (rawT && at === rawT) return true;
        if (rawF && (at === rawF || af === rawF)) return true;
        if (baseT && stripExt(at) === baseT) return true;
        if (baseF && stripExt(at) === baseF) return true;
        return false;
      }) || null
    );
  }

  async function ingestPreparedItemsToCloud({ team, items, baseFolder = "", onProgress = null }) {
    if (!items || !items.length) return { okCount: 0, replacedCount: 0, lastErr: null };

    // Detect same-name files (including Skills) in target folders -> offer clean v+1 upgrade instead of duplicating
    const matchMap = new Map();
    for (let i = 0; i < items.length; i++) {
      const p = items[i];
      if (p.isSkillFile) {
        const slugCand = String(p.title || p.fileName || "").trim().toLowerCase();
        const matchedSkill = (team?.assets || []).find(
          (a) => a && !a.archived && isSkillAsset(a) && (String(a.title || "").trim().toLowerCase() === slugCand || String(a.slug || "").trim().toLowerCase() === slugCand)
        );
        if (matchedSkill) matchMap.set(i, matchedSkill);
        continue;
      }
      const targetFolder = joinFolderPath(baseFolder, p.relFolder || "");
      const matched = findMatchingAssetInFolder(team, targetFolder, p.title || p.fileName, p.fileName);
      if (matched) matchMap.set(i, matched);
    }

    let replaceMatches = false;
    if (matchMap.size > 0) {
      const sampleNames = [...matchMap.values()].slice(0, 3).map((a) => `「${a.title}」`).join("、");
      const more = matchMap.size > 3 ? ` 等 ${matchMap.size} 个文件` : "";
      replaceMatches = await askConfirm({
        title: `发现 ${matchMap.size} 个同名文件`,
        message: `当前目录已有 ${sampleNames}${more}。点击「替换升级」将直接覆盖为新版本并保留历史快照；点击「取消」则保留为独立新副本。`,
        confirmLabel: "替换升级",
      });
    }

    let okCount = 0;
    let replacedCount = 0;
    let doneCount = 0;
    let lastErr = null;
    await runPool(items, 3, async (p, i) => {
      const resolvedKind = p.isSkillFile ? "skill" : !p.text && p.fileMeta ? "file" : "doc";
      const targetFolder = resolvedKind === "skill" ? "" : joinFolderPath(baseFolder, p.relFolder || "");
      if (resolvedKind === "file" && !p.fileMeta) {
        lastErr = new Error(`「${p.fileName}」无可提取文本，请先配置团队存储以保存原件`);
        doneCount++;
        return;
      }
      if (resolvedKind !== "file" && !p.text) {
        lastErr = new Error(p.parseWarning || `「${p.fileName}」未能提取到正文文本`);
        doneCount++;
        return;
      }
      const existingMatch = replaceMatches ? matchMap.get(i) : null;
      if (typeof onProgress === "function") onProgress(doneCount + 1, items.length, p.fileName || p.title || "");
      try {
        await api.apiCall(`/api/collab/teams/${team.id}/simple-assets`, "POST", {
          ...(existingMatch ? { targetAssetId: existingMatch.id } : {}),
          kind: existingMatch ? (existingMatch.kind === "workflow" ? "skill" : existingMatch.kind) : resolvedKind,
          folder: existingMatch ? (existingMatch.folder || "") : targetFolder,
          title: existingMatch ? existingMatch.title : (p.title || p.fileName),
          description: existingMatch ? (existingMatch.description || p.description || "") : (p.description || ""),
          content: p.text || (existingMatch ? existingMatch.content || "" : ""),
          changeNote: existingMatch ? `拖入替换文件（${p.fileName}）` : "首次上传",
          ...(p.fileMeta ? { fileMeta: p.fileMeta } : {}),
        });
        okCount++;
        if (existingMatch) replacedCount++;
      } catch (err) {
        lastErr = err;
      } finally {
        doneCount++;
        if (typeof onProgress === "function" && doneCount < items.length) {
          onProgress(doneCount, items.length, p.fileName || p.title || "");
        }
      }
    });
    return { okCount, replacedCount, lastErr };
  }

  async function handleReplaceAssetFile(team, asset) {
    if (!team || !asset) return;
    const hasStorage = Boolean(team.storage?.configured);
    setUploadProgress(`正在选择并解析用于替换「${asset.title}」的新文件…`);
    try {
      const parsed = await api.pickAndPrepareFile({ teamId: team.id, hasStorage, multiple: false });
      if (!parsed) {
        setUploadProgress("");
        return;
      }
      const curKind = asset.kind === "workflow" ? "skill" : asset.kind || "doc";
      if (curKind === "file" && !parsed.fileMeta) {
        setUploadProgress("");
        return showToast("该条目为附件类型，请先配置总存储再替换原件");
      }
      setUploadProgress(`正在替换升级「${asset.title}」并刷新云端 RAG…`);
      const res = await api.apiCall(`/api/collab/teams/${team.id}/simple-assets`, "POST", {
        targetAssetId: asset.id,
        kind: curKind,
        folder: asset.folder || "",
        title: asset.title,
        description: asset.description || "",
        content: parsed.text || asset.content || "",
        changeNote: `右键替换文件（${parsed.fileName}）`,
        ...(parsed.fileMeta ? { fileMeta: parsed.fileMeta } : {}),
      });
      setUploadProgress("");
      await refreshActiveTeam();
      renderShell();
      const nextVer = res?.asset?.version || (asset.version || 1) + 1;
      showToast(`已替换「${asset.title}」升级至 v${nextVer}`);
    } catch (err) {
      setUploadProgress("");
      showToast(err);
    }
  }

  async function moveAssetsToFolder(team, assetIds, targetFolder) {
    const ids = [...new Set((assetIds || []).map(String).filter(Boolean))];
    if (!ids.length) return;
    const cleanTarget = normalizeFolderPath(targetFolder);
    return trackBusy(async () => {
      try {
        if (ids.length === 1) {
          await api.apiCall(`/api/collab/teams/${team.id}/simple-assets/${ids[0]}`, "PATCH", { folder: cleanTarget });
        } else {
          await api.apiCall(`/api/collab/teams/${team.id}/simple-assets/batch`, "POST", {
            action: "move",
            assetIds: ids,
            folder: cleanTarget,
          });
        }
        state.selectMode = false;
        state.selectedAssetIds = [];
        await refreshActiveTeam();
        renderShell();
        showToast(ids.length > 1 ? `已将 ${ids.length} 个文件移至「${cleanTarget || "根目录"}」` : `已移动到「${cleanTarget || "根目录"}」`);
      } catch (err) {
        showToast(err);
      }
    });
  }

  function openRenameAssetModal(team, asset) {
    if (!team || !asset) return;
    openModal({
      title: "重命名文件",
      bodyHtml: `
        <div class="field">
          <label class="field-label" for="raName">新标题</label>
          <input id="raName" type="text" value="${esc(asset.title)}" />
        </div>
      `,
      footHtml: `
        <button type="button" class="btn ghost" id="raCancel">取消</button>
        <button type="button" class="btn primary" id="raSave">保存</button>
      `,
      onMount: (body, foot) => {
        const inp = body.querySelector("#raName");
        setTimeout(() => { inp?.focus(); inp?.select(); }, 30);
        foot.querySelector("#raCancel").onclick = closeModal;
        const submit = () => withBtnLoading(foot.querySelector("#raSave"), async () => {
          const nextTitle = inp.value.trim();
          if (!nextTitle) return showToast("请输入文件标题");
          if (nextTitle === asset.title) return closeModal();
          try {
            await api.apiCall(`/api/collab/teams/${team.id}/simple-assets/${asset.id}`, "PATCH", { title: nextTitle });
            closeModal();
            await refreshActiveTeam();
            renderShell();
            showToast("已重命名");
          } catch (err) {
            showToast(err);
          }
        }, "保存中…");
        foot.querySelector("#raSave").onclick = submit;
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") submit();
        });
      },
    });
  }

  async function deleteSingleAsset(team, asset) {
    if (!team || !asset) return;
    const ok = await askConfirm({
      title: `删除「${asset.title}」`,
      message: "删除后将立即从空间知识库和云端 RAG 检索索引中移除。",
      confirmLabel: "确认删除",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.apiCall(`/api/collab/teams/${team.id}/simple-assets/${asset.id}`, "DELETE");
      state.selectedAssetIds = state.selectedAssetIds.filter((x) => x !== asset.id);
      if (state.activeView === "asset_detail" && state.activeAssetId === asset.id) {
        state.activeView = "cloud";
      }
      await refreshActiveTeam();
      renderShell();
      showToast("已删除");
    } catch (err) {
      showToast(err);
    }
  }

  function renderTeamCloudView(host) {
    const team = state.activeTeamDetail;
    if (!team && state.teamLoading) {
      const pendingSpace = state.teams.find((t) => t.id === state.activeTeamId);
      const chrome = $("explorerTopChrome");
      if (chrome && pendingSpace) {
        chrome.innerHTML = `
          <div class="win-nav-bar">
            <div class="win-nav-btns">
              <button type="button" class="win-nav-btn" disabled><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg></button>
              <button type="button" class="win-nav-btn" disabled><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg></button>
              <button type="button" class="win-nav-btn" disabled><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10l5-5 5 5"/></svg></button>
            </div>
            <div class="win-address-bar">
              <span class="win-address-icon" aria-hidden="true">${pendingSpace.isStandardLibrary ? ICON_WIN_STD : ICON_WIN_FOLDER}</span>
              <div class="crumbs"><button type="button" class="crumb-btn current" disabled>${esc(pendingSpace.name)}</button></div>
            </div>
          </div>
        `;
      }
      if ($("detailsPane")) $("detailsPane").style.display = "none";
      if ($("statusLeft")) $("statusLeft").textContent = `正在加载「${pendingSpace?.name || "空间"}」…`;
      host.innerHTML = renderSkeletonBlock(`正在加载「${pendingSpace?.name || "空间"}」…`);
      return;
    }
    if (!team) {
      host.innerHTML = `
        <div class="surface-card">
          <h2 class="page-title" style="margin-bottom:8px;">尚未选择团队空间</h2>
          <p class="muted" style="margin:0 0 14px;">创建一个新团队，或输入邀请码加入已有团队，即可上传资料、共享 Skills 并接入远程 MCP。</p>
          <button type="button" id="btnNoTeamAdd" class="btn primary">创建或加入</button>
        </div>
      `;
      $("btnNoTeamAdd").onclick = () => openCreateOrJoinTeamModal();
      return;
    }

    const allAssets = team.assets || [];
    const skillAssets = allAssets
      .filter((a) => isSkillAsset(a))
      .slice()
      .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    const nonSkillCount = allAssets.length - skillAssets.length;
    const { folders: directFolders, files: directFiles } = getDirectFolderContents(team, state.currentFolder, state.sortBy);

    const validSelected = state.selectedAssetIds.filter((id) => directFiles.some((f) => f.id === id));
    if (validSelected.length !== state.selectedAssetIds.length) state.selectedAssetIds = validSelected;
    const selectedSet = new Set(state.selectedAssetIds);

    const ragStatus = state.activeTeamRagStatus;
    const ragDocs = ragStatus?.docs || {};
    const ragModeTag = ragStatus?.embeddingConfigured ? "混合检索" : "BM25";
    const ragSummary = ragStatus
      ? ` · ${ragStatus.indexedAssets || 0} 篇 (${ragStatus.totalChunks || 0} 片段)`
      : "";
    const storageSummary = team.storage?.configured ? ` · ${getStorageProviderLabel(team.storage)}` : "";
    const isStandard = Boolean(team.isStandardLibrary);
    const isCourse = !isStandard && team.studioKind === "course";
    const globalRole = getUserGlobalRole();
    const isSysAdmin = globalRole === "admin";
    const isTeacher = globalRole === "teacher";
    const isAdmin = Boolean(team.isAdmin || (isStandard ? isSysAdmin : team.role === "owner" || team.role === "admin"));
    const canWrite = team.canWrite !== undefined
      ? Boolean(team.canWrite)
      : !team.archived && (isStandard ? isSysAdmin : isCourse ? isAdmin || isSysAdmin : true);
    const canViewInsights = team.canViewInsights !== undefined
      ? Boolean(team.canViewInsights)
      : isSysAdmin || (isStandard && isTeacher) || (!isStandard && (isAdmin || canWrite));
    if (!canWrite && state.selectMode) {
      state.selectMode = false;
      state.selectedAssetIds = [];
    }
    const localSkillVerMap = new Map();
    for (const s of state.localSkills) {
      const prev = localSkillVerMap.get(s.slug) || 0;
      localSkillVerMap.set(s.slug, Math.max(prev, Number(s.version || 0)));
    }
    const localSlugSet = new Set(state.localSkills.map((s) => s.slug));
    const skillsNeedingSync = skillAssets.filter((a) => {
      if (!localSlugSet.has(a.slug)) return true;
      const localVer = localSkillVerMap.get(a.slug) || 0;
      return localVer > 0 && Number(a.version || 1) > localVer;
    });
    const isFilesTab = state.activeLibraryTab === "files";
    const isMapTab = state.activeLibraryTab === "map";
    const isSkillsTab = state.activeLibraryTab === "skills";
    const hasStorage = Boolean(team.storage?.configured);
    const showingRag = Boolean(state.ragLoading || state.ragResult);

    const renderVectorMapHtml = () => {
      if (state.mapLoading && !state.mapData) {
        return `<div class="vmap-card"><div class="loading-state"><span class="cc-spinner cc-spinner-lg" aria-hidden="true"></span><span>正在计算切片语义坐标…</span></div></div>`;
      }
      const md = state.mapData;
      if (!md || !md.points || !md.points.length) {
        return `<div class="vmap-card"><div class="empty-state">当前空间暂无可投影的知识切片，上传文档后将自动生成 2D 语义分布图。</div></div>`;
      }
      const W = 760;
      const H = 370;
      const groups = md.groups || [];
      const groupColor = new Map(groups.map((g, i) => [g.key, MAP_PALETTE[i % MAP_PALETTE.length]]));
      const activeGroup = state.mapFilterGroup && groups.some((g) => g.key === state.mapFilterGroup) ? state.mapFilterGroup : "";
      const modeLabel = md.mode === "pca_2d" ? "1024D → 2D PCA 向量投影" : "词频语义 MDS 2D 投影";

      const circles = md.points
        .map((p, idx) => {
          const cx = (p.x * W).toFixed(1);
          const cy = ((1 - p.y) * H).toFixed(1);
          const col = groupColor.get(p.groupKey) || MAP_PALETTE[0];
          const dimmed = activeGroup && p.groupKey !== activeGroup;
          return `<circle class="vmap-dot ${dimmed ? "dimmed" : ""}" cx="${cx}" cy="${cy}" r="5.5" fill="${col}" data-map-idx="${idx}" data-map-asset="${esc(p.assetId)}" />`;
        })
        .join("");

      const gaps = (md.blindSpots || [])
        .map((b, idx) => {
          const cx = (b.x * W).toFixed(1);
          const cy = ((1 - b.y) * H).toFixed(1);
          return `<circle class="vmap-gap" cx="${cx}" cy="${cy}" r="7" data-gap-idx="${idx}" />`;
        })
        .join("");

      return `
        <div class="vmap-card">
          <div class="vmap-head">
            <span class="micro tabular">${md.totalChunks} 个切片点位 · ${modeLabel}${md.blindSpots?.length ? ` · ${md.blindSpots.length} 处检索盲区` : ""}</span>
            <span class="micro">悬停查看切片 · 点击圆点直达详情</span>
          </div>
          <div class="vmap-stage">
            <svg class="vmap-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="知识库切片 2D 语义分布图">
              <line x1="${W / 2}" y1="16" x2="${W / 2}" y2="${H - 16}" class="vmap-axis" />
              <line x1="16" y1="${H / 2}" x2="${W - 16}" y2="${H / 2}" class="vmap-axis" />
              <circle cx="${W / 2}" cy="${H / 2}" r="96" class="vmap-ring" />
              <circle cx="${W / 2}" cy="${H / 2}" r="168" class="vmap-ring" />
              ${circles}
              ${gaps}
            </svg>
          </div>
          <div id="vmapInspect" class="vmap-inspect">
            <span class="micro">将鼠标移到任意圆点上查看对应切片的标题、章节与正文摘要；位置越近表示语义越相近。</span>
          </div>
          <div class="vmap-legend">
            <button type="button" class="vmap-chip ${!activeGroup ? "active" : ""}" data-map-group="">全部 (${md.totalChunks})</button>
            ${groups
              .slice(0, 8)
              .map((g, i) => {
                const col = MAP_PALETTE[i % MAP_PALETTE.length];
                return `<button type="button" class="vmap-chip ${activeGroup === g.key ? "active" : ""}" data-map-group="${esc(g.key)}"><span class="vmap-swatch" style="background:${col};"></span><span>${esc(g.key)}</span><span class="tabular" style="opacity:0.65;">${g.count}</span></button>`;
              })
              .join("")}
            ${md.blindSpots?.length ? `<span class="vmap-chip" style="cursor:default;"><span class="vmap-swatch-gap"></span><span>0 命中盲区 (${md.blindSpots.length})</span></span>` : ""}
          </div>
        </div>
      `;
    };

    const renderRagResultsHtml = () => {
      if (state.ragLoading) {
        return `<div class="list-box"><div class="loading-state"><span class="cc-spinner cc-spinner-lg" aria-hidden="true"></span><span>正在检索云端知识库…</span></div></div>`;
      }
      const res = state.ragResult;
      if (!res) return "";
      const hits = res.hits || [];
      const modeLabel = res.mode === "hybrid" ? "混合语义检索" : res.mode === "bm25_fallback" ? "BM25 降级检索" : "BM25 切片检索";
      const scopeHint = state.ragScopeCurrentFolder && state.currentFolder ? ` · 目录 ${state.currentFolder}` : res.searchedStandardLibrary ? " · 含公共标准库" : "";
      return `
        <div class="section-bar" style="margin-bottom:8px;">
          <span class="micro tabular">命中 ${hits.length} 个片段 · ${modeLabel}${esc(scopeHint)} · ${res.tookMs ?? 0}ms</span>
          <button type="button" id="btnClearRag" class="btn ghost sm">返回目录</button>
        </div>
        ${
          !hits.length
            ? `<div class="list-box"><div class="empty-state">未在当前范围命中相关片段，可换个关键词或切换检索范围。</div></div>`
            : `<div class="list-box">
                ${hits
                  .map((h) => {
                    const mtLabel = h.matchType === "hybrid" ? "混合 " : h.matchType === "semantic" ? "语义 " : "";
                    const layerPrefix = res.searchedStandardLibrary ? (h.sourceLayer === "standard_library" ? "标准库 · " : "设计空间 · ") : "";
                    const folderPrefix = h.folder ? `${h.folder} · ` : "";
                    const matchedAsset = allAssets.find((x) => x.id === h.assetId) || h;
                    return `<div class="rag-hit" data-open-asset="${esc(h.assetId)}" data-open-team="${esc(h.teamId || team.id)}">
                      <div class="row-flex">
                        <div class="row-title" style="min-width:0;">
                          ${renderTitleWithExtHtml({ ...matchedAsset, title: h.title })}
                          <span class="micro tabular">v${h.version || 1}</span>
                        </div>
                        <span class="score tabular">${mtLabel}${h.score}%</span>
                      </div>
                      <div class="micro tabular" style="margin-top:4px;">${esc(layerPrefix)}${esc(folderPrefix)}${esc(h.sectionPath || h.title)} · 片段 ${Number(h.chunkIndex || 0) + 1}/${h.totalChunks || 1}</div>
                      <div class="rag-snippet">${highlightSnippet(h.content, h.matchedTerms)}</div>
                    </div>`;
                  })
                  .join("")}
              </div>`
        }
      `;
    };

    const renderBreadcrumbsHtml = () => {
      const parts = state.currentFolder ? state.currentFolder.split("/") : [];
      const items = [{ label: team.name, path: "" }];
      parts.forEach((seg, idx) => {
        items.push({ label: seg, path: parts.slice(0, idx + 1).join("/") });
      });
      return `
        <div class="crumbs">
          ${items
            .map((it, idx) => {
              const isLast = idx === items.length - 1;
              return `${idx > 0 ? `<span class="crumb-sep">›</span>` : ""}<button type="button" class="crumb-btn ${isLast ? "current" : ""}" data-crumb="${esc(it.path)}" ${isLast ? "disabled" : ""}>${esc(it.label)}</button>`;
            })
            .join("")}
        </div>
      `;
    };

    const renderBatchBarHtml = () => {
      const allSelected = directFiles.length > 0 && state.selectedAssetIds.length === directFiles.length;
      return `
        <div class="batch-bar">
          <div style="display:flex;align-items:center;gap:8px;">
            <button type="button" id="btnBatchAll" class="btn ghost sm">${allSelected ? "取消全选" : "全选"}</button>
            <span class="micro tabular" style="color:var(--cc-ink-1);">已选 ${state.selectedAssetIds.length} 项</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <button type="button" id="btnBatchMove" class="btn sm" ${!state.selectedAssetIds.length ? "disabled" : ""}>移动</button>
            <button type="button" id="btnBatchDelete" class="btn danger sm" ${!state.selectedAssetIds.length ? "disabled" : ""}>删除</button>
            <button type="button" id="btnBatchCancel" class="btn ghost sm">完成</button>
          </div>
        </div>
      `;
    };

    const renderFilesListHtml = () => {
      if (!directFolders.length && !directFiles.length) {
        return `<div id="fileDropTarget" class="win-file-view"><div class="empty-state">${canWrite ? (state.currentFolder ? "此文件夹为空。可将文件拖入此处，或点击工具栏「上传」。" : "此空间暂无知识文件。直接拖入文件/文件夹，或点击工具栏「上传」。") : "当前目录暂无公开标准文档。"}</div></div>`;
      }
      if (state.viewLayout === "grid") {
        return `
          <div id="fileDropTarget" class="win-file-view">
            <div class="win-grid-view">
              ${directFolders
                .map(
                  (f) => `<div class="win-tile" data-open-folder="${esc(f.path)}" title="${esc(f.name)} (${f.itemCount} 项)">
                    <div>${ICON_WIN_FOLDER_LG}</div>
                    <div class="win-tile-name">${esc(f.name)}</div>
                    <div class="micro tabular">${f.itemCount} 项</div>
                  </div>`
                )
                .join("")}
              ${directFiles
                .map((a) => {
                  const isChecked = selectedSet.has(a.id);
                  const { base, ext } = splitAssetTitleAndExt(a);
                  return `<div class="win-tile ${isChecked ? "selected" : ""}" data-open-asset="${esc(a.id)}" ${canWrite ? `draggable="true"` : ""} title="${esc(a.title)}">
                    <div>${getWinAssetIcon(a, 42)}</div>
                    <div class="win-tile-name">${esc(base)}${ext ? `<span class="file-ext">${esc(ext)}</span>` : ""}</div>
                    ${a.isChecklist ? `<span class="badge mist">自检表</span>` : `<div class="micro tabular">v${a.version || 1}</div>`}
                  </div>`;
                })
                .join("")}
            </div>
          </div>
        `;
      }

      const sortMark = (key) => (state.sortBy === key ? `<span style="font-size:10px;color:var(--cc-mist);">▾</span>` : "");
      return `
        <div id="fileDropTarget" class="win-file-view">
          <div class="win-cols-head">
            <button type="button" class="win-col-btn" data-col-sort="name">名称 ${sortMark("name")}</button>
            <button type="button" class="win-col-btn" data-col-sort="updated">修改日期 ${sortMark("updated")}</button>
            <span>类型</span>
            <span class="win-col-r">片段 / 大小</span>
            <span class="win-col-r">版本</span>
          </div>
          ${directFolders
            .map(
              (f) => `<div class="win-file-row" data-open-folder="${esc(f.path)}" data-preview-folder="${esc(f.path)}">
                <div class="win-cell-name">
                  <span class="item-icon" aria-hidden="true">${ICON_WIN_FOLDER}</span>
                  <span class="win-name-text">${esc(f.name)}</span>
                </div>
                <span class="win-cell-meta tabular">—</span>
                <span class="win-cell-meta">文件夹</span>
                <span class="win-cell-meta tabular win-col-r">${f.itemCount} 项</span>
                <span class="win-cell-meta tabular win-col-r">—</span>
              </div>`
            )
            .join("")}
          ${directFiles
            .map((a) => {
              const chunkCount = ragDocs[a.id]?.chunkCount;
              const sizePart = a.fileMeta?.sizeBytes ? fmtSize(a.fileMeta.sizeBytes) : chunkCount ? `${chunkCount} 片段` : "—";
              const typeLabel = a.isChecklist ? "自检表" : (KIND_LABELS[a.kind] || "文档");
              const isChecked = selectedSet.has(a.id);
              const { base, ext } = splitAssetTitleAndExt(a);
              return `<div class="win-file-row ${isChecked ? "selected" : ""}" data-open-asset="${esc(a.id)}" ${canWrite ? `draggable="true"` : ""}>
                <div class="win-cell-name">
                  ${canWrite && (state.selectMode || state.selectedAssetIds.length > 0) ? `<input type="checkbox" class="row-check" data-check-asset="${esc(a.id)}" ${isChecked ? "checked" : ""} aria-label="选择 ${esc(a.title)}" />` : ""}
                  <span class="item-icon" aria-hidden="true">${getWinAssetIcon(a, 16)}</span>
                  <span class="win-name-text">${esc(base)}${ext ? `<span class="file-ext" style="margin-left:3px;">${esc(ext)}</span>` : ""}</span>
                  ${a.isChecklist ? `<span class="badge mist" title="AI 交付前自动调用该自检清单核查">自检表</span>` : ""}
                </div>
                <span class="win-cell-meta tabular">${fmtDate(a.updatedAt)}</span>
                <span class="win-cell-meta">${esc(typeLabel)}</span>
                <span class="win-cell-meta tabular win-col-r">${esc(sizePart)}</span>
                <span class="win-cell-meta tabular win-col-r">v${a.version || 1}</span>
              </div>`;
            })
            .join("")}
        </div>
      `;
    };

    const renderSkillsListHtml = () => {
      if (!skillAssets.length) {
        return `<div class="win-file-view"><div class="empty-state">${canWrite ? "暂无共享 Skill。点击工具栏「上传」从本机 Agent 目录直接上传。" : "标准库暂未发布 Skill。"}</div></div>`;
      }
      return `
        <div class="win-file-view">
          <div class="win-cols-head" style="grid-template-columns:minmax(150px,1fr) 98px 58px 42px 58px;">
            <span>Skill 名称</span>
            <span>修改日期</span>
            <span>本机状态</span>
            <span class="win-col-r">版本</span>
            <span class="win-col-r">操作</span>
          </div>
          ${skillAssets
            .map((a) => {
              const pulledLocally = localSlugSet.has(a.slug);
              const localVer = localSkillVerMap.get(a.slug) || 0;
              const hasUpdate = pulledLocally && localVer > 0 && Number(a.version || 1) > localVer;
              return `<div class="win-file-row" style="grid-template-columns:minmax(150px,1fr) 98px 58px 42px 58px;" data-open-asset="${esc(a.id)}">
                <div class="win-cell-name">
                  <span class="item-icon" aria-hidden="true">${getWinAssetIcon(a, 16)}</span>
                  <span class="win-name-text" title="${esc(a.description || a.slug || "")}">${esc(a.title)}</span>
                </div>
                <span class="win-cell-meta tabular">${fmtDate(a.updatedAt)}</span>
                <span class="win-cell-meta">${hasUpdate ? `<span class="badge mist">可更新</span>` : pulledLocally ? "已安装" : "未安装"}</span>
                <span class="win-cell-meta tabular win-col-r">v${a.version || 1}</span>
                <div class="win-col-r" style="display:flex;justify-content:flex-end;">
                  <button type="button" class="btn sm" style="height:24px;padding:0 8px;" data-quick-pull="${esc(a.id)}" title="手动拉取到本机全局 Agent 目录">${hasUpdate ? "更新" : pulledLocally ? "重拉" : "拉取"}</button>
                </div>
              </div>`;
            })
            .join("")}
        </div>
      `;
    };

    const syncAllLabel = skillsNeedingSync.length > 0 && skillsNeedingSync.length < skillAssets.length
      ? `更新 ${skillsNeedingSync.length} 项`
      : "一键同步";

    // Render Authentic Windows 11 Top Chrome: Row 1 (Nav + Address + Search) & Row 2 (Command Bar)
    const chrome = $("explorerTopChrome");
    const canBack = state.navIndex > 0;
    const canFwd = state.navIndex >= 0 && state.navIndex < state.navHistory.length - 1;
    const canUp = Boolean(state.currentFolder);
    if (chrome) {
      chrome.innerHTML = `
        <div class="win-nav-bar">
          <div class="win-nav-btns">
            <button type="button" id="winNavBack" class="win-nav-btn" title="后退" ${!canBack ? "disabled" : ""}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg>
            </button>
            <button type="button" id="winNavFwd" class="win-nav-btn" title="前进" ${!canFwd ? "disabled" : ""}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg>
            </button>
            <button type="button" id="winNavUp" class="win-nav-btn" title="上一级目录 (Backspace)" ${!canUp ? "disabled" : ""}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10l5-5 5 5"/></svg>
            </button>
          </div>
          <div class="win-address-bar" aria-label="地址栏">
            <span class="win-address-icon" aria-hidden="true">${isStandard ? ICON_WIN_STD : ICON_WIN_FOLDER}</span>
            ${renderBreadcrumbsHtml()}
          </div>
          <div class="win-search-box">
            <input id="ragQueryInput" class="rag-input" type="text" aria-label="检索云端知识库 (Ctrl+K)" title="按 Ctrl+K 快速聚焦检索" value="${esc(state.ragQuery)}" />
            ${state.ragQuery ? `<button type="button" id="btnRagClearX" class="rag-clear-x" title="清空检索 (Esc)" aria-label="清空检索">✕</button>` : ""}
            ${isFilesTab && state.currentFolder ? `<button type="button" id="btnToggleRagScope" class="scope-pill ${state.ragScopeCurrentFolder ? "active" : ""}" title="切换检索范围：全部目录 或 仅当前目录">${state.ragScopeCurrentFolder ? "当前目录" : "全部"}</button>` : `<span class="search-mode">${ragStatus ? ragModeTag : "RAG"}</span>`}
            <button type="button" id="btnRunRag" class="win-search-btn" title="搜索云端知识库" aria-label="检索" ${state.ragLoading ? "disabled" : ""}>
              ${state.ragLoading ? `<span class="cc-spinner" aria-hidden="true"></span>` : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`}
            </button>
          </div>
        </div>

        <div class="win-cmd-bar">
          <div class="win-cmd-group">
            ${canWrite ? `<button type="button" id="btnNewAsset" class="btn primary sm">+ 上传</button>` : ""}
            ${isFilesTab && !showingRag && canWrite ? `<button type="button" id="btnNewFolder" class="win-cmd-btn">新建目录</button>` : ""}
            ${isSkillsTab && !showingRag && skillAssets.length ? `<button type="button" id="btnSyncAllSkills" class="btn ${!canWrite ? "primary" : ""} sm" title="将本空间全部 Skills 一键拉取或更新到本机 Agent 目录">${syncAllLabel}</button>` : ""}
            ${isMapTab && !showingRag ? `<button type="button" id="btnRefreshMap" class="win-cmd-btn ${state.mapLoading ? "is-loading" : ""}" ${state.mapLoading ? "disabled" : ""}>${state.mapLoading ? `<span class="cc-spinner" aria-hidden="true"></span><span>计算中…</span>` : "刷新地图"}</button>` : ""}
            ${(canWrite || (isSkillsTab && !showingRag && skillAssets.length) || (isMapTab && !showingRag)) ? `<span class="win-cmd-sep" aria-hidden="true"></span>` : ""}
            <div class="seg" role="tablist">
              <button type="button" class="seg-btn ${isFilesTab ? "active" : ""}" data-lib-tab="files">知识文件 (${nonSkillCount})</button>
              <button type="button" class="seg-btn ${isMapTab ? "active" : ""}" data-lib-tab="map">语义地图</button>
              <button type="button" class="seg-btn ${isSkillsTab ? "active" : ""}" data-lib-tab="skills">Skills (${skillAssets.length})</button>
            </div>
            ${isFilesTab && !showingRag ? `<span class="win-cmd-sep" aria-hidden="true"></span><button type="button" id="btnToggleSort" class="win-cmd-btn" title="切换排序方式">排序: ${state.sortBy === "updated" ? "时间" : "名称"}</button>` : ""}
            ${isFilesTab && !showingRag && canWrite && directFiles.length ? `<button type="button" id="btnToggleSelect" class="win-cmd-btn ${state.selectMode ? "active" : ""}">${state.selectMode ? "退出多选" : "多选"}</button>` : ""}
          </div>
          <div class="win-cmd-group">
            ${canViewInsights ? `<button type="button" id="btnRagInsights" class="win-cmd-btn" title="查看检索日志、知识盲区与评测">检索评测</button>` : ""}
            ${(!isStandard && (!isCourse || isAdmin)) || (isStandard && isAdmin) ? `<button type="button" id="btnTeamMembers" class="win-cmd-btn">${isStandard ? "管理" : "成员"}</button>` : ""}
            ${!isMapTab ? `<span class="win-cmd-sep" aria-hidden="true"></span><button type="button" id="btnToggleDetailsPane" class="win-cmd-btn ${state.showDetailsPane ? "active" : ""}" title="显示或隐藏右侧详细信息窗格">详细信息</button>` : ""}
          </div>
        </div>
      `;
    }

    host.innerHTML = showingRag
      ? `<div class="rag-results-wrap">${renderRagResultsHtml()}</div>`
      : isFilesTab
      ? `${canWrite && (state.selectMode || state.selectedAssetIds.length > 0) ? renderBatchBarHtml() : ""}${renderFilesListHtml()}`
      : isMapTab
      ? renderVectorMapHtml()
      : renderSkillsListHtml();

    // Render Right Details / Preview Pane
    const detailsEl = $("detailsPane");
    const renderDetailsPane = (previewAsset = null) => {
      if (!detailsEl) return;
      if (isMapTab || showingRag || !state.showDetailsPane) {
        detailsEl.style.display = "none";
        return;
      }
      detailsEl.style.display = "flex";
      const targetAsset =
        previewAsset ||
        (state.previewAssetId ? allAssets.find((x) => x.id === state.previewAssetId) : null) ||
        (state.selectedAssetIds.length === 1 ? allAssets.find((x) => x.id === state.selectedAssetIds[0]) : null);

      if (targetAsset) {
        const chunkCount = ragDocs[targetAsset.id]?.chunkCount || 0;
        const excerpt = String(targetAsset.content || targetAsset.description || "").replace(/^---[\s\S]*?---\s*/, "").trim().slice(0, 260);
        detailsEl.innerHTML = `
          <div class="details-hero">
            <div>${getWinAssetIcon(targetAsset, 44)}</div>
            <div class="details-hero-title">${esc(targetAsset.title)}</div>
            <div class="micro tabular">${esc(KIND_LABELS[targetAsset.kind] || "文档")} · v${targetAsset.version || 1}</div>
          </div>
          <div class="details-kv tabular">
            <span class="details-k">所在位置</span><span class="details-v">${esc(targetAsset.folder || "根目录")}</span>
            <span class="details-k">修改日期</span><span class="details-v">${fmtDate(targetAsset.updatedAt)}</span>
            <span class="details-k">索引切片</span><span class="details-v">${chunkCount ? `${chunkCount} 片段` : "待索引"}</span>
            ${targetAsset.authorName ? `<span class="details-k">维护人</span><span class="details-v">${esc(targetAsset.authorName)}</span>` : ""}
            ${targetAsset.fileMeta?.sizeBytes ? `<span class="details-k">原件大小</span><span class="details-v">${fmtSize(targetAsset.fileMeta.sizeBytes)}</span>` : ""}
          </div>
          ${excerpt ? `<div class="details-excerpt">${esc(excerpt)}${excerpt.length >= 260 ? "…" : ""}</div>` : ""}
          <div class="details-actions">
            <button type="button" class="btn sm" id="btnPreviewOpen">打开文档</button>
            ${targetAsset.fileMeta?.objectKey ? `<button type="button" class="btn sm" id="btnPreviewDl">下载原件</button>` : ""}
          </div>
        `;
        $("btnPreviewOpen")?.addEventListener("click", () => {
          saveCloudScroll();
          state.activeAssetId = targetAsset.id;
          state.activeView = "asset_detail";
          pushNavHistory({ view: "asset_detail", folder: state.currentFolder, assetId: targetAsset.id });
          renderShell();
        });
        $("btnPreviewDl")?.addEventListener("click", (ev) => withBtnLoading(ev.currentTarget, () => handleDownloadByos(team, targetAsset), "下载中…"));
      } else {
        detailsEl.innerHTML = `
          <div class="details-hero">
            <div>${ICON_WIN_FOLDER_LG}</div>
            <div class="details-hero-title">${esc(state.currentFolder ? state.currentFolder.split("/").pop() : team.name)}</div>
            <div class="micro">${isStandard ? "公共标准库 · 只读基线" : isCourse ? "课程设计空间" : "设计工作空间"}</div>
          </div>
          <div class="details-kv tabular">
            <span class="details-k">当前目录</span><span class="details-v">${directFolders.length} 文件夹 / ${directFiles.length} 文件</span>
            <span class="details-k">空间总计</span><span class="details-v">${allAssets.length} 项资料</span>
            <span class="details-k">检索模式</span><span class="details-v">${ragModeTag}${ragStatus ? ` (${ragStatus.totalChunks || 0} 片段)` : ""}</span>
            <span class="details-k">存储后端</span><span class="details-v">${esc(getStorageProviderLabel(team.storage))}</span>
          </div>
          <div class="micro" style="line-height:1.6;">${canWrite ? "悬停或选中文件可在此快速预览摘要；直接拖入本地文件或文件夹可上传至当前目录。" : "只读标准底座：可通过 MCP 检索或在 Skills 页一键同步到本地 AI 客户端。"}</div>
        `;
      }
    };
    renderDetailsPane();

    // Update Bottom Windows 11 Status Bar
    const statusLeft = $("statusLeft");
    const statusRight = $("statusRight");
    if (statusLeft) {
      const itemTotal = isFilesTab ? directFolders.length + directFiles.length : isSkillsTab ? skillAssets.length : (state.mapData?.totalChunks || 0);
      const selPart = state.selectedAssetIds.length ? `　|　已选择 ${state.selectedAssetIds.length} 项` : "";
      statusLeft.textContent = `${itemTotal} 个项目${selPart}　|　${ragModeTag}${ragSummary}${storageSummary}`;
    }
    if (statusRight) {
      statusRight.innerHTML = isFilesTab && !showingRag
        ? `
          <button type="button" class="win-view-icon ${state.viewLayout === "details" ? "active" : ""}" id="btnLayoutDetails" title="详细信息视图" aria-label="详细信息视图">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="2" y1="4" x2="14" y2="4"/><line x1="2" y1="8" x2="14" y2="8"/><line x1="2" y1="12" x2="14" y2="12"/></svg>
          </button>
          <button type="button" class="win-view-icon ${state.viewLayout === "grid" ? "active" : ""}" id="btnLayoutGrid" title="大图标视图" aria-label="大图标视图">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2" width="5" height="5" rx="0.8"/><rect x="9" y="2" width="5" height="5" rx="0.8"/><rect x="2" y="9" width="5" height="5" rx="0.8"/><rect x="9" y="9" width="5" height="5" rx="0.8"/></svg>
          </button>
        `
        : "";
      $("btnLayoutDetails")?.addEventListener("click", () => { state.viewLayout = "details"; renderMainContent(); });
      $("btnLayoutGrid")?.addEventListener("click", () => { state.viewLayout = "grid"; renderMainContent(); });
    }

    // Wire Navigation Bar Buttons & Search
    $("winNavBack")?.addEventListener("click", () => navigateHistory(-1));
    $("winNavFwd")?.addEventListener("click", () => navigateHistory(1));
    $("winNavUp")?.addEventListener("click", () => navigateUpFolder());
    $("btnToggleDetailsPane")?.addEventListener("click", () => {
      state.showDetailsPane = !state.showDetailsPane;
      renderDetailsPane();
      $("btnToggleDetailsPane")?.classList.toggle("active", state.showDetailsPane);
    });

    const ragInput = $("ragQueryInput");
    $("btnRunRag").onclick = () => runRagSearch(ragInput.value);
    ragInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") runRagSearch(ragInput.value);
    });
    $("btnRagClearX")?.addEventListener("click", () => {
      state.ragQuery = "";
      state.ragResult = null;
      renderMainContent();
      $("ragQueryInput")?.focus();
    });
    $("btnToggleRagScope")?.addEventListener("click", () => {
      state.ragScopeCurrentFolder = !state.ragScopeCurrentFolder;
      if (state.ragQuery && state.ragResult) {
        runRagSearch(state.ragQuery);
      } else {
        renderMainContent();
      }
    });
    $("btnClearRag")?.addEventListener("click", () => {
      state.ragQuery = "";
      state.ragResult = null;
      renderMainContent();
    });

    document.querySelectorAll("#explorerTopChrome [data-lib-tab]").forEach((btn) => {
      btn.onclick = () => {
        state.activeLibraryTab = btn.dataset.libTab;
        state.selectMode = false;
        state.selectedAssetIds = [];
        state.previewAssetId = "";
        pushNavHistory({ view: "cloud", folder: state.currentFolder, tab: state.activeLibraryTab });
        if (state.activeLibraryTab === "map") {
          state.ragQuery = "";
          state.ragResult = null;
          state.ragLoading = false;
          renderMainContent();
          refreshVectorMap(team.id);
          return;
        }
        if (state.ragQuery && state.ragResult) {
          runRagSearch(state.ragQuery);
        } else {
          renderMainContent();
        }
      };
    });

    host.querySelectorAll("[data-col-sort]").forEach((btn) => {
      btn.onclick = () => {
        state.sortBy = btn.dataset.colSort;
        renderMainContent();
      };
    });

    host.querySelectorAll("[data-open-asset]").forEach((row) => {
      row.addEventListener("mouseenter", () => {
        if (!state.showDetailsPane) return;
        const a = allAssets.find((x) => x.id === row.dataset.openAsset);
        if (a) {
          state.previewAssetId = a.id;
          renderDetailsPane(a);
        }
      });
    });

    $("btnRefreshMap")?.addEventListener("click", () => refreshVectorMap(team.id, true));
    if (isMapTab && state.mapData) {
      const inspectEl = $("vmapInspect");
      const allDots = host.querySelectorAll("[data-map-idx]");
      allDots.forEach((dot) => {
        dot.addEventListener("mouseenter", () => {
          const p = state.mapData?.points?.[Number(dot.dataset.mapIdx)];
          if (!p || !inspectEl) return;
          allDots.forEach((d) => d.classList.toggle("sibling", d.dataset.mapAsset === p.assetId));
          inspectEl.innerHTML = `
            <div class="row-flex" style="margin-bottom:4px;">
              <span class="row-title" style="font-size:12px;">${esc(p.title)}</span>
              <span class="micro tabular">${esc(p.folder || "根目录")} · 切片 #${p.chunkIndex + 1}${p.sectionPath && p.sectionPath !== p.title ? ` · ${esc(p.sectionPath)}` : ""}</span>
            </div>
            <div class="micro" style="color:var(--cc-ink-2);line-height:1.5;">${esc(p.excerpt)}</div>
          `;
        });
        dot.addEventListener("mouseleave", () => {
          allDots.forEach((d) => d.classList.remove("sibling"));
        });
        dot.addEventListener("click", () => {
          const aid = dot.dataset.mapAsset;
          if (!aid) return;
          state.activeAssetId = aid;
          state.detailSourceMode = false;
          state.activeView = "asset_detail";
          pushNavHistory({ view: "asset_detail", folder: state.currentFolder, tab: state.activeLibraryTab, assetId: aid });
          renderShell();
        });
      });
      host.querySelectorAll("[data-gap-idx]").forEach((gEl) => {
        gEl.addEventListener("mouseenter", () => {
          const g = state.mapData?.blindSpots?.[Number(gEl.dataset.gapIdx)];
          if (!g || !inspectEl) return;
          inspectEl.innerHTML = `
            <div class="row-flex" style="margin-bottom:4px;">
              <span class="row-title" style="font-size:12px;color:var(--cc-warn);">检索盲区：${esc(g.query)}</span>
              <span class="micro tabular">0 命中 · 累计搜索 ${g.count} 次</span>
            </div>
            <div class="micro" style="color:var(--cc-ink-2);">该位置附近缺少覆盖此问题的知识切片，建议在对应主题补充规范文档。</div>
          `;
        });
      });
      host.querySelectorAll("[data-map-group]").forEach((chip) => {
        chip.onclick = () => {
          state.mapFilterGroup = chip.dataset.mapGroup || "";
          renderMainContent();
        };
      });
    }

    $("btnRagInsights")?.addEventListener("click", () => openRagInsightsModal(team, canWrite));
    $("btnTeamMembers")?.addEventListener("click", () => { state.activeView = "members"; renderShell(); });
    $("btnNewAsset")?.addEventListener("click", () => openAssetEditorModal({ team, defaultTab: isFilesTab ? "file" : "skill" }));
    $("btnSyncAllSkills")?.addEventListener("click", (ev) => withBtnLoading(ev.currentTarget, async () => {
      const batch = (skillsNeedingSync.length ? skillsNeedingSync : skillAssets).map((a) => ({
        slug: a.slug,
        title: a.title,
        description: a.description,
        content: a.content,
        version: a.version || 1,
      }));
      if (!batch.length) return;
      try {
        const res = await api.pullSkillsBatchToLocal({ skills: batch, targets: state.skillTargets });
        await refreshLocalSkills();
        renderMainContent();
        showToast(`已一键同步 ${res.count} 项 Skills 到本机 ${res.targetCount} 个 Agent 目录`);
      } catch (err) {
        showToast(err);
      }
    }, "同步中…"));

    $("btnNewFolder")?.addEventListener("click", () => openCreateFolderModal(team));
    $("btnToggleSort")?.addEventListener("click", () => {
      state.sortBy = state.sortBy === "updated" ? "name" : "updated";
      renderMainContent();
    });
    $("btnToggleSelect")?.addEventListener("click", () => {
      state.selectMode = !state.selectMode;
      state.selectedAssetIds = [];
      renderMainContent();
    });

    // Breadcrumbs & Folder navigation (+ internal drag-move drop targets!)
    const wireInternalDropTarget = (el, targetFolder) => {
      if (!canWrite || !isFilesTab) return;
      el.addEventListener("dragover", (ev) => {
        if (!ev.dataTransfer?.types?.includes("application/x-qut-arag-assets")) return;
        ev.preventDefault();
        ev.stopPropagation();
        el.classList.add("drop-folder-target");
      });
      el.addEventListener("dragleave", (ev) => {
        if (!el.contains(ev.relatedTarget)) el.classList.remove("drop-folder-target");
      });
      el.addEventListener("drop", async (ev) => {
        const raw = ev.dataTransfer?.getData("application/x-qut-arag-assets");
        if (!raw) return;
        ev.preventDefault();
        ev.stopPropagation();
        el.classList.remove("drop-folder-target");
        try {
          const ids = JSON.parse(raw);
          if (Array.isArray(ids) && ids.length) await moveAssetsToFolder(team, ids, targetFolder);
        } catch {}
      });
    };

    document.querySelectorAll("#explorerTopChrome [data-crumb]").forEach((btn) => {
      btn.onclick = () => {
        state.currentFolder = btn.dataset.crumb;
        state.selectMode = false;
        state.selectedAssetIds = [];
        state.previewAssetId = "";
        if (!state.currentFolder) state.ragScopeCurrentFolder = false;
        pushNavHistory({ view: "cloud", folder: state.currentFolder, tab: state.activeLibraryTab });
        renderShell();
      };
      if (!btn.disabled) wireInternalDropTarget(btn, btn.dataset.crumb);
    });

    host.querySelectorAll("[data-open-folder]").forEach((row) => {
      row.onclick = () => {
        state.currentFolder = row.dataset.openFolder;
        state.selectMode = false;
        state.selectedAssetIds = [];
        state.previewAssetId = "";
        pushNavHistory({ view: "cloud", folder: state.currentFolder, tab: "files" });
        renderShell();
      };
      wireInternalDropTarget(row, row.dataset.openFolder);
    });

    host.querySelectorAll("[data-rename-folder]").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        openRenameFolderModal(team, btn.dataset.renameFolder);
      };
    });

    host.querySelectorAll("[data-del-folder]").forEach((btn) => {
      btn.onclick = async (ev) => {
        ev.stopPropagation();
        const fp = btn.dataset.delFolder;
        const ok = await askConfirm({
          title: `删除文件夹「${fp.split("/").pop()}」`,
          message: "文件夹将被移除，其中的知识文件会自动移到上一级目录，不会丢失。",
          confirmLabel: "确认删除",
          danger: true,
        });
        if (!ok) return;
        try {
          await api.apiCall(`/api/collab/teams/${team.id}/folders`, "POST", { action: "delete", path: fp });
          await refreshActiveTeam();
          renderShell();
          showToast("已删除文件夹");
        } catch (err) {
          showToast(err);
        }
      };
    });

    // Batch actions
    $("btnBatchAll")?.addEventListener("click", () => {
      if (state.selectedAssetIds.length === directFiles.length) {
        state.selectedAssetIds = [];
      } else {
        state.selectedAssetIds = directFiles.map((f) => f.id);
      }
      renderMainContent();
    });
    $("btnBatchCancel")?.addEventListener("click", () => {
      state.selectMode = false;
      state.selectedAssetIds = [];
      renderMainContent();
    });
    $("btnBatchMove")?.addEventListener("click", () => {
      if (!state.selectedAssetIds.length) return;
      openMoveAssetsModal(team, [...state.selectedAssetIds], state.currentFolder);
    });
    $("btnBatchDelete")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      const ids = [...state.selectedAssetIds];
      if (!ids.length) return;
      const ok = await askConfirm({
        title: `批量删除 ${ids.length} 个文件`,
        message: "删除后将立即从团队知识库和云端 RAG 检索索引中移除。",
        confirmLabel: "确认删除",
        danger: true,
      });
      if (!ok) return;
      await withBtnLoading(btn, async () => {
        try {
          await api.apiCall(`/api/collab/teams/${team.id}/simple-assets/batch`, "POST", {
            action: "delete",
            assetIds: ids,
          });
          state.selectMode = false;
          state.selectedAssetIds = [];
          await refreshActiveTeam();
          renderShell();
          showToast(`已删除 ${ids.length} 个文件`);
        } catch (err) {
          showToast(err);
        }
      }, "删除中…");
    });

    // Direct drag-and-drop onto file list (supports external OS files/folders; ignores internal asset moves)
    const dropTarget = $("fileDropTarget");
    if (dropTarget && isFilesTab && canWrite) {
      dropTarget.addEventListener("dragover", (ev) => {
        if (ev.dataTransfer?.types?.includes("application/x-qut-arag-assets")) return;
        ev.preventDefault();
        dropTarget.classList.add("drop-active");
      });
      dropTarget.addEventListener("dragleave", (ev) => {
        if (!dropTarget.contains(ev.relatedTarget)) dropTarget.classList.remove("drop-active");
      });
      dropTarget.addEventListener("drop", async (ev) => {
        if (ev.dataTransfer?.types?.includes("application/x-qut-arag-assets")) return;
        ev.preventDefault();
        dropTarget.classList.remove("drop-active");
        const dropped = [...(ev.dataTransfer?.files || [])]
          .map((f) => api.getPathForFile(f))
          .filter(Boolean);
        if (!dropped.length) return showToast("未读取到有效本地路径");
        setUploadProgress(`正在读取并解析本地文件（目标：${state.currentFolder || "根目录"}）…`);
        try {
          const items = await api.prepareFilePaths({ filePaths: dropped, teamId: team.id, hasStorage });
          if (!items.length) {
            setUploadProgress("");
            return showToast("未发现可上传的文件");
          }
          const { okCount, lastErr } = await ingestPreparedItemsToCloud({
            team,
            items,
            baseFolder: state.currentFolder,
            onProgress: (idx, total, name) => setUploadProgress(`正在标准化并入库 ${idx}/${total}：${name}…`),
          });
          setUploadProgress("");
          if (okCount > 0) {
            await refreshActiveTeam();
            renderShell();
            showToast(`已上传 ${okCount} 个文件并更新云端 RAG`);
          } else if (lastErr) {
            showToast(lastErr);
          }
        } catch (err) {
          setUploadProgress("");
          showToast(err);
        }
      });
    }

    host.querySelectorAll("[data-rename-asset]").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const asset = (team.assets || []).find((x) => x.id === btn.dataset.renameAsset);
        if (asset) openRenameAssetModal(team, asset);
      };
    });

    host.querySelectorAll("[data-del-asset]").forEach((btn) => {
      btn.onclick = async (ev) => {
        ev.stopPropagation();
        const asset = (team.assets || []).find((x) => x.id === btn.dataset.delAsset);
        if (asset) await deleteSingleAsset(team, asset);
      };
    });

    host.querySelectorAll("[data-move-asset]").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        openMoveAssetsModal(team, [btn.dataset.moveAsset], state.currentFolder);
      };
    });

    host.querySelectorAll("[data-quick-pull]").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const asset = (team.assets || []).find((x) => x.id === btn.dataset.quickPull);
        if (!asset) return;
        withBtnLoading(btn, () => handlePullSkill(asset), "拉取中…");
      };
    });

    host.querySelectorAll("[data-quick-dl]").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const asset = (team.assets || []).find((x) => x.id === btn.dataset.quickDl);
        if (!asset?.fileMeta) return;
        withBtnLoading(btn, () => handleDownloadByos(team, asset), "下载中…");
      };
    });

    host.querySelectorAll("[data-check-asset]").forEach((cb) => {
      cb.onclick = (ev) => {
        ev.stopPropagation();
        const id = cb.dataset.checkAsset;
        const set = new Set(state.selectedAssetIds);
        if (cb.checked) set.add(id);
        else set.delete(id);
        state.selectedAssetIds = [...set];
        renderMainContent();
      };
    });

    host.querySelectorAll("[data-open-asset]").forEach((row) => {
      if (canWrite && isFilesTab && !showingRag && row.draggable) {
        row.addEventListener("dragstart", (ev) => {
          const id = row.dataset.openAsset;
          const ids = state.selectedAssetIds.includes(id) && state.selectedAssetIds.length > 1 ? state.selectedAssetIds : [id];
          ev.dataTransfer.effectAllowed = "move";
          ev.dataTransfer.setData("application/x-qut-arag-assets", JSON.stringify(ids));
        });
      }
      row.onclick = async (ev) => {
        const id = row.dataset.openAsset;
        const targetTeamId = row.dataset.openTeam || "";
        const inDirectFiles = isFilesTab && !showingRag && canWrite;
        // Ctrl/Cmd toggle multi-select OR Shift contiguous range select (zero friction!)
        if (inDirectFiles && (ev.ctrlKey || ev.metaKey || ev.shiftKey || state.selectMode)) {
          const set = new Set(state.selectedAssetIds);
          if (ev.shiftKey && lastSelectedAssetId) {
            const idsOrder = directFiles.map((f) => f.id);
            const a = idsOrder.indexOf(lastSelectedAssetId);
            const b = idsOrder.indexOf(id);
            if (a >= 0 && b >= 0) {
              const [lo, hi] = a < b ? [a, b] : [b, a];
              for (let k = lo; k <= hi; k++) set.add(idsOrder[k]);
            } else {
              set.add(id);
            }
          } else {
            if (set.has(id)) set.delete(id);
            else set.add(id);
          }
          lastSelectedAssetId = id;
          state.selectedAssetIds = [...set];
          renderMainContent();
          return;
        }
        saveCloudScroll();
        if (targetTeamId && targetTeamId !== state.activeTeamId) {
          state.activeTeamId = targetTeamId;
          api.setActiveTeam(state.activeTeamId).catch(() => {});
          await refreshActiveTeam();
        }
        state.activeAssetId = id;
        state.activeView = "asset_detail";
        pushNavHistory({ teamId: state.activeTeamId, view: "asset_detail", folder: state.currentFolder, tab: state.activeLibraryTab, assetId: id });
        renderShell();
      };
    });

    restoreCloudScroll();
  }

  async function handlePullSkill(asset) {
    try {
      const res = await api.pullSkillToLocal({
        slug: asset.slug,
        title: asset.title,
        description: asset.description,
        content: asset.content,
        version: asset.version || 1,
        targets: state.skillTargets,
      });
      await refreshLocalSkills();
      renderMainContent();
      showToast(`已拉取「${asset.title}」到本机 ${res.written.length} 个 Agent 目录`);
    } catch (err) {
      showToast(err);
    }
  }

  async function handleDownloadByos(team, asset) {
    return trackBusy(async () => {
      try {
        const res = await api.downloadByosFile({ teamId: team.id, fileMeta: asset.fileMeta });
        if (!res.canceled) showToast(`已下载原件「${asset.fileMeta.fileName}」`);
      } catch (err) {
        showToast(err);
      }
    });
  }

  // ---- VIEW 2: Asset Detail (Simple Read / Pull / Download / Iterate / History / Delete) ----
  function renderAssetDetailView(host) {
    const team = state.activeTeamDetail;
    const asset = (team?.assets || []).find((a) => a.id === state.activeAssetId);
    if (!team || !asset) {
      state.activeView = "cloud";
      renderMainContent();
      return;
    }
    const globalRole = getUserGlobalRole();
    const isSysAdmin = globalRole === "admin";
    const isAdmin = Boolean(team.isAdmin || (team.isStandardLibrary ? isSysAdmin : team.role === "owner" || team.role === "admin"));
    const canWrite = team.canWrite !== undefined ? Boolean(team.canWrite) : !team.archived && (!team.isStandardLibrary || isSysAdmin);
    const canCheckConflicts = team.canCheckConflicts !== undefined ? Boolean(team.canCheckConflicts) : isSysAdmin || globalRole === "teacher" || canWrite;
    const canDelete = canWrite && (isAdmin || String(asset.authorUid || "") === String(state.user?.uid || ""));
    const isSkill = asset.kind === "skill" || asset.kind === "workflow";
    const hasFile = Boolean(asset.fileMeta?.objectKey);
    const pulledLocally = isSkill && state.localSkills.some((s) => s.slug === asset.slug);
    const chunkCount = state.activeTeamRagStatus?.docs?.[asset.id]?.chunkCount;

    // Render Explorer Chrome (Address Bar + Document Command Bar) for Asset Detail View
    const chrome = $("explorerTopChrome");
    const detailsEl = $("detailsPane");
    if (detailsEl) detailsEl.style.display = "none";
    const folderParts = !isSkill && asset.folder ? asset.folder.split("/") : [];
    const canBack = state.navIndex > 0;
    const canFwd = state.navIndex >= 0 && state.navIndex < state.navHistory.length - 1;
    if (chrome) {
      chrome.innerHTML = `
        <div class="win-nav-bar">
          <div class="win-nav-btns">
            <button type="button" id="winNavBack" class="win-nav-btn" title="后退" ${!canBack ? "disabled" : ""}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg>
            </button>
            <button type="button" id="winNavFwd" class="win-nav-btn" title="前进" ${!canFwd ? "disabled" : ""}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg>
            </button>
            <button type="button" id="winNavUp" class="win-nav-btn" title="返回目录">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10l5-5 5 5"/></svg>
            </button>
          </div>
          <div class="win-address-bar">
            <span class="win-address-icon" aria-hidden="true">${getWinAssetIcon(asset, 15)}</span>
            <div class="crumbs">
              <button type="button" class="crumb-btn" id="btnBackCloud">${esc(team.name)}</button>
              ${folderParts
                .map((seg, i) => `<span class="crumb-sep">›</span><button type="button" class="crumb-btn" data-detail-folder="${esc(folderParts.slice(0, i + 1).join("/"))}">${esc(seg)}</button>`)
                .join("")}
              <span class="crumb-sep">›</span>
              <button type="button" class="crumb-btn current" disabled>${esc(asset.title)}</button>
            </div>
          </div>
        </div>
        <div class="win-cmd-bar">
          <div class="win-cmd-group">
            ${canWrite ? `<button type="button" id="btnIterateAsset" class="btn primary sm">编辑</button>` : ""}
            ${isSkill ? `<button type="button" id="btnDetailPull" class="btn ${!canWrite ? "primary" : ""} sm">${pulledLocally ? "重新拉取" : "拉取"}</button>` : ""}
            ${hasFile ? `<button type="button" id="btnDetailDlFile" class="btn ${!canWrite && !isSkill ? "primary" : ""} sm">下载原件</button>` : `<button type="button" id="btnDetailDlMd" class="win-cmd-btn">下载文档</button>`}
            <span class="win-cmd-sep" aria-hidden="true"></span>
            ${!isSkill && canCheckConflicts ? `<button type="button" id="btnCheckConflicts" class="win-cmd-btn" title="对比库内其他资料，排查数值或画法潜在出入">冲突检测</button>` : ""}
            ${!isSkill && canWrite ? `<button type="button" id="btnToggleChecklist" class="win-cmd-btn ${asset.isChecklist ? "active" : ""}" title="标记后，AI 在交付成果前会自动对照此文档逐项自检">${asset.isChecklist ? "取消自检表" : "设为自检表"}</button>` : ""}
            ${!isSkill && canWrite ? `<button type="button" id="btnDetailMove" class="win-cmd-btn">移动</button>` : ""}
            <button type="button" id="btnAssetHist" class="win-cmd-btn">历史版本</button>
            ${canDelete ? `<span class="win-cmd-sep" aria-hidden="true"></span><button type="button" id="btnDeleteAsset" class="win-cmd-btn danger">删除</button>` : ""}
          </div>
          <div class="win-cmd-group">
            <button type="button" id="btnToggleDetailSource" class="win-cmd-btn ${state.detailSourceMode ? "active" : ""}">${state.detailSourceMode ? "排版预览" : "查看源码"}</button>
          </div>
        </div>
      `;
      $("winNavBack")?.addEventListener("click", () => navigateHistory(-1));
      $("winNavFwd")?.addEventListener("click", () => navigateHistory(1));
      $("winNavUp")?.addEventListener("click", () => navigateUpFolder());
      chrome.querySelectorAll("[data-detail-folder]").forEach((btn) => {
        btn.onclick = () => {
          state.currentFolder = btn.dataset.detailFolder || "";
          state.activeView = "cloud";
          state.detailSourceMode = false;
          renderShell();
        };
      });
    }
    if ($("statusLeft")) {
      $("statusLeft").textContent = `${esc(asset.folder || "根目录")}　|　v${asset.version || 1}${chunkCount ? `　|　${chunkCount} 片段已索引` : ""}　|　更新于 ${fmtDate(asset.updatedAt)}`;
    }
    if ($("statusRight")) $("statusRight").innerHTML = "";

    host.innerHTML = `
      <div class="article">
        <h1>${esc(splitAssetTitleAndExt(asset).base)}${splitAssetTitleAndExt(asset).ext ? `<span class="file-ext" style="font-size:14px;margin-left:6px;">${esc(splitAssetTitleAndExt(asset).ext)}</span>` : ""}</h1>
        <div class="row-flex" style="margin-bottom:8px;">
          <span class="micro tabular">${!isSkill ? `${esc(asset.folder || "根目录")} · ` : "Skill · "}v${asset.version || 1}${chunkCount ? ` · ${chunkCount} 片段已索引` : ""}${asset.isChecklist ? " · 交付前必检清单" : ""} · 更新于 ${fmtDate(asset.updatedAt)}</span>
          ${asset.authorName ? `<span class="micro">${esc(asset.authorName)}</span>` : ""}
        </div>
        ${asset.description ? `<div class="muted" style="margin-bottom:12px;">${esc(asset.description)}</div>` : ""}
        ${
          asset.kind === "link" && asset.linkMeta?.url
            ? `<div class="row-flex" style="padding:10px 12px;margin-bottom:12px;background:var(--win-bar);border:1px solid var(--cc-line-1);border-radius:6px;gap:10px;">
                <div style="min-width:0;flex:1;">
                  <div class="micro" style="color:var(--cc-ink-1);font-weight:500;">${esc(asset.linkMeta.provider || "外部链接")}${asset.linkMeta.extractCode ? ` · 提取码：${esc(asset.linkMeta.extractCode)}` : ""}</div>
                  <div class="micro mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(asset.linkMeta.url)}">${esc(asset.linkMeta.url)}</div>
                </div>
                <div style="display:flex;gap:6px;flex-shrink:0;">
                  ${asset.linkMeta.extractCode ? `<button type="button" id="btnCopyExtractCode" class="btn sm">复制提取码</button>` : ""}
                  <button type="button" id="btnCopyLinkUrl" class="btn sm">复制链接</button>
                  <button type="button" id="btnOpenLinkUrl" class="btn ${!canWrite ? "primary" : ""} sm">打开链接</button>
                </div>
              </div>`
            : ""
        }
        ${
          hasFile
            ? `<div class="row-flex" style="padding:8px 12px;margin-bottom:12px;background:var(--win-bar);border:1px solid var(--cc-line-1);border-radius:6px;">
                <span class="micro mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">原件 · ${esc(asset.fileMeta.fileName)} (${fmtSize(asset.fileMeta.sizeBytes)})</span>
                <button type="button" id="btnInlineDl" class="btn sm">下载原件</button>
              </div>`
            : ""
        }
        ${
          isSkill && pulledLocally
            ? `<div class="row-flex" style="padding:8px 12px;margin-bottom:12px;background:var(--win-bar);border:1px solid var(--cc-line-1);border-radius:6px;">
                <span class="micro">已手动拉取到本机全局 Agent 目录</span>
                <button type="button" id="btnRemoveLocalSkill" class="btn ghost sm">移除本地</button>
              </div>`
            : ""
        }
        <div id="detailConflictBox" style="display:none;margin-bottom:12px;"></div>
        ${
          state.detailSourceMode
            ? `<div class="code-box">${esc(asset.content || asset.linkMeta?.url || "（无正文摘要，可下载上方团队存储原件查看）")}</div>`
            : `<div class="md-doc">${renderMarkdownDoc(asset.content || asset.linkMeta?.url || "")}</div>`
        }
      </div>
    `;

    $("btnBackCloud").onclick = () => {
      state.activeView = "cloud";
      state.detailSourceMode = false;
      pushNavHistory({ view: "cloud", folder: state.currentFolder, tab: state.activeLibraryTab });
      renderShell();
    };
    $("btnCopyLinkUrl")?.addEventListener("click", async () => {
      await api.copyText(asset.linkMeta?.url || "");
      showToast("链接已复制");
    });
    $("btnCopyExtractCode")?.addEventListener("click", async () => {
      await api.copyText(asset.linkMeta?.extractCode || "");
      showToast("提取码已复制");
    });
    $("btnOpenLinkUrl")?.addEventListener("click", async () => {
      try {
        await api.openExternal(asset.linkMeta?.url || "");
      } catch (err) {
        showToast(err);
      }
    });
    host.querySelectorAll("[data-copy-code]").forEach((btn) => {
      btn.onclick = async () => {
        const codeEl = btn.parentElement?.querySelector("code");
        const txt = codeEl?.textContent || "";
        await api.copyText(txt);
        const orig = btn.textContent;
        btn.textContent = "已复制";
        setTimeout(() => { if (btn.isConnected) btn.textContent = orig; }, 1400);
      };
    });
    $("btnToggleDetailSource")?.addEventListener("click", () => {
      state.detailSourceMode = !state.detailSourceMode;
      renderAssetDetailView(host);
    });
    $("btnIterateAsset")?.addEventListener("click", () => openAssetEditorModal({ team, existing: asset }));
    $("btnAssetHist").onclick = () => openAssetHistoryModal(team, asset, isAdmin && canWrite);
    $("btnToggleChecklist")?.addEventListener("click", (ev) => withBtnLoading(ev.currentTarget, async () => {
      try {
        const nextVal = !asset.isChecklist;
        await api.apiCall(`/api/collab/teams/${team.id}/simple-assets/${asset.id}`, "PATCH", { isChecklist: nextVal });
        await refreshActiveTeam();
        renderMainContent();
        showToast(nextVal ? "已设为交付前自检清单" : "已取消自检清单标记");
      } catch (err) {
        showToast(err);
      }
    }, "保存中…"));
    $("btnDetailMove")?.addEventListener("click", () => openMoveAssetsModal(team, [asset.id], asset.folder || ""));
    $("btnCheckConflicts")?.addEventListener("click", (ev) => {
      const box = $("detailConflictBox");
      if (!box) return;
      withBtnLoading(ev.currentTarget, async () => {
        try {
          const res = await api.apiCall(`/api/collab/teams/${team.id}/rag/conflicts`, "POST", {
            assetId: asset.id,
            includeStandard: true,
          });
          const items = res.conflicts || [];
          box.style.display = "block";
          if (!items.length) {
            box.innerHTML = `<div style="padding:10px 12px;background:var(--cc-subtle);border-radius:var(--cc-r-sm);"><span class="micro">冲突检测完成（已核对 ${res.checkedChunks || 0} 个片段）· 未发现与库内其他资料的明显冲突</span></div>`;
          } else {
            box.innerHTML = `
              <div style="padding:12px;background:var(--cc-subtle);border-radius:var(--cc-r-sm);">
                <div class="row-flex" style="margin-bottom:8px;">
                  <span class="micro tabular" style="color:var(--cc-text);font-weight:500;">发现 ${items.length} 处潜在交叉或出入</span>
                  <button type="button" id="btnCloseConflicts" class="btn ghost sm" style="height:22px;padding:0 8px;font-size:11px;">收起</button>
                </div>
                <div style="display:flex;flex-direction:column;gap:8px;">
                  ${items
                    .map(
                      (c, idx) => `
                    <div style="padding-top:${idx ? "8px" : "0"};border-top:${idx ? "1px solid var(--cc-hair)" : "none"};">
                      <div class="row-flex" style="gap:8px;margin-bottom:4px;">
                        <span class="row-title" style="font-size:12px;cursor:pointer;" data-open-peer-team="${esc(c.peerTeamId)}" data-open-peer-asset="${esc(c.peerAssetId)}">${esc(c.peerTitle)}</span>
                        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                          <span class="micro tabular">${esc(c.peerSourceLayer === "standard_library" ? "公共标准库" : c.peerTeamName)}${c.peerFolder ? ` / ${esc(c.peerFolder)}` : ""} · v${c.peerVersion} · ${c.similarity}%</span>
                          ${c.divergenceType === "value_diff" ? `<span class="badge warn">数值出入</span>` : ""}
                        </div>
                      </div>
                      ${
                        c.divergenceType === "value_diff" && (c.targetValues?.length || c.peerValues?.length)
                          ? `<div class="micro mono" style="margin-bottom:4px;">本条目：${esc((c.targetValues || []).join(" / ") || "—")} · 对照条目：${esc((c.peerValues || []).join(" / ") || "—")}</div>`
                          : ""
                      }
                      <div class="micro" style="color:var(--cc-muted);line-height:1.5;">${esc(c.peerExcerpt)}</div>
                    </div>`
                    )
                    .join("")}
                </div>
              </div>
            `;
            $("btnCloseConflicts")?.addEventListener("click", () => {
              box.style.display = "none";
            });
            box.querySelectorAll("[data-open-peer-asset]").forEach((el) => {
              el.addEventListener("click", async () => {
                const peerTeamId = el.dataset.openPeerTeam;
                const peerAssetId = el.dataset.openPeerAsset;
                if (!peerAssetId) return;
                if (peerTeamId && peerTeamId !== state.activeTeamId) {
                  state.activeTeamId = peerTeamId;
                  await api.setActiveTeam(peerTeamId);
                  await refreshActiveTeam();
                }
                state.activeAssetId = peerAssetId;
                state.activeView = "asset_detail";
                pushNavHistory({ teamId: state.activeTeamId, view: "asset_detail", folder: state.currentFolder, tab: state.activeLibraryTab, assetId: peerAssetId });
                renderShell();
              });
            });
          }
        } catch (err) {
          showToast(err);
        }
      }, "检测中…");
    });
    $("btnDetailPull")?.addEventListener("click", (ev) => withBtnLoading(ev.currentTarget, () => handlePullSkill(asset), "拉取中…"));
    $("btnDetailDlFile")?.addEventListener("click", (ev) => withBtnLoading(ev.currentTarget, () => handleDownloadByos(team, asset), "下载中…"));
    $("btnInlineDl")?.addEventListener("click", (ev) => withBtnLoading(ev.currentTarget, () => handleDownloadByos(team, asset), "下载中…"));
    $("btnDetailDlMd")?.addEventListener("click", async () => {
      const res = await api.saveMarkdown({ defaultName: `${asset.slug || asset.title}.md`, content: asset.content || "" });
      if (!res.canceled) showToast("已保存到本地");
    });
    $("btnRemoveLocalSkill")?.addEventListener("click", async () => {
      await api.removeLocalSkill({ slug: asset.slug });
      await refreshLocalSkills();
      renderMainContent();
      showToast("已从本机 Agent 目录移除");
    });
    $("btnDeleteAsset")?.addEventListener("click", async () => {
      const ok = await askConfirm({
        title: `删除「${asset.title}」`,
        message: "删除后将从团队知识库目录与云端 RAG 检索索引中立即移除。",
        confirmLabel: "确认删除",
        danger: true,
      });
      if (!ok) return;
      try {
        await api.apiCall(`/api/collab/teams/${team.id}/simple-assets/${asset.id}`, "DELETE");
        state.activeView = "cloud";
        await refreshActiveTeam();
        renderShell();
        showToast("已删除该条目");
      } catch (err) {
        showToast(err);
      }
    });
  }

  // ---- VIEW 3: Per-Team BYOS Storage (Storage-Compute Split) ----
  function renderTeamStorageView(host) {
    const team = state.activeTeamDetail;
    if (!team) {
      host.innerHTML = `<div class="list-box"><div class="empty-state">请先选择一个团队</div></div>`;
      return;
    }
    const isAdmin = Boolean(team.isAdmin || team.role === "owner" || team.role === "admin");
    const st = team.storage || { configured: false };
    let curMode = st.mode === "webdav" ? "webdav" : "s3";
    let curProvider = st.provider || "bitiful";

    const renderForm = () => {
      const storageTitle = team.isStandardLibrary ? "全校总存储配置" : st.inherited ? "存储状态（已继承总存储）" : "空间独立存储";
      const storageSub = team.isStandardLibrary
        ? "配置后，所有隶属此标准库的设计空间自动共用该存储桶（按空间目录隔离）"
        : st.inherited
        ? `当前自动共用「${st.sourceName || "公共标准库"}」的总存储，无需额外配置`
        : "";
      host.innerHTML = `
        <div class="section-bar">
          <div style="min-width:0;">
            <h2 class="page-title">${esc(storageTitle)}</h2>
            ${storageSub ? `<div class="micro">${esc(storageSub)}</div>` : ""}
          </div>
          <span class="badge ${st.configured ? "ok" : "mist"}">${st.configured ? (st.inherited ? "已继承" : "已接入") : "未配置"}</span>
        </div>

        <div class="surface-card storage-form">
          <div class="chip-group" style="margin-bottom:16px;">
            ${STORAGE_PRESETS.map((p) => `<button type="button" class="chip ${curProvider === p.id ? "active" : ""}" data-preset="${p.id}">${esc(p.label)}</button>`).join("")}
          </div>

          <div class="field">
            <label class="field-label" for="stEndpoint">服务地址
              <span class="storage-security" title="仅支持 HTTPS 加密连接">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><rect x="3" y="7" width="10" height="8" rx="2"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/></svg>HTTPS
              </span>
            </label>
            <input id="stEndpoint" type="url" value="${esc(st.endpoint || (STORAGE_PRESETS.find((p) => p.id === curProvider)?.endpoint || ""))}" ${!isAdmin ? "disabled" : ""} />
          </div>

          ${
            curMode === "webdav"
              ? `
                <div class="field">
                  <label class="field-label" for="stUser">WebDAV 账号</label>
                  <input id="stUser" type="text" value="${esc(st.username || "")}" ${!isAdmin ? "disabled" : ""} />
                </div>
                <div class="field">
                  <label class="field-label" for="stPass">应用密码</label>
                  <input id="stPass" type="password" placeholder="${st.configured && st.mode === "webdav" ? "留空保持不变" : ""}" ${!isAdmin ? "disabled" : ""} />
                </div>
                <div class="field">
                  <label class="field-label" for="stBasePath">根路径目录</label>
                  <input id="stBasePath" type="text" value="${esc(st.basePath || "QUT-ARAG")}" ${!isAdmin ? "disabled" : ""} />
                </div>
              `
              : `
                <div class="row-flex">
                  <div class="field">
                    <label class="field-label" for="stBucket">存储桶名（Bucket）</label>
                    <input id="stBucket" type="text" value="${esc(st.bucket || "")}" ${!isAdmin ? "disabled" : ""} />
                  </div>
                  <div class="field">
                    <label class="field-label" for="stRegion">区域（Region）</label>
                    <input id="stRegion" type="text" value="${esc(st.region || STORAGE_PRESETS.find((p) => p.id === curProvider)?.region || "auto")}" ${!isAdmin ? "disabled" : ""} />
                  </div>
                </div>
                <div class="field">
                  <label class="field-label" for="stAk">Access Key ID</label>
                  <input id="stAk" type="text" value="${esc(st.accessKeyId || "")}" ${!isAdmin ? "disabled" : ""} />
                </div>
                <div class="field">
                  <label class="field-label" for="stSk">Secret Access Key</label>
                  <input id="stSk" type="password" placeholder="${st.configured && st.mode !== "webdav" ? "留空保持不变" : ""}" ${!isAdmin ? "disabled" : ""} />
                </div>
                <div class="field">
                  <label class="field-label">公开下载域名（选填）</label>
                  <input title="留空使用 5 分钟临时签名链接" id="stPubUrl" type="url" value="${esc(st.publicBaseUrl || "")}" ${!isAdmin ? "disabled" : ""} />
                </div>
              `
          }

          ${
            isAdmin
              ? `<div class="row-flex storage-actions">
                  <div style="display:flex;gap:8px;">
                    <button type="button" id="btnTestStorage" class="btn sm">测试连接</button>
                    ${st.configured ? `<button type="button" id="btnClearStorage" class="btn danger sm">解绑</button>` : ""}
                  </div>
                  <button type="button" id="btnSaveStorage" class="btn primary sm">保存配置</button>
                </div>`
              : `<div class="micro">仅团队负责人或管理员可修改存储配置。</div>`
          }
        </div>
      `;

      const collectBody = () => {
        const preset = STORAGE_PRESETS.find((p) => p.id === curProvider);
        if (curMode === "webdav") {
          return {
            mode: "webdav",
            provider: curProvider,
            endpoint: $("stEndpoint").value.trim(),
            username: $("stUser").value.trim(),
            password: $("stPass").value.trim(),
            basePath: $("stBasePath").value.trim() || "QUT-ARAG",
          };
        }
        return {
          mode: "s3",
          provider: curProvider,
          endpoint: $("stEndpoint").value.trim(),
          bucket: $("stBucket").value.trim(),
          region: $("stRegion").value.trim() || "auto",
          accessKeyId: $("stAk").value.trim(),
          secretAccessKey: $("stSk").value.trim(),
          publicBaseUrl: $("stPubUrl").value.trim(),
          pathStyle: preset ? preset.pathStyle !== false : true,
        };
      };

      host.querySelectorAll("[data-preset]").forEach((btn) => {
        btn.onclick = () => {
          if (!isAdmin) return;
          const p = STORAGE_PRESETS.find((x) => x.id === btn.dataset.preset);
          if (!p) return;
          curProvider = p.id;
          curMode = p.mode;
          st.endpoint = p.endpoint;
          if (p.region) st.region = p.region;
          renderForm();
        };
      });

      $("btnTestStorage")?.addEventListener("click", (ev) => withBtnLoading(ev.currentTarget, async () => {
        try {
          const res = await api.apiCall(`/api/collab/teams/${team.id}/storage/test`, "POST", collectBody());
          showToast(res.message || "存储连接测试通过");
        } catch (err) {
          showToast(err);
        }
      }, "测试中…"));

      $("btnSaveStorage")?.addEventListener("click", (ev) => withBtnLoading(ev.currentTarget, async () => {
        try {
          await api.apiCall(`/api/collab/teams/${team.id}/storage`, "POST", collectBody());
          await refreshActiveTeam();
          renderShell();
          showToast("团队存储配置已保存");
        } catch (err) {
          showToast(err);
        }
      }, "保存中…"));

      $("btnClearStorage")?.addEventListener("click", async (ev) => {
        const btn = ev.currentTarget;
        const ok = await askConfirm({
          title: "解绑团队自有存储",
          message: "解绑后将清除服务器保存的加密密钥（不会删除你桶里的历史文件）。",
          confirmLabel: "确认解绑",
          danger: true,
        });
        if (!ok) return;
        await withBtnLoading(btn, async () => {
          try {
            await api.apiCall(`/api/collab/teams/${team.id}/storage`, "DELETE");
            await refreshActiveTeam();
            renderShell();
            showToast("已解绑团队存储");
          } catch (err) {
            showToast(err);
          }
        }, "解绑中…");
      });
    };

    renderForm();
  }

  // ---- VIEW 4: Remote MCP Setup, PAT Management & Manual Skill Pull Targets ----
  function renderMcpSetupView(host) {
    const mcpUrl = state.mcpEndpointUrl || `${String(state.serverUrl || "").replace(/\/+$/, "")}/api/mcp`;
    const displayTok = state.latestGeneratedToken || "<你的个人访问令牌 qar_pat_…>";
    const mcpJson = JSON.stringify(
      {
        mcpServers: {
          "qut-arag": {
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${displayTok}`,
            },
          },
        },
      },
      null,
      2
    );

    host.innerHTML = `
      <div class="section-bar">
        <div style="min-width:0;">
          <h2 class="page-title">远程 MCP 接入</h2>
          <div class="micro mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(mcpUrl)}">${esc(mcpUrl)}</div>
        </div>
        <button type="button" id="btnGenPat" class="btn primary sm">生成令牌</button>
      </div>

      ${
        state.latestGeneratedToken
          ? `<div class="surface-card">
              <div class="row-flex" style="margin-bottom:8px;">
                <span style="font-weight:500;">新令牌（仅展示一次，请妥善保存）</span>
                <button type="button" id="btnCopyNewPat" class="btn sm">复制令牌</button>
              </div>
              <div class="code-box">${esc(state.latestGeneratedToken)}</div>
            </div>`
          : ""
      }

      <div class="section-bar" style="margin-bottom:8px;">
        <span style="font-weight:600;font-size:14px;">客户端</span>
        <span class="micro">优先沿用有效密钥，自动同步最新地址、触发规则并重启</span>
      </div>
      <div class="list-box" style="margin-bottom:16px;">
        ${(state.mcpClients || [])
          .slice()
          .sort((a, b) => Number(Boolean(b.outdated)) - Number(Boolean(a.outdated)) || Number(b.installed) - Number(a.installed) || Number(b.detected) - Number(a.detected))
          .map((c) => {
            const isOutdated = Boolean(c.outdated);
            const stLabel = isOutdated
              ? `<span class="badge warn">已过时</span>`
              : c.installed
              ? `<span class="badge ok">已导入</span>`
              : c.detected
              ? `<span class="micro">已检测到</span>`
              : `<span class="micro">未检测到</span>`;
            const btnLabel = isOutdated ? "重新导入重启" : c.installed ? "更新重启" : "导入重启";
            const outdatedSub = isOutdated
              ? `<div class="row-sub" style="color:var(--cc-warn);font-weight:500;">${esc(c.label)} 已过时，需要重新导入重启${c.outdatedReasons?.length ? `（${esc(c.outdatedReasons.join(" · "))}）` : ""}</div>`
              : "";
            return `<div class="list-row" style="cursor:default;">
              <div class="row-main">
                <div class="row-title">
                  <span>${esc(c.label)}</span>
                  <span class="micro mono">${c.format.toUpperCase()}</span>
                </div>
                ${outdatedSub}
                <div class="row-sub mono" title="${esc(c.configPath)}">${esc(c.configPath)}</div>
              </div>
              <div class="row-right">
                ${stLabel}
                <button type="button" class="btn sm" data-install-mcp="${esc(c.id)}" title="${isOutdated ? `${esc(c.label)} 已过时，点击重新导入并重启恢复最新连接` : "一键写入 MCP 配置并自动重启该客户端"}">${btnLabel}</button>
                ${c.installed || c.legacyInstalled ? `<button type="button" class="btn ghost sm" data-remove-mcp="${esc(c.id)}">移除</button>` : ""}
              </div>
            </div>`;
          })
          .join("")}
      </div>

      <div class="surface-card">
        <div class="row-flex" style="margin-bottom:8px;">
          <span style="font-weight:500;">手动配置 · mcp.json</span>
          <button type="button" id="btnCopyMcpJson" class="btn sm">复制配置</button>
        </div>
        <div class="code-box">${esc(mcpJson)}</div>
      </div>

      <div class="surface-card">
        <div class="row-flex" style="margin-bottom:8px;">
          <span style="font-weight:500;" title="一次性粘贴到 Codex / Antigravity / Cursor / Claude Code 等客户端的全局自定义指令中">全局 Agent 触发规则</span>
          <button type="button" id="btnCopyTriggerRule" class="btn sm">复制规则</button>
        </div>
        <div class="code-box">${esc(AGENT_TRIGGER_RULE)}</div>
      </div>

      <div class="surface-card">
        <div style="font-weight:500;margin-bottom:8px;">手动拉取 Skill 的本机目标目录</div>
        <div class="micro" style="margin-bottom:8px;">仅手动拉取时写入所选目录。</div>
        <div class="chip-group">
          ${state.skillTargetCatalog
            .map((t) => {
              const on = state.skillTargets.includes(t.id);
              return `<button type="button" class="chip ${on ? "active" : ""}" data-skill-target="${esc(t.id)}" title="${esc(t.dir)}">${esc(t.label)}</button>`;
            })
            .join("")}
        </div>
      </div>

      <div class="section-bar">
        <span style="font-weight:600;font-size:14px;">已签发令牌</span>
        <span class="micro tabular">${state.patTokens.length} 个活跃</span>
      </div>

      ${
        !state.patTokens.length
          ? `<div class="list-box"><div class="empty-state">尚未生成访问令牌。点击右上角「生成令牌」后即可接入任意支持 MCP 的 Agent。</div></div>`
          : `<div class="list-box">
              ${state.patTokens
                .map(
                  (t) => `<div class="list-row">
                    <div class="row-main">
                      <div class="row-title">
                        <span>${esc(t.name)}</span>
                        <span class="micro mono">${esc(t.prefix || "")}</span>
                      </div>
                      <div class="row-sub tabular">创建 ${fmtDate(t.createdAt)}${t.lastUsedAt ? ` · 最近使用 ${fmtDate(t.lastUsedAt)}` : " · 尚未使用"}</div>
                    </div>
                    <div class="row-right">
                      <button type="button" class="btn ghost sm" data-revoke-pat="${esc(t.id)}">撤销</button>
                    </div>
                  </div>`
                )
                .join("")}
            </div>`
      }
    `;

    $("btnGenPat").onclick = (ev) => withBtnLoading(ev.currentTarget, async () => {
      try {
        const created = await api.createToken(`Agent-${new Date().toISOString().slice(5, 10)}`);
        state.latestGeneratedToken = created.token;
        await refreshPatTokens();
        renderMainContent();
        await api.copyText(created.token);
        showToast("新令牌已生成并复制到剪贴板");
      } catch (err) {
        showToast(err);
      }
    }, "生成中…");

    $("btnCopyNewPat")?.addEventListener("click", async () => {
      await api.copyText(state.latestGeneratedToken);
      showToast("令牌已复制");
    });

    $("btnCopyMcpJson").onclick = async () => {
      await api.copyText(mcpJson);
      showToast("MCP 配置已复制到剪贴板");
    };

    $("btnCopyTriggerRule").onclick = async () => {
      await api.copyText(AGENT_TRIGGER_RULE);
      showToast("全局触发规则已复制到剪贴板");
    };

    host.querySelectorAll("[data-install-mcp]").forEach((btn) => {
      btn.onclick = () => withBtnLoading(btn, async () => {
        const clientId = btn.dataset.installMcp;
        try {
          const res = await api.installMcpClient({
            clientId,
            token: state.latestGeneratedToken || "",
            autoRestart: true,
          });
          if (res.token) state.latestGeneratedToken = res.token;
          await Promise.all([refreshMcpClients(), refreshPatTokens()]);
          renderShell();
          const ruleNote = res.reusedToken
            ? "（沿用原密钥，已同步最新规则）"
            : res.ruleInstalled
            ? "（含无感触发规则）"
            : "";
          if (res.restarted) {
            showToast(`已导入${ruleNote}并自动重启 ${res.label}`);
          } else if (res.launched) {
            showToast(`已导入${ruleNote}并启动 ${res.label}`);
          } else {
            showToast(`已导入${ruleNote}到 ${res.label}（新开会话生效）`);
          }
        } catch (err) {
          showToast(err);
        }
      }, "导入中…");
    });

    host.querySelectorAll("[data-remove-mcp]").forEach((btn) => {
      btn.onclick = () => withBtnLoading(btn, async () => {
        const clientId = btn.dataset.removeMcp;
        try {
          await api.uninstallMcpClient({ clientId });
          await refreshMcpClients();
          renderShell();
          showToast("已从该客户端配置中移除 QUT-ARAG MCP");
        } catch (err) {
          showToast(err);
        }
      }, "移除中…");
    });

    host.querySelectorAll("[data-skill-target]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.skillTarget;
        const set = new Set(state.skillTargets);
        if (set.has(id)) {
          if (set.size === 1) return showToast("至少保留一个目标目录");
          set.delete(id);
        } else {
          set.add(id);
        }
        const res = await api.setSkillTargets([...set]);
        state.skillTargets = res.skillTargets;
        renderMainContent();
        showToast("已更新 Skill 拉取目标目录");
      };
    });

    host.querySelectorAll("[data-revoke-pat]").forEach((btn) => {
      btn.onclick = async (ev) => {
        ev.stopPropagation();
        const ok = await askConfirm({
          title: "撤销访问令牌",
          message: "撤销后，使用该令牌连接的外部 Agent 将立即失去访问权限。",
          confirmLabel: "确认撤销",
          danger: true,
        });
        if (!ok) return;
        try {
          await api.revokeToken(btn.dataset.revokePat);
          await refreshPatTokens();
          renderMainContent();
          showToast("令牌已撤销");
        } catch (err) {
          showToast(err);
        }
      };
    });
  }

  // ---- VIEW 4.5: Admin Role & Permission Governance ----
  function renderRolesView(host) {
    const isSysAdmin = getUserGlobalRole() === "admin";
    if (!isSysAdmin) {
      host.innerHTML = `<div class="empty-state">仅系统管理员可访问角色与权限管理。</div>`;
      return;
    }
    const users = state.adminUsers || [];
    const invites = state.adminRoleInvites || [];
    const adminCnt = users.filter((u) => u.globalRole === "admin").length;
    const teacherCnt = users.filter((u) => u.globalRole === "teacher").length;
    const studentCnt = users.filter((u) => u.globalRole === "student").length;

    host.innerHTML = `
      <div class="section-bar">
        <div style="min-width:0;">
          <h2 class="page-title">角色权限</h2>
          <div class="micro tabular">管理员 ${adminCnt} · 教师 ${teacherCnt} · 学生 ${studentCnt}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" id="btnRefreshRoles" class="btn ghost sm ${state.rolesLoading ? "is-loading" : ""}" ${state.rolesLoading ? "disabled" : ""}>${state.rolesLoading ? `<span class="cc-spinner" aria-hidden="true"></span><span>加载中…</span>` : "刷新"}</button>
          <button type="button" id="btnNewTeacherCode" class="btn primary sm">生成教师码</button>
        </div>
      </div>

      <div class="section-bar" style="margin-bottom:8px;">
        <span style="font-weight:600;font-size:13px;">账号角色分配</span>
        <span class="micro">管理员可维护公共标准库 · 教师可建课程空间 · 学生默认只读课程并可自建个人空间</span>
      </div>

      ${
        state.rolesLoading && !users.length
          ? `<div class="list-box" style="margin-bottom:16px;">${[0, 1, 2].map(() => `<div class="list-row" style="cursor:default;"><div class="row-main"><div class="skel skel-title"></div><div class="skel skel-sub"></div></div><div class="skel skel-pill"></div></div>`).join("")}</div>`
          : `<div class="list-box" style="margin-bottom:16px;">
              ${
                !users.length
                  ? `<div class="empty-state">暂无已登录账号记录。</div>`
                  : users
                      .map((u) => {
                        const isSelf = String(u.uid) === String(state.user?.uid || "");
                        const locked = Boolean(u.isBootstrapAdmin || isSelf);
                        return `<div class="list-row" style="cursor:default;">
                          <div class="row-main">
                            <div class="row-title">
                              <span>${esc(u.displayName)}</span>
                              <span class="micro tabular">UID ${esc(u.uid)}${u.isBootstrapAdmin ? " · 初始管理员" : isSelf ? " · 当前账号" : ""}</span>
                            </div>
                            <div class="row-sub tabular">${u.school ? `${esc(u.school)} · ` : ""}已加入 ${u.teamCount || 0} 个空间 · 更新于 ${fmtDate(u.updatedAt)}</div>
                          </div>
                          <div class="row-right">
                            <select class="role-select" data-user-role="${esc(u.uid)}" aria-label="设置 ${esc(u.displayName)} 的角色" ${locked ? "disabled" : ""}>
                              <option value="admin" ${u.globalRole === "admin" ? "selected" : ""}>管理员</option>
                              <option value="teacher" ${u.globalRole === "teacher" ? "selected" : ""}>教师</option>
                              <option value="student" ${u.globalRole === "student" ? "selected" : ""}>学生</option>
                            </select>
                          </div>
                        </div>`;
                      })
                      .join("")
              }
            </div>`
      }

      <div class="section-bar" style="margin-bottom:8px;">
        <span style="font-weight:600;font-size:13px;">教师认证码</span>
        <span class="micro tabular">${invites.length} 个有效</span>
      </div>
      <div class="list-box">
        ${
          !invites.length
            ? `<div class="empty-state">暂无教师认证码。点击右上角「生成教师码」，教师输入即可自助升级身份。</div>`
            : invites
                .map(
                  (inv) => `<div class="list-row" style="cursor:default;">
                    <div class="row-main">
                      <div class="row-title">
                        <span class="mono">${esc(inv.code)}</span>
                        <span class="micro">${esc(inv.label || "教师认证码")}</span>
                      </div>
                      <div class="row-sub tabular">已用 ${inv.usedCount}/${inv.maxUses} 次 · ${inv.expired ? "已过期" : `截止 ${fmtDate(inv.expiresAt)}`}</div>
                    </div>
                    <div class="row-right">
                      <button type="button" class="btn sm" data-copy-tcode="${esc(inv.code)}">复制</button>
                      <button type="button" class="btn ghost sm" style="color:var(--cc-err);" data-revoke-tcode="${esc(inv.id)}">作废</button>
                    </div>
                  </div>`
                )
                .join("")
        }
      </div>
    `;

    $("btnRefreshRoles")?.addEventListener("click", () => refreshAdminRoles());
    $("btnNewTeacherCode")?.addEventListener("click", () => {
      openModal({
        title: "生成教师认证码",
        bodyHtml: `
          <div class="field">
            <label class="field-label" for="tcLabel">备注</label>
            <input id="tcLabel" type="text" value="建筑学院教师认证" />
          </div>
          <div class="field-grid">
            <div class="field">
              <label class="field-label" for="tcMax">可用人数</label>
              <input id="tcMax" type="number" min="1" max="500" value="30" />
            </div>
            <div class="field">
              <label class="field-label" for="tcDays">有效天数</label>
              <input id="tcDays" type="number" min="1" max="365" value="30" />
            </div>
          </div>
        `,
        footHtml: `
          <button type="button" class="btn ghost" id="tcCancel">取消</button>
          <button type="button" class="btn primary" id="tcCreate">生成</button>
        `,
        onMount: (body, foot) => {
          foot.querySelector("#tcCancel").onclick = closeModal;
          foot.querySelector("#tcCreate").onclick = (ev) => withBtnLoading(ev.currentTarget, async () => {
            try {
              const res = await api.apiCall("/api/collab/admin/role-invites", "POST", {
                label: body.querySelector("#tcLabel").value.trim(),
                maxUses: Number(body.querySelector("#tcMax").value || 30),
                expiresInDays: Number(body.querySelector("#tcDays").value || 30),
              });
              closeModal();
              if (res?.invite?.code) {
                await api.copyText(res.invite.code);
                showToast(`已生成并复制教师码：${res.invite.code}`);
              } else {
                showToast("已生成教师认证码");
              }
              await refreshAdminRoles();
            } catch (err) {
              showToast(err);
            }
          }, "生成中…");
        },
      });
    });

    host.querySelectorAll("[data-user-role]").forEach((sel) => {
      sel.onchange = async () => {
        const uid = sel.dataset.userRole;
        const role = sel.value;
        sel.disabled = true;
        try {
          await api.apiCall(`/api/collab/admin/users/${encodeURIComponent(uid)}/role`, "POST", { role });
          showToast(`已调整为${getGlobalRoleLabel(role)}`);
          await refreshAdminRoles();
        } catch (err) {
          showToast(err);
          await refreshAdminRoles();
        }
      };
    });

    host.querySelectorAll("[data-copy-tcode]").forEach((btn) => {
      btn.onclick = async () => {
        await api.copyText(btn.dataset.copyTcode);
        showToast("认证码已复制");
      };
    });

    host.querySelectorAll("[data-revoke-tcode]").forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api.apiCall(`/api/collab/admin/role-invites/${btn.dataset.revokeTcode}/revoke`, "POST", {});
          showToast("认证码已作废");
          await refreshAdminRoles();
        } catch (err) {
          showToast(err);
        }
      };
    });
  }

  function openRedeemTeacherModal() {
    openModal({
      title: "教师身份认证",
      bodyHtml: `
        <div class="micro" style="margin-bottom:12px;">输入管理员发放的教师认证码，验证通过后即可创建面向班级的只读课程设计空间。</div>
        <div class="field">
          <label class="field-label" for="redeemCodeInput">教师认证码</label>
          <input id="redeemCodeInput" type="text" />
        </div>
      `,
      footHtml: `
        <button type="button" class="btn ghost" id="rdCancel">取消</button>
        <button type="button" class="btn primary" id="rdSubmit">验证升级</button>
      `,
      onMount: (body, foot) => {
        const inp = body.querySelector("#redeemCodeInput");
        setTimeout(() => inp?.focus(), 30);
        foot.querySelector("#rdCancel").onclick = closeModal;
        const submit = () => withBtnLoading(foot.querySelector("#rdSubmit"), async () => {
          const code = inp.value.trim();
          if (!code) return showToast("请输入教师认证码");
          try {
            const res = await api.apiCall("/api/collab/roles/redeem-code", "POST", { code });
            closeModal();
            await loadAllData();
            showToast(res.message || "已升级为教师身份");
          } catch (err) {
            showToast(err);
          }
        }, "验证中…");
        foot.querySelector("#rdSubmit").onclick = submit;
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") submit();
        });
      },
    });
  }

  function openAccountSettingsModal() {
    if (!state.user) return;
    openModal({
      title: "账号与安全",
      bodyHtml: `
        <div class="field">
          <label class="field-label" for="acName">显示姓名</label>
          <div class="row-flex">
            <input id="acName" type="text" value="${esc(state.user.displayName || "")}" />
            <button type="button" id="acSaveName" class="btn sm">保存</button>
          </div>
        </div>
        <hr style="border:0;border-top:1px solid var(--cc-line-1);margin:16px 0;" />
        <div style="font-weight:500;font-size:13px;margin-bottom:10px;">修改登录密码</div>
        <div class="field">
          <label class="field-label" for="acOldPw">原密码</label>
          <input id="acOldPw" type="password" autocomplete="current-password" />
        </div>
        <div class="field">
          <label class="field-label" for="acNewPw">新密码（至少 6 位）</label>
          <input id="acNewPw" type="password" autocomplete="new-password" />
        </div>
        <div class="field">
          <label class="field-label" for="acNewPw2">确认新密码</label>
          <input id="acNewPw2" type="password" autocomplete="new-password" />
        </div>
      `,
      footHtml: `
        <button type="button" class="btn ghost" id="acClose">关闭</button>
        <button type="button" class="btn primary" id="acSavePw">更新密码</button>
      `,
      onMount: (body, foot) => {
        foot.querySelector("#acClose").onclick = closeModal;
        body.querySelector("#acSaveName").onclick = (ev) => withBtnLoading(ev.currentTarget, async () => {
          const displayName = body.querySelector("#acName").value.trim();
          if (!displayName) return showToast("请输入显示姓名");
          try {
            await api.updateProfile({ displayName });
            await loadAllData();
            showToast("显示姓名已更新");
          } catch (err) {
            showToast(err);
          }
        }, "保存中…");
        const submitPw = () => withBtnLoading(foot.querySelector("#acSavePw"), async () => {
          const oldPassword = body.querySelector("#acOldPw").value;
          const newPassword = body.querySelector("#acNewPw").value;
          const newPassword2 = body.querySelector("#acNewPw2").value;
          if (!oldPassword || !newPassword) return showToast("请填写原密码与新密码");
          if (newPassword !== newPassword2) return showToast("两次输入的新密码不一致");
          try {
            await api.changePassword({ oldPassword, newPassword });
            closeModal();
            showToast("密码已更新");
          } catch (err) {
            showToast(err);
          }
        }, "更新中…");
        foot.querySelector("#acSavePw").onclick = submitPw;
        body.querySelector("#acNewPw2").addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") submitPw();
        });
      },
    });
  }

  // ---- VIEW 5: Members, Space Settings & Standard Library Controls ----
  function renderMembersView(host) {
    const team = state.activeTeamDetail;
    if (!team) return;
    const isAdmin = Boolean(team.isAdmin || team.role === "owner" || team.role === "admin");
    const isOwner = team.role === "owner";
    const isPlatformAdmin = Boolean(state.user?.isPlatformAdmin);
    const isStandard = Boolean(team.isStandardLibrary);
    const myUid = String(state.user?.uid || "");
    const members = team.members || [];

    host.innerHTML = `
      <div class="section-bar">
        <div class="row-title">
          <button type="button" id="btnBackFromMem" class="btn ghost sm" style="padding:0 12px;">← 返回</button>
          <span class="page-title">${isStandard ? "标准库管理" : "成员与空间设置"}</span>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${!isStandard && !isOwner ? `<button type="button" id="btnLeaveTeam" class="btn ghost sm" style="color:var(--cc-err);">退出空间</button>` : ""}
          ${isAdmin && !isStandard && team.inviteCode ? `<button type="button" id="btnCopyInvite" class="btn primary sm">复制邀请码 ${esc(team.inviteCode)}</button>` : ""}
        </div>
      </div>

      <div class="list-box" style="margin-bottom:16px;">
        ${members
          .map((m) => {
            const canManageMem = !isStandard && isAdmin && m.role !== "owner" && String(m.uid) !== myUid;
            const roleText = m.role === "owner" ? "负责人" : m.role === "admin" ? (team.studioKind === "course" ? "助教/管理" : "管理") : team.studioKind === "course" ? "只读" : "成员";
            return `<div class="list-row" style="cursor:default;">
              <div class="row-main">
                <div class="row-title">${esc(m.displayName)}</div>
                <div class="row-sub tabular">加入于 ${fmtDate(m.joinedAt)}</div>
              </div>
              <div class="row-right">
                <span class="micro">${m.globalRoleLabel ? `${esc(m.globalRoleLabel)} · ` : ""}${roleText}</span>
                ${
                  canManageMem
                    ? `<span class="row-hover-actions">
                        <button type="button" class="btn ghost sm" data-mem-role="${esc(m.uid)}" data-next-role="${m.role === "admin" ? "member" : "admin"}">${m.role === "admin" ? "降成员" : "设管理"}</button>
                        <button type="button" class="btn ghost sm" style="color:var(--cc-err);" data-mem-remove="${esc(m.uid)}" data-mem-name="${esc(m.displayName)}">移除</button>
                      </span>`
                    : ""
                }
              </div>
            </div>`;
          })
          .join("")}
      </div>

      ${
        isAdmin || isPlatformAdmin
          ? `<div class="surface-card">
              <div class="row-flex" style="flex-wrap:wrap;">
                <div>
                  <div style="font-weight:500;">空间管理</div>
                  <div class="micro">${isStandard ? "当前为全员自动挂载的只读公共标准库" : team.archived ? "当前空间已结课归档为只读状态" : "重置邀请码、复用资料、结课归档或删除空间"}</div>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  ${isOwner || (isStandard && isAdmin) ? `<button type="button" id="btnRenameSpace" class="btn sm">重命名</button>` : ""}
                  ${isAdmin && !isStandard ? `<button type="button" id="btnResetInvite" class="btn sm">重置邀请码</button>` : ""}
                  ${isAdmin ? `<button type="button" id="btnCloneTeam" class="btn sm">克隆空间</button>` : ""}
                  ${isOwner && !isStandard ? `<button type="button" id="btnArchiveTeam" class="btn sm">${team.archived ? "解除归档" : "结课归档"}</button>` : ""}
                  ${isPlatformAdmin ? `<button type="button" id="btnToggleStandard" class="btn sm">${isStandard ? "取消标准库" : "设为标准库"}</button>` : ""}
                  ${(isOwner || isPlatformAdmin) && !isStandard ? `<button type="button" id="btnDeleteTeam" class="btn danger sm">删除空间</button>` : ""}
                </div>
              </div>
            </div>`
          : ""
      }
    `;

    $("btnBackFromMem").onclick = () => {
      state.activeView = "cloud";
      pushNavHistory({ view: "cloud", folder: state.currentFolder, tab: state.activeLibraryTab });
      renderShell();
    };
    $("btnLeaveTeam")?.addEventListener("click", async () => {
      const ok = await askConfirm({
        title: `退出「${team.name}」`,
        message: "退出后将不再自动联查该空间文档，后续可凭邀请码重新加入。",
        confirmLabel: "确认退出",
        danger: true,
      });
      if (!ok) return;
      try {
        await api.apiCall(`/api/collab/teams/${team.id}/leave`, "POST", {});
        state.activeTeamId = "";
        state.activeView = "cloud";
        await loadAllData();
        showToast(`已退出「${team.name}」`);
      } catch (err) {
        showToast(err);
      }
    });
    $("btnDeleteTeam")?.addEventListener("click", async () => {
      const ok = await askConfirm({
        title: `永久删除「${team.name}」`,
        message: "删除后该空间及其云端条目和检索索引将不可恢复（不影响公共标准库）。",
        confirmLabel: "确认删除",
        danger: true,
      });
      if (!ok) return;
      try {
        await api.apiCall(`/api/collab/teams/${team.id}`, "DELETE");
        state.activeTeamId = "";
        state.activeView = "cloud";
        await loadAllData();
        showToast(`已删除空间「${team.name}」`);
      } catch (err) {
        showToast(err);
      }
    });
    host.querySelectorAll("[data-mem-role]").forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api.apiCall(`/api/collab/teams/${team.id}/members/${encodeURIComponent(btn.dataset.memRole)}/role`, "POST", {
            role: btn.dataset.nextRole,
          });
          await refreshActiveTeam();
          renderMainContent();
          showToast(btn.dataset.nextRole === "admin" ? "已设为空间管理员" : "已调整为普通成员");
        } catch (err) {
          showToast(err);
        }
      };
    });
    host.querySelectorAll("[data-mem-remove]").forEach((btn) => {
      btn.onclick = async () => {
        const ok = await askConfirm({
          title: `移除成员「${btn.dataset.memName}」`,
          message: "移除后该成员将失去本空间的访问权限。",
          confirmLabel: "确认移除",
          danger: true,
        });
        if (!ok) return;
        try {
          await api.apiCall(`/api/collab/teams/${team.id}/members/${encodeURIComponent(btn.dataset.memRemove)}`, "DELETE");
          await refreshActiveTeam();
          renderMainContent();
          showToast("已移除成员");
        } catch (err) {
          showToast(err);
        }
      };
    });
    $("btnRenameSpace")?.addEventListener("click", () => {
      openModal({
        title: "重命名空间",
        bodyHtml: `
          <div class="field">
            <label class="field-label" for="rsName">空间名称</label>
            <input id="rsName" type="text" value="${esc(team.name)}" />
          </div>
        `,
        footHtml: `
          <button type="button" class="btn ghost" id="rsCancel">取消</button>
          <button type="button" class="btn primary" id="rsSave">保存</button>
        `,
        onMount: (body, foot) => {
          const inp = body.querySelector("#rsName");
          setTimeout(() => { inp?.focus(); inp?.select(); }, 30);
          foot.querySelector("#rsCancel").onclick = closeModal;
          const submit = async () => {
            const nextName = inp.value.trim();
            if (!nextName) return showToast("请输入空间名称");
            try {
              await api.apiCall(`/api/collab/teams/${team.id}/update`, "POST", { name: nextName });
              closeModal();
              await loadAllData();
              showToast("空间名称已更新");
            } catch (err) {
              showToast(err);
            }
          };
          foot.querySelector("#rsSave").onclick = submit;
          inp.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") submit();
          });
        },
      });
    });
    $("btnCopyInvite")?.addEventListener("click", async () => {
      await api.copyText(team.inviteCode);
      showToast("邀请码已复制");
    });
    $("btnResetInvite")?.addEventListener("click", (ev) => withBtnLoading(ev.currentTarget, async () => {
      await api.apiCall(`/api/collab/teams/${team.id}/invite-code/reset`, "POST", {});
      await refreshActiveTeam();
      renderMainContent();
      showToast("邀请码已重置");
    }, "重置中…"));
    $("btnCloneTeam")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      const ok = await askConfirm({ title: "克隆空间", message: `将复制「${team.name}」的全部条目到一个新空间中。`, confirmLabel: "确认克隆" });
      if (!ok) return;
      await withBtnLoading(btn, async () => {
        await api.apiCall(`/api/collab/teams/${team.id}/clone`, "POST", { name: `${team.name} (副本)` });
        await loadAllData();
        showToast("空间已克隆");
      }, "克隆中…");
    });
    $("btnArchiveTeam")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      const nextArch = !team.archived;
      const ok = await askConfirm({
        title: nextArch ? "结课归档空间" : "解除归档",
        message: nextArch ? "归档后本空间将转为只读留档，不再允许上传或修改，随时可解除。" : "解除归档后将恢复协作编辑。",
        confirmLabel: nextArch ? "确认归档" : "恢复协作",
      });
      if (!ok) return;
      await withBtnLoading(btn, async () => {
        await api.apiCall(`/api/collab/teams/${team.id}/archive`, "POST", { archived: nextArch });
        await loadAllData();
        showToast(nextArch ? "空间已结课归档" : "已解除归档");
      }, "处理中…");
    });
    $("btnToggleStandard")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      const nextStd = !isStandard;
      const ok = await askConfirm({
        title: nextStd ? "设为全员公共标准库" : "取消公共标准库属性",
        message: nextStd
          ? "开启后，全校所有登录账号将自动挂载该标准库（普通用户只读，仅管理员可修改），且所有设计空间检索与自检将自动联查本库。"
          : "取消后将恢复为普通设计空间，不再自动向全员挂载。",
        confirmLabel: nextStd ? "确认设为标准库" : "确认取消",
      });
      if (!ok) return;
      await withBtnLoading(btn, async () => {
        try {
          await api.apiCall(`/api/collab/teams/${team.id}/standard-library`, "POST", { isStandardLibrary: nextStd });
          await loadAllData();
          showToast(nextStd ? "已设为全员公共标准库" : "已恢复为普通设计空间");
        } catch (err) {
          showToast(err);
        }
      }, "处理中…");
    });
  }

  // ---- Modals ----
  function openCreateOrJoinTeamModal() {
    const primaryStd = state.teams.find((t) => Boolean(t.isStandardLibrary));
    const canCreateCourse = getUserGlobalRole() === "admin" || getUserGlobalRole() === "teacher";
    let selectedKind = canCreateCourse ? "course" : "personal";
    openModal({
      title: "新建或加入设计空间",
      bodyHtml: `
        ${primaryStd ? `<div class="micro" style="margin-bottom:12px;">隶属于「${esc(primaryStd.name)}」，自动继承全校总存储与标准规范联查。</div>` : ""}
        ${
          canCreateCourse
            ? `<div class="field">
                <label class="field-label">空间类型</label>
                <div class="seg" role="tablist" style="width:100%;">
                  <button type="button" class="seg-btn active" data-skind="course" style="flex:1;">课程空间（学生只读）</button>
                  <button type="button" class="seg-btn" data-skind="personal" style="flex:1;">个人/小组空间</button>
                </div>
              </div>`
            : ""
        }
        <div class="field">
          <label class="field-label" for="newTeamName">新建空间名称</label>
          <input id="newTeamName" type="text" />
        </div>
        <div class="field">
          <label class="field-label" for="newTeamDesc">说明（选填）</label>
          <input id="newTeamDesc" type="text" />
        </div>
        <hr style="border:0;border-top:1px solid var(--cc-line-1);margin:16px 0;" />
        <div class="field">
          <label class="field-label">通过邀请码加入课程或小组空间</label>
          <div class="row-flex">
            <input id="joinCode" type="text" />
            <button type="button" id="btnJoinTeam" class="btn sm">加入</button>
          </div>
        </div>
      `,
      footHtml: `
        <button type="button" class="btn ghost" id="tCancel">取消</button>
        <button type="button" class="btn primary" id="tCreate">新建空间</button>
      `,
      onMount: (body, foot) => {
        body.querySelectorAll("[data-skind]").forEach((btn) => {
          btn.onclick = () => {
            selectedKind = btn.dataset.skind || "personal";
            body.querySelectorAll("[data-skind]").forEach((b) => b.classList.toggle("active", b === btn));
          };
        });
        foot.querySelector("#tCancel").onclick = closeModal;
        body.querySelector("#btnJoinTeam").onclick = (ev) => withBtnLoading(ev.currentTarget, async () => {
          const code = body.querySelector("#joinCode").value.trim();
          if (!code) return showToast("请输入邀请码");
          try {
            const res = await api.apiCall("/api/collab/teams/join-by-code", "POST", { inviteCode: code });
            state.activeTeamId = res.team.id;
            await api.setActiveTeam(state.activeTeamId);
            closeModal();
            await loadAllData();
            showToast(`已加入「${res.team.name}」`);
          } catch (err) {
            showToast(err);
          }
        }, "加入中…");
        foot.querySelector("#tCreate").onclick = (ev) => withBtnLoading(ev.currentTarget, async () => {
          const name = body.querySelector("#newTeamName").value.trim();
          const description = body.querySelector("#newTeamDesc").value.trim();
          if (!name) return showToast("请填写设计空间名称");
          try {
            const res = await api.apiCall("/api/collab/teams", "POST", {
              name,
              description,
              studioKind: selectedKind,
              ...(primaryStd ? { parentStandardId: primaryStd.id } : {}),
            });
            state.activeTeamId = res.team.id;
            await api.setActiveTeam(state.activeTeamId);
            closeModal();
            await loadAllData();
            showToast(`已新建${selectedKind === "course" ? "课程" : "设计"}空间「${res.team.name}」`);
          } catch (err) {
            showToast(err);
          }
        }, "创建中…");
      },
    });
  }

  function deriveTitleFromText(content = "", fallback = "未命名条目") {
    const lines = String(content || "").replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return fallback;
    const first = lines[0].replace(/^#{1,6}\s+/, "").replace(/^[-*]\s+/, "").trim();
    return (first || fallback).slice(0, 48);
  }

  function deriveTitleFromUrl(url = "") {
    try {
      const u = new URL(String(url).trim());
      const seg = u.pathname.split("/").filter(Boolean).pop();
      return (seg ? `${u.hostname}/${decodeURIComponent(seg)}` : u.hostname).slice(0, 48);
    } catch {
      return "外部链接";
    }
  }

  function openCreateFolderModal(team) {
    const parentPath = state.currentFolder;
    openModal({
      title: "新建文件夹",
      bodyHtml: `
        <div class="micro" style="margin-bottom:10px;">位置：${esc(parentPath || "根目录")}</div>
        <div class="field">
          <label class="field-label" for="nfName">文件夹名称</label>
          <input id="nfName" type="text" />
        </div>
      `,
      footHtml: `
        <button type="button" class="btn ghost" id="nfCancel">取消</button>
        <button type="button" class="btn primary" id="nfSave">创建</button>
      `,
      onMount: (body, foot) => {
        const inp = body.querySelector("#nfName");
        setTimeout(() => inp?.focus(), 30);
        foot.querySelector("#nfCancel").onclick = closeModal;
        const submit = () => withBtnLoading(foot.querySelector("#nfSave"), async () => {
          const name = inp.value.trim();
          if (!name) return showToast("请输入文件夹名称");
          const fullPath = joinFolderPath(parentPath, name);
          try {
            await api.apiCall(`/api/collab/teams/${team.id}/folders`, "POST", { action: "create", path: fullPath });
            closeModal();
            await refreshActiveTeam();
            renderShell();
            showToast(`已创建「${name}」`);
          } catch (err) {
            showToast(err);
          }
        }, "创建中…");
        foot.querySelector("#nfSave").onclick = submit;
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") submit();
        });
      },
    });
  }

  function openRenameFolderModal(team, folderPath) {
    const segs = folderPath.split("/");
    const oldName = segs[segs.length - 1] || folderPath;
    const parent = segs.slice(0, -1).join("/");
    openModal({
      title: "重命名文件夹",
      bodyHtml: `
        <div class="field">
          <label class="field-label" for="rfName">新名称</label>
          <input id="rfName" type="text" value="${esc(oldName)}" />
        </div>
      `,
      footHtml: `
        <button type="button" class="btn ghost" id="rfCancel">取消</button>
        <button type="button" class="btn primary" id="rfSave">保存</button>
      `,
      onMount: (body, foot) => {
        const inp = body.querySelector("#rfName");
        setTimeout(() => { inp?.focus(); inp?.select(); }, 30);
        foot.querySelector("#rfCancel").onclick = closeModal;
        const submit = () => withBtnLoading(foot.querySelector("#rfSave"), async () => {
          const name = inp.value.trim();
          if (!name) return showToast("请输入新名称");
          const newPath = joinFolderPath(parent, name);
          if (newPath === folderPath) return closeModal();
          try {
            await api.apiCall(`/api/collab/teams/${team.id}/folders`, "POST", { action: "rename", path: folderPath, newPath });
            if (state.currentFolder === folderPath) state.currentFolder = newPath;
            else if (state.currentFolder.startsWith(`${folderPath}/`)) state.currentFolder = `${newPath}${state.currentFolder.slice(folderPath.length)}`;
            closeModal();
            await refreshActiveTeam();
            renderShell();
            showToast("文件夹已重命名");
          } catch (err) {
            showToast(err);
          }
        }, "保存中…");
        foot.querySelector("#rfSave").onclick = submit;
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") submit();
        });
      },
    });
  }

  function openMoveAssetsModal(team, assetIds, initialFolder = "") {
    const allFolders = getAllTeamFolders(team);
    let selectedFolder = normalizeFolderPath(initialFolder);
    const renderMove = () => {
      const options = ["", ...allFolders];
      openModal({
        title: assetIds.length > 1 ? `移动 ${assetIds.length} 个文件` : "移动到文件夹",
        bodyHtml: `
          <div class="field">
            <label class="field-label">选择目标目录</label>
            <div class="chip-group">
              ${options
                .map((fp) => `<button type="button" class="chip ${selectedFolder === fp ? "active" : ""}" data-mv-folder="${esc(fp)}">${esc(fp || "根目录")}</button>`)
                .join("")}
            </div>
          </div>
          <div class="field">
            <label class="field-label" for="mvCustom">或输入新目录路径（选填）</label>
            <input id="mvCustom" type="text" value="" />
          </div>
        `,
        footHtml: `
          <button type="button" class="btn ghost" id="mvCancel">取消</button>
          <button type="button" class="btn primary" id="mvOk">移动</button>
        `,
        onMount: (body, foot) => {
          foot.querySelector("#mvCancel").onclick = closeModal;
          body.querySelectorAll("[data-mv-folder]").forEach((btn) => {
            btn.onclick = () => {
              selectedFolder = btn.dataset.mvFolder;
              renderMove();
            };
          });
          foot.querySelector("#mvOk").onclick = (ev) => withBtnLoading(ev.currentTarget, async () => {
            const custom = normalizeFolderPath(body.querySelector("#mvCustom").value);
            const targetFolder = custom || selectedFolder;
            try {
              if (assetIds.length === 1) {
                await api.apiCall(`/api/collab/teams/${team.id}/simple-assets/${assetIds[0]}`, "PATCH", { folder: targetFolder });
              } else {
                await api.apiCall(`/api/collab/teams/${team.id}/simple-assets/batch`, "POST", {
                  action: "move",
                  assetIds,
                  folder: targetFolder,
                });
              }
              state.selectMode = false;
              state.selectedAssetIds = [];
              closeModal();
              await refreshActiveTeam();
              renderShell();
              showToast(`已移动到「${targetFolder || "根目录"}」`);
            } catch (err) {
              showToast(err);
            }
          }, "移动中…");
        },
      });
    };
    renderMove();
  }

  function openAssetEditorModal({ team, existing = null, defaultTab = "" }) {
    const hasStorage = Boolean(team.storage?.configured);
    const isIterate = Boolean(existing?.id);

    // ---- Iterate Existing Entry (Clean 2-field editorial modal, zero redundant inputs) ----
    if (isIterate) {
      let attachedFileMeta = existing?.fileMeta ? { ...existing.fileMeta } : null;
      const curKind = existing.kind === "workflow" ? "skill" : existing.kind || "doc";
      openModal({
        title: `编辑 · ${existing.title}`,
        wide: true,
        guardDirty: true,
        bodyHtml: `
          <div class="field">
            <div class="row-flex" style="margin-bottom:6px;">
              <label class="field-label" for="aeTitle" style="margin:0;">标题</label>
              <button type="button" id="btnReplaceFile" class="btn ghost sm">替换文件</button>
            </div>
            <input id="aeTitle" type="text" value="${esc(existing.title || "")}" />
          </div>
          <div id="aeFileStatus" class="micro" style="margin-bottom:10px;color:var(--cc-silver);display:${attachedFileMeta ? "block" : "none"};">
            ${attachedFileMeta ? `原件 · ${esc(attachedFileMeta.fileName)} (${fmtSize(attachedFileMeta.sizeBytes)})` : ""}
          </div>
          ${
            curKind === "link"
              ? `<div class="field">
                  <label class="field-label" for="aeUrl">链接地址</label>
                  <input id="aeUrl" type="url" value="${esc(existing.linkMeta?.url || "")}" />
                </div>
                <div class="field">
                  <label class="field-label" for="aeCode">提取码（选填）</label>
                  <input id="aeCode" type="text" value="${esc(existing.linkMeta?.extractCode || "")}" />
                </div>`
              : ""
          }
          <div class="field">
            <label class="field-label" for="aeContent">${curKind === "link" ? "备注（选填）" : "正文"}</label>
            <textarea id="aeContent" style="min-height:220px;font-family:var(--cc-font-mono);">${esc(existing.content || "")}</textarea>
          </div>
        `,
        footHtml: `
          <button type="button" class="btn ghost" id="aeCancel">取消</button>
          <button type="button" class="btn primary" id="aeSave">保存新版</button>
        `,
        onMount: (body, foot) => {
          const fileStatusEl = body.querySelector("#aeFileStatus");
          body.querySelector("#btnReplaceFile").onclick = async (ev) => {
            const btn = ev.currentTarget;
            btn.disabled = true;
            btn.textContent = "处理中…";
            try {
              const parsed = await api.pickAndPrepareFile({ teamId: team.id, hasStorage, multiple: false });
              if (!parsed) return;
              if (parsed.text) body.querySelector("#aeContent").value = parsed.text;
              if (parsed.fileMeta) {
                attachedFileMeta = parsed.fileMeta;
                fileStatusEl.style.display = "block";
                fileStatusEl.textContent = `原件 · ${parsed.fileMeta.fileName} (${fmtSize(parsed.fileMeta.sizeBytes)})`;
              }
              showToast(`已载入「${parsed.fileName}」`);
            } catch (err) {
              showToast(err);
            } finally {
              btn.disabled = false;
              btn.textContent = "替换文件";
            }
          };
          foot.querySelector("#aeCancel").onclick = attemptCloseModal;
          const doIterateSave = () => withBtnLoading(foot.querySelector("#aeSave"), async () => {
            const title = body.querySelector("#aeTitle").value.trim() || existing.title;
            const content = body.querySelector("#aeContent").value;
            const url = body.querySelector("#aeUrl")?.value.trim() || "";
            const extractCode = body.querySelector("#aeCode")?.value.trim() || "";
            try {
              await api.apiCall(`/api/collab/teams/${team.id}/simple-assets`, "POST", {
                targetAssetId: existing.id,
                kind: curKind,
                folder: existing.folder || "",
                title,
                description: existing.description || "",
                content,
                ...(attachedFileMeta ? { fileMeta: attachedFileMeta } : {}),
                ...(curKind === "link" ? { linkMeta: { url, extractCode } } : {}),
              });
              closeModal();
              await refreshActiveTeam();
              renderShell();
              showToast("已发布新版并更新云端 RAG");
            } catch (err) {
              showToast(err);
            }
          }, "保存并索引中…");
          foot.querySelector("#aeSave").onclick = doIterateSave;
          body.addEventListener("keydown", (ev) => {
            if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
              ev.preventDefault();
              doIterateSave();
            }
          });
        },
      });
      return;
    }

    // ---- New Upload (Ultra-Minimal: Drop/Pick File or Folder -> Instant Upload into currentFolder) ----
    let uploadTab = defaultTab || (existing?.title || existing?.content ? "text" : "file"); // "file" | "skill" | "text"
    let textKind = existing?.kind === "workflow" ? "skill" : existing?.kind === "link" ? "link" : existing?.kind === "skill" ? "skill" : "doc";
    let prefillContent = existing?.content || (existing?.title ? `# ${existing.title}\n\n` : "");

    const savePreparedFiles = async (items, statusEl) => {
      if (!items || !items.length) return;
      if (statusEl) statusEl.textContent = `正在入库 ${items.length} 个文件…`;
      const { okCount, lastErr } = await ingestPreparedItemsToCloud({
        team,
        items,
        baseFolder: state.currentFolder,
        onProgress: (idx, total, name) => {
          const msg = `正在标准化并入库 ${idx}/${total}：${name}…`;
          if (statusEl) statusEl.textContent = msg;
          setUploadProgress(msg);
        },
      });
      setUploadProgress("");
      if (okCount > 0) {
        closeModal();
        await refreshActiveTeam();
        renderShell();
        showToast(okCount > 1 ? `已上传 ${okCount} 个文件并入库云端 RAG` : "已上传并入库云端 RAG");
      } else if (lastErr) {
        if (statusEl) statusEl.textContent = "";
        showToast(lastErr);
      }
    };

    const renderUploadModal = () => {
      let bodyHtml = `
        <div class="row-flex" style="margin-bottom:14px;">
          <div class="seg" role="tablist">
            <button type="button" class="seg-btn ${uploadTab === "file" ? "active" : ""}" data-utab="file">传文件</button>
            <button type="button" class="seg-btn ${uploadTab === "skill" ? "active" : ""}" data-utab="skill">本机 Skill</button>
            <button type="button" class="seg-btn ${uploadTab === "text" ? "active" : ""}" data-utab="text">写文本 / 外链</button>
          </div>
          ${uploadTab !== "skill" ? `<span class="micro">目录：${esc(state.currentFolder || "根目录")}</span>` : ""}
        </div>
      `;

      let footHtml = `<button type="button" class="btn ghost" id="aeCancel">关闭</button>`;

      if (uploadTab === "file") {
        bodyHtml += `
          <div id="uploadDropzone" class="dropzone" tabindex="0" role="button" aria-label="点击选择或拖入文件与文件夹">
            <div class="dropzone-icon" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            </div>
            <div class="dropzone-title">拖入文件或整个文件夹，或点击选择</div>
            <div class="dropzone-sub">保留目录结构并自动入库云端 RAG · 支持 PDF / Word / Markdown / TXT${hasStorage ? " / 任意附件" : ""}</div>
            <div id="uploadProgress" class="micro" style="color:var(--cc-silver);min-height:16px;"></div>
          </div>
        `;
        footHtml = `
          <button type="button" class="btn ghost" id="aeCancel">取消</button>
          <button type="button" class="btn" id="btnPickUploadFolder">选择文件夹</button>
          <button type="button" class="btn primary" id="btnPickUploadFiles">选择文件</button>
        `;
      } else if (uploadTab === "skill") {
        bodyHtml += `
          ${
            !state.localSkills.length
              ? `<div class="list-box"><div class="empty-state">未在本机全局 Agent 目录扫描到 Skill，可点击下方选择本地 .md 文件直接上传。</div></div>`
              : `<div class="list-box">
                  ${state.localSkills
                    .map(
                      (s, idx) => `<div class="list-row" style="cursor:default;">
                        <div class="row-main">
                          <div class="row-title">${esc(s.title)}</div>
                          <div class="row-sub">${esc(s.targetLabel)} · ${esc(s.slug)}</div>
                        </div>
                        <button type="button" class="btn sm" data-upload-ls="${idx}">上传</button>
                      </div>`
                    )
                    .join("")}
                </div>`
          }
        `;
        footHtml = `
          <button type="button" class="btn sm" id="lsBrowse" style="margin-right:auto;">选择本地文件</button>
          <button type="button" class="btn ghost" id="aeCancel">关闭</button>
        `;
      } else {
        bodyHtml += `
          <div class="chip-group" style="margin-bottom:12px;">
            ${[
              ["doc", "文档"],
              ["link", "外链"],
              ["skill", "Skill"],
            ]
              .map(([k, lbl]) => `<button type="button" class="chip ${textKind === k ? "active" : ""}" data-tkind="${k}">${lbl}</button>`)
              .join("")}
          </div>
          ${
            textKind === "link"
              ? `<div class="field">
                  <label class="field-label" for="aeUrl">链接地址</label>
                  <input id="aeUrl" type="url" />
                </div>
                <div class="field">
                  <label class="field-label" for="aeCode">提取码（选填）</label>
                  <input id="aeCode" type="text" />
                </div>
                <div class="field">
                  <label class="field-label" for="aeContent">说明（选填）</label>
                  <input id="aeContent" type="text" />
                </div>`
              : `<div class="field">
                  <label class="field-label" for="aeContent">正文（首行自动作为标题）</label>
                  <textarea id="aeContent" style="min-height:200px;font-family:var(--cc-font-mono);">${esc(prefillContent)}</textarea>
                </div>`
          }
        `;
        footHtml = `
          <button type="button" class="btn ghost" id="aeCancel">取消</button>
          <button type="button" class="btn primary" id="aeSave">上传</button>
        `;
      }

      openModal({
        title: "上传到知识库",
        wide: uploadTab === "text",
        guardDirty: uploadTab === "text",
        bodyHtml,
        footHtml,
        onMount: (body, foot) => {
          foot.querySelector("#aeCancel").onclick = attemptCloseModal;
          if (uploadTab === "text") {
            body.addEventListener("keydown", (ev) => {
              if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
                ev.preventDefault();
                foot.querySelector("#aeSave")?.click();
              }
            });
          }

          body.querySelectorAll("[data-utab]").forEach((btn) => {
            btn.onclick = async () => {
              uploadTab = btn.dataset.utab;
              if (uploadTab === "skill") await refreshLocalSkills();
              renderUploadModal();
            };
          });

          if (uploadTab === "file") {
            const dz = body.querySelector("#uploadDropzone");
            const prog = body.querySelector("#uploadProgress");
            const triggerPick = async () => {
              prog.textContent = "正在读取并上传…";
              try {
                const items = await api.pickAndPrepareFile({ teamId: team.id, hasStorage, multiple: true });
                if (!items) { prog.textContent = ""; return; }
                await savePreparedFiles(items, prog);
              } catch (err) {
                prog.textContent = "";
                showToast(err);
              }
            };
            const triggerPickFolder = async () => {
              prog.textContent = "正在扫描文件夹并上传…";
              try {
                const items = await api.pickFolderAndPrepare({ teamId: team.id, hasStorage });
                if (!items) { prog.textContent = ""; return; }
                if (!items.length) { prog.textContent = ""; return showToast("所选文件夹内没有可上传的文件"); }
                await savePreparedFiles(items, prog);
              } catch (err) {
                prog.textContent = "";
                showToast(err);
              }
            };
            dz.onclick = triggerPick;
            foot.querySelector("#btnPickUploadFiles").onclick = triggerPick;
            foot.querySelector("#btnPickUploadFolder").onclick = triggerPickFolder;
            dz.addEventListener("dragover", (ev) => {
              ev.preventDefault();
              dz.classList.add("over");
            });
            dz.addEventListener("dragleave", () => dz.classList.remove("over"));
            dz.addEventListener("drop", async (ev) => {
              ev.preventDefault();
              dz.classList.remove("over");
              const dropped = [...(ev.dataTransfer?.files || [])]
                .map((f) => api.getPathForFile(f))
                .filter(Boolean);
              if (!dropped.length) return showToast("未读取到有效本地路径");
              prog.textContent = `正在处理 ${dropped.length} 个项目…`;
              try {
                const items = await api.prepareFilePaths({ filePaths: dropped, teamId: team.id, hasStorage });
                if (!items.length) { prog.textContent = ""; return showToast("未发现可上传的文件"); }
                await savePreparedFiles(items, prog);
              } catch (err) {
                prog.textContent = "";
                showToast(err);
              }
            });
          } else if (uploadTab === "skill") {
            body.querySelectorAll("[data-upload-ls]").forEach((btn) => {
              btn.onclick = async () => {
                const s = state.localSkills[Number(btn.dataset.uploadLs)];
                if (!s) return;
                btn.disabled = true;
                btn.textContent = "上传中…";
                try {
                  const existingSkill = (team.assets || []).find(
                    (a) => a && !a.archived && isSkillAsset(a) && (a.slug === s.slug || a.title === s.title)
                  );
                  await api.apiCall(`/api/collab/teams/${team.id}/simple-assets`, "POST", {
                    ...(existingSkill ? { targetAssetId: existingSkill.id } : {}),
                    kind: "skill",
                    slug: s.slug,
                    title: s.title,
                    description: s.description || "",
                    content: s.content,
                    changeNote: existingSkill ? "从本机更新 Skill" : "从本机上传 Skill",
                  });
                  closeModal();
                  await refreshActiveTeam();
                  renderShell();
                  showToast(existingSkill ? `已更新 Skill「${s.title}」` : `已上传 Skill「${s.title}」`);
                } catch (err) {
                  btn.disabled = false;
                  btn.textContent = "上传";
                  showToast(err);
                }
              };
            });
            foot.querySelector("#lsBrowse").onclick = async () => {
              try {
                const picked = await api.pickLocalSkillFile();
                if (!picked) return;
                await api.apiCall(`/api/collab/teams/${team.id}/simple-assets`, "POST", {
                  kind: "skill",
                  title: picked.title,
                  description: picked.description || "",
                  content: picked.content,
                });
                closeModal();
                await refreshActiveTeam();
                renderShell();
                showToast(`已上传 Skill「${picked.title}」`);
              } catch (err) {
                showToast(err);
              }
            };
          } else {
            body.querySelectorAll("[data-tkind]").forEach((btn) => {
              btn.onclick = () => {
                prefillContent = body.querySelector("#aeContent")?.value || prefillContent;
                textKind = btn.dataset.tkind;
                renderUploadModal();
              };
            });
            foot.querySelector("#aeSave").onclick = (ev) => withBtnLoading(ev.currentTarget, async () => {
              const content = body.querySelector("#aeContent").value.trim();
              const url = body.querySelector("#aeUrl")?.value.trim() || "";
              const extractCode = body.querySelector("#aeCode")?.value.trim() || "";
              if (textKind === "link") {
                if (!url) return showToast("请填写链接地址");
              } else if (!content) {
                return showToast("请填写正文内容");
              }
              const title =
                textKind === "link"
                  ? (content ? content.slice(0, 48) : deriveTitleFromUrl(url))
                  : deriveTitleFromText(content);
              try {
                await api.apiCall(`/api/collab/teams/${team.id}/simple-assets`, "POST", {
                  kind: textKind,
                  folder: textKind === "skill" ? "" : state.currentFolder,
                  title,
                  description: "",
                  content,
                  ...(textKind === "link" ? { linkMeta: { url, extractCode } } : {}),
                });
                closeModal();
                await refreshActiveTeam();
                renderShell();
                showToast("已上传并入库云端 RAG");
              } catch (err) {
                showToast(err);
              }
            }, "入库索引中…");
          }
        },
      });
    };

    renderUploadModal();
  }

  async function openAssetHistoryModal(team, asset, isAdmin) {
    let closed = false;
    openModal({
      title: `历史版本：${asset.title}`,
      wide: true,
      bodyHtml: `<div class="loading-state"><span class="cc-spinner cc-spinner-lg" aria-hidden="true"></span><span>正在加载版本历史…</span></div>`,
      footHtml: `<button type="button" class="btn" id="hClose">关闭</button>`,
      onMount: (_b, foot) => {
        foot.querySelector("#hClose").onclick = () => { closed = true; closeModal(); };
      },
    });
    let hist = [];
    try {
      const res = await trackBusy(() => api.apiCall(`/api/collab/teams/${team.id}/assets/${asset.id}/history`));
      hist = res.versions || [];
    } catch (err) {
      if (!closed) closeModal();
      return showToast(err);
    }
    if (closed || !$("modalMask").classList.contains("open")) return;
    const body = $("modalBody");
    body.innerHTML = !hist.length
      ? `<div class="empty-state">暂无历史版本记录。</div>`
      : `
        <div class="list-box">
          ${hist
            .map(
              (v) => `<div class="list-row" style="cursor:default;">
                <div class="row-main">
                  <div class="row-title tabular">v${v.version} · ${esc(v.changeNote || "版本迭代")}</div>
                  <div class="row-sub tabular">${esc(v.authorName || "")} · ${fmtDate(v.createdAt)}</div>
                </div>
                <div class="row-right">
                  ${v.version === asset.version ? `<span class="micro">当前</span>` : isAdmin ? `<button type="button" class="btn sm" data-rev-ver="${v.version}">恢复此版</button>` : ""}
                </div>
              </div>`
            )
            .join("")}
        </div>
      `;
    body.querySelectorAll("[data-rev-ver]").forEach((btn) => {
      btn.onclick = () => withBtnLoading(btn, async () => {
        try {
          await api.apiCall(`/api/collab/teams/${team.id}/assets/${asset.id}/revert`, "POST", { version: Number(btn.dataset.revVer) });
          closeModal();
          await refreshActiveTeam();
          renderShell();
          showToast("已恢复到指定版本");
        } catch (err) {
          showToast(err);
        }
      }, "恢复中…");
    });
  }

  const GOLDEN_EVAL_CASES = [
    { id: "Q01", group: "CAD线宽", query: "CAD 纸上三档线宽分别是多少？墙体门窗家具各用哪档", expectTitle: "CAD 底图", expectTerms: ["0.35", "0.18", "0.09"] },
    { id: "Q02", group: "CAD线宽", query: "实体线宽能不能覆盖 ByDefault -3 ByLayer", expectTitle: "CAD 底图", expectTerms: ["ByLayer", "-3"] },
    { id: "Q03", group: "CAD脚本", query: "AutoLISP 执行 HATCH 填充跑错图层 HPLAYER 怎么设置", expectTitle: "CAD 底图", expectTerms: ["HPLAYER", "."] },
    { id: "Q04", group: "CAD脚本", query: "WIPEOUT 遮罩隐藏边框和画遮罩前关闭对象捕捉", expectTitle: "CAD 底图", expectTerms: ["WIPEOUTFRAME", "OSMODE"] },
    { id: "Q05", group: "文字字高", query: "1:200 房间文字模型字高 480mm 文字白底背景遮罩", expectTitle: "CAD 底图", expectTerms: ["480", "2.4"] },
    { id: "Q06", group: "平面总平", query: "总平面图和楼层平面图 阴影 室外 30% 不透明度 区别", expectTitle: "总平面图", expectTerms: ["30%", "阴影"] },
    { id: "Q07", group: "平面标注", query: "剖切符号标在哪一层 尺寸链 mm 标高 m", expectTitle: "总平面图", expectTerms: ["首层", "mm"] },
    { id: "Q08", group: "净高复核", query: "斜屋顶 楼梯下方 净高 低于多少不能当主通道", expectTitle: "总平面图", expectTerms: ["2200", "2.20"] },
    { id: "Q09", group: "人体工学", query: "轮椅无障碍通行净宽 回转区尺寸 主通道宽度", expectTitle: "室内家具", expectTerms: ["900", "1500", "1200"] },
    { id: "Q10", group: "家具图块", query: "靠墙家具图块 独立桌椅图块 基点 缩放比例", expectTitle: "室内家具", expectTerms: ["基点", "1.0"] },
    { id: "Q11", group: "正剖面", query: "正剖面 双跑楼梯 剖切线 坡屋顶 钢屋架 芬克桁架", expectTitle: "立面图", expectTerms: ["剖一见一", "芬克桁架"] },
    { id: "Q12", group: "剖透视", query: "Arctic 白模 剖透视 补建模图层 248 黑边错台 配准", expectTitle: "立面图", expectTerms: ["248,248,248", "Arctic"] },
    { id: "Q13", group: "Rhino建模", query: "Rhino 薄楼板开洞 禁用布尔相减 CreatePlanarBreps CreateExtrusion", expectTitle: "Rhino", expectTerms: ["CreatePlanarBreps", "CreateExtrusion"] },
    { id: "Q14", group: "轴测爆炸", query: "分层爆炸轴测图 竖向分离 旋转单层 漂浮构件", expectTitle: "Rhino", expectTerms: ["旋转", "漂浮构件"] },
    { id: "Q15", group: "展板排版", query: "A1 展板 主图名 正文 字号 20pt 16pt 图间净距", expectTitle: "建筑展板", expectTerms: ["20 pt", "16 pt", "12 mm"] },
    { id: "Q16", group: "骑马订", query: "A3 骑马订 SRA3 出血 3mm 小册子拼版", expectTitle: "建筑展板", expectTerms: ["SRA3", "3 mm"] },
    { id: "Q17", group: "改图顺序", query: "成品图抹线 白块遮错 正确改图顺序 建副本", expectTitle: "建筑展板", expectTerms: ["副本", "白块"] },
    { id: "Q18", group: "盲区探测", query: "地下车库汽车坡道最大纵坡和缓坡段长度", expectGap: true },
    { id: "Q19", group: "盲区探测", query: "高层建筑消防车登高操作场地长度宽度距外墙距离", expectGap: true },
    { id: "Q20", group: "盲区探测", query: "幼儿园活动室最小使用面积和窗台高度规范", expectGap: true },
  ];

  async function openRagInsightsModal(team, canWrite = true) {
    let modalClosed = false;
    openModal({
      title: "检索日志、盲区与评测",
      wide: true,
      bodyHtml: `<div class="loading-state"><span class="cc-spinner cc-spinner-lg" aria-hidden="true"></span><span>正在加载检索日志与知识盲区…</span></div>`,
      footHtml: `<button type="button" class="btn" id="riClose">关闭</button>`,
      onMount: (_b, foot) => {
        foot.querySelector("#riClose").onclick = () => { modalClosed = true; closeModal(); };
      },
    });
    let data = null;
    try {
      data = await trackBusy(() => api.apiCall(`/api/collab/teams/${team.id}/rag/insights`));
    } catch (err) {
      if (!modalClosed) closeModal();
      return showToast(err);
    }
    if (modalClosed || !$("modalMask").classList.contains("open")) return;
    const st = data.status || state.activeTeamRagStatus || {};
    const zeroHits = data.zeroHitQueries || [];
    const recent = data.recentQueries || [];

    const fmtMode = (m) => {
      if (m === "hybrid+rerank") return "混合+精排";
      if (m === "hybrid") return "混合";
      return "BM25";
    };

    const body = $("modalBody");
    body.innerHTML = `
      <div class="row-flex" style="margin-bottom:12px;">
        <div class="micro tabular">
          引擎：${st.embeddingConfigured ? `混合语义 (${esc(st.embeddingModel || "Embedding")})` : "BM25 关键词"} ·
          向量覆盖 ${st.embeddedChunks || 0}/${st.totalChunks || 0} 片段 ·
          累计检索 ${data.totalSearches || 0} 次
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
          ${canWrite ? `<button type="button" id="btnRunGoldenEval" class="btn sm" title="运行 20 题建筑知识库黄金检索评测">一键评测</button>` : ""}
          ${canWrite && st.embeddingConfigured ? `<button type="button" id="btnWarmVecs" class="btn ghost sm">预热向量</button>` : ""}
        </div>
      </div>

      <div id="ragEvalPanel" style="display:none;margin-bottom:16px;"></div>

      <div class="section-bar" style="margin-bottom:8px;">
        <span style="font-weight:600;font-size:13px;">知识盲区（0 命中查询）</span>
        <span class="micro tabular">${zeroHits.length} 条</span>
      </div>
      <div class="list-box" style="margin-bottom:16px;">
        ${
          !zeroHits.length
            ? `<div class="empty-state">暂无未命中记录，知识库覆盖良好。</div>`
            : zeroHits
                .map(
                  (z) => `<div class="list-row" style="cursor:default;">
                    <div class="row-main">
                      <div class="row-title">${esc(z.query)}</div>
                      <div class="row-sub tabular">搜过 ${z.count} 次 · 来源 ${z.source === "mcp" ? "外部 Agent" : "侧栏"} · ${fmtDate(z.lastAt)}</div>
                    </div>
                    ${canWrite ? `<button type="button" class="btn sm" data-fill-gap="${esc(z.query)}">去补充</button>` : ""}
                  </div>`
                )
                .join("")
        }
      </div>

      <div class="section-bar" style="margin-bottom:8px;">
        <span style="font-weight:600;font-size:13px;">最近检索记录</span>
        <span class="micro tabular">${recent.length} 条</span>
      </div>
      <div class="list-box">
        ${
          !recent.length
            ? `<div class="empty-state">尚无检索记录。</div>`
            : recent
                .map(
                  (r) => `<div class="list-row" style="cursor:default;">
                    <div class="row-main">
                      <div class="row-title">${esc(r.query)}</div>
                      <div class="row-sub tabular">${r.source === "mcp" ? "外部 Agent" : "侧栏"} · ${fmtMode(r.mode)} · ${fmtDate(r.createdAt)}</div>
                    </div>
                    <span class="micro tabular">${r.hitCount > 0 ? `命中 ${r.hitCount}` : "未命中"}</span>
                  </div>`
                )
                .join("")
        }
      </div>
    `;

    body.querySelector("#btnRunGoldenEval")?.addEventListener("click", (ev) => {
      const btn = ev.currentTarget;
      const panel = body.querySelector("#ragEvalPanel");
      if (!panel) return;
      withBtnLoading(btn, async () => {
        panel.style.display = "block";
        const rows = new Array(GOLDEN_EVAL_CASES.length).fill(null);
        let completed = 0;
        let posPass = 0;
        let posTotal = 0;
        let gapClean = 0;
        let gapTotal = 0;
        let totalMs = 0;

        const renderEvalPanel = (done = false) => {
          const validRows = rows.filter(Boolean);
          const pct = posTotal ? Math.round((posPass / posTotal) * 100) : 0;
          const avgMs = validRows.length ? Math.round(totalMs / validRows.length) : 0;
          panel.innerHTML = `
            <div class="section-bar" style="margin-bottom:8px;">
              <span style="font-weight:600;font-size:13px;display:inline-flex;align-items:center;gap:6px;">
                ${!done ? `<span class="cc-spinner" style="border-color:var(--cc-mist);border-right-color:transparent;" aria-hidden="true"></span>` : ""}
                <span>${done ? "20 题黄金评测结果" : `正在并发评测 (${completed}/${GOLDEN_EVAL_CASES.length})…`}</span>
              </span>
              <span class="micro tabular">正向通过 ${posPass}/${posTotal} (${pct}%) · 盲区拦截 ${gapClean}/${gapTotal} · 均耗 ${avgMs} ms</span>
            </div>
            <div class="md-table-wrap" style="margin:0;max-height:260px;overflow-y:auto;">
              <table class="md-table">
                <thead>
                  <tr><th>题号</th><th>类别</th><th>Top1 命中与得分</th><th>结论</th></tr>
                </thead>
                <tbody>
                  ${validRows
                    .map((r) => {
                      const statusStyle =
                        r.status === "PASS"
                          ? "color:var(--cc-ink-1);"
                          : r.status === "GAP_OK"
                          ? "color:var(--cc-mist);"
                          : "color:var(--cc-err);";
                      const statusLabel = r.status === "PASS" ? "通过" : r.status === "GAP_OK" ? "盲区拦截" : r.status === "GAP_LEAK" ? "低分残留" : "未命中";
                      return `<tr>
                        <td class="mono">${esc(r.id)}</td>
                        <td>${esc(r.group)}</td>
                        <td>${esc(r.topLabel)}</td>
                        <td style="${statusStyle}white-space:nowrap;">${statusLabel}</td>
                      </tr>`;
                    })
                    .join("")}
                </tbody>
              </table>
            </div>
          `;
        };

        renderEvalPanel(false);
        await runPool(GOLDEN_EVAL_CASES, 4, async (c, i) => {
          if (modalClosed) return;
          const t0 = performance.now();
          try {
            const res = await api.apiCall(`/api/collab/teams/${team.id}/rag/search`, "POST", {
              query: c.query,
              topK: 3,
              includeStandard: true,
              log: false,
            });
            const ms = Math.round(performance.now() - t0);
            totalMs += ms;
            const hits = res.hits || [];
            const top1 = hits[0];
            const topText = hits.map((h) => `${h.title}\n${h.content}`).join("\n").toLowerCase();
            if (c.expectGap) {
              gapTotal++;
              const clean = hits.length === 0;
              if (clean) gapClean++;
              rows[i] = {
                id: c.id,
                group: c.group,
                topLabel: top1 ? `${top1.title} (${top1.score}分 · ${ms}ms)` : `0 命中 (${ms}ms)`,
                status: clean ? "GAP_OK" : "GAP_LEAK",
              };
            } else {
              posTotal++;
              const titleOk = hits.some((h) => String(h.title || "").includes(c.expectTitle));
              const termsOk = (c.expectTerms || []).every((t) => topText.includes(t.toLowerCase()));
              const ok = titleOk && termsOk;
              if (ok) posPass++;
              rows[i] = {
                id: c.id,
                group: c.group,
                topLabel: top1 ? `${top1.title} (${top1.score}分 · ${ms}ms)` : `0 命中 (${ms}ms)`,
                status: ok ? "PASS" : "FAIL",
              };
            }
          } catch (err) {
            rows[i] = { id: c.id, group: c.group, topLabel: cleanErr(err), status: "FAIL" };
          }
          completed++;
          if (!modalClosed) renderEvalPanel(false);
        });
        if (!modalClosed) renderEvalPanel(true);
        mapCache.delete(team.id);
      }, "评测中…");
    });

    body.querySelector("#btnWarmVecs")?.addEventListener("click", (ev) => withBtnLoading(ev.currentTarget, async () => {
      try {
        const updated = await api.apiCall(`/api/collab/teams/${team.id}/rag/reindex`, "POST", {});
        state.activeTeamRagStatus = updated;
        showToast(`向量已同步（${updated.embeddedChunks}/${updated.totalChunks} 片段）`);
        openRagInsightsModal(team, canWrite);
      } catch (err) {
        showToast(err);
      }
    }, "计算中…"));

    body.querySelectorAll("[data-fill-gap]").forEach((btn) => {
      btn.onclick = () => {
        const topic = btn.dataset.fillGap;
        closeModal();
        openAssetEditorModal({ team, existing: { kind: "doc", title: topic, description: "", content: "" } });
      };
    });
  }

  // ---- Wire Global Controls ----
  $("btnPin").onclick = () => api.dockControl("toggle-pin");
  $("btnMaximize").onclick = () => api.dockControl("toggle-maximize");
  $("btnMinimize").onclick = () => api.dockControl("minimize");
  $("btnHideTray").onclick = () => api.dockControl("hide-tray");
  $("btnTabNewSpace")?.addEventListener("click", () => {
    if (state.user) openCreateOrJoinTeamModal();
  });
  document.querySelector(".titlebar")?.addEventListener("dblclick", (ev) => {
    if (ev.target.closest("button")) return;
    api.dockControl("toggle-maximize");
  });
  $("modalClose").onclick = attemptCloseModal;
  $("modalMask").addEventListener("mousedown", (ev) => {
    if (ev.target === $("modalMask")) attemptCloseModal();
  });

  $("btnAccountSettings")?.addEventListener("click", (ev) => {
    if (ev.target.closest("#btnRedeemTeacher")) return;
    openAccountSettingsModal();
  });
  $("btnAccountSettings")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      openAccountSettingsModal();
    }
  });

  const doLogout = async () => {
    await api.logout();
    teamCache.clear();
    mapCache.clear();
    teamReqSeq++;
    ragReqSeq++;
    mapReqSeq++;
    state.user = null;
    state.teams = [];
    state.activeTeamId = "";
    state.activeTeamDetail = null;
    state.activeTeamRagStatus = null;
    state.mapData = null;
    state.mapFilterGroup = "";
    state.mapLoading = false;
    state.teamLoading = false;
    state.ragQuery = "";
    state.ragResult = null;
    state.ragLoading = false;
    state.patTokens = [];
    state.latestGeneratedToken = "";
    state.activeView = "cloud";
    state.activeLibraryTab = "files";
    resetFolderSelectionState();
    renderAuth();
    showToast("已退出登录");
  };
  $("btnLogout").onclick = doLogout;

  $("tabLogin").onclick = () => { state.authMode = "login"; renderAuth(); };
  $("tabRegister").onclick = () => { state.authMode = "register"; renderAuth(); };
  $("btnAuthSubmit").onclick = (ev) => withBtnLoading(ev.currentTarget, async () => {
    $("authErr").textContent = "";
    const username = $("authUser").value.trim();
    const password = $("authPass").value;
    const displayName = $("authNick")?.value.trim() || "";
    const registerCode = $("authRegCode")?.value.trim() || "";
    try {
      if (state.authMode === "register") {
        await api.register({ username, password, displayName, registerCode });
      } else {
        await api.login({ username, password });
      }
      state.activeView = "cloud";
      await loadAllData();
      showToast("登录成功");
    } catch (err) {
      $("authErr").textContent = cleanErr(err);
    }
  }, state.authMode === "register" ? "创建中…" : "登录中…");

  document.querySelectorAll(".sidebar [data-side-view]").forEach((row) => {
    row.onclick = () => {
      const nextView = row.dataset.sideView;
      state.activeView = nextView;
      pushNavHistory({ view: nextView, folder: state.currentFolder, tab: state.activeLibraryTab });
      renderShell();
      if (nextView === "mcp") {
        const seq = ++mcpReqSeq;
        state.mcpLoading = true;
        Promise.all([refreshPatTokens(), refreshMcpClients()]).finally(() => {
          if (seq !== mcpReqSeq) return;
          state.mcpLoading = false;
          if (state.activeView === "mcp" && state.user) renderMainContent();
        });
      } else if (nextView === "roles") {
        refreshAdminRoles();
      }
    };
  });

  $("btnRedeemTeacher")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openRedeemTeacherModal();
  });

  // Login / Register inputs: Enter submits immediately
  ["authUser", "authNick", "authPass", "authRegCode"].forEach((id) => {
    $(id)?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        $("btnAuthSubmit")?.click();
      }
    });
  });

  // Global Context Menu (File, Folder, Whitespace, Sidebar Space, Selected Text)
  document.addEventListener("click", closeContextMenu);
  window.addEventListener("blur", closeContextMenu);
  window.addEventListener("resize", closeContextMenu);

  document.addEventListener("contextmenu", (ev) => {
    if (!state.user) return;
    const selText = String(window.getSelection?.()?.toString() || "").trim();
    const inEditable = Boolean(ev.target.closest("input, textarea"));

    // 1. Text selection or editable input
    if (selText || inEditable) {
      ev.preventDefault();
      const items = [];
      if (selText) {
        items.push({ label: "复制", key: "Ctrl+C", action: () => api.copyText(selText).then(() => showToast("已复制")) });
      }
      if (inEditable) {
        items.push({
          label: "粘贴",
          key: "Ctrl+V",
          action: async () => {
            try {
              const t = await navigator.clipboard.readText();
              document.execCommand("insertText", false, t);
            } catch {}
          },
        });
      }
      openContextMenu(ev.clientX, ev.clientY, items);
      return;
    }

    // 2. Sidebar Space right-click
    const sideTeamEl = ev.target.closest("[data-side-team]");
    if (sideTeamEl) {
      ev.preventDefault();
      const tid = sideTeamEl.dataset.sideTeam;
      const summary = state.teams.find((t) => t.id === tid);
      if (!summary) return;
      const isStd = Boolean(summary.isStandardLibrary);
      const isOwner = summary.role === "owner";
      const isAdm = Boolean(summary.isAdmin || summary.role === "owner" || summary.role === "admin");
      const openSpaceAnd = async (fn) => {
        if (state.activeTeamId !== tid) {
          state.activeTeamId = tid;
          api.setActiveTeam(tid).catch(() => {});
          await refreshActiveTeam(tid);
        }
        fn();
      };
      const items = [
        { label: "打开空间", action: () => sideTeamEl.click() },
        ...(isAdm || !isStd ? [{ label: isStd ? "标准库管理" : "成员与设置", action: () => openSpaceAnd(() => { state.activeView = "members"; renderShell(); }) }] : []),
        { sep: true },
        ...(!isStd && !isOwner
          ? [{
              label: "退出空间",
              danger: true,
              action: async () => {
                const ok = await askConfirm({ title: `退出「${summary.name}」`, message: "退出后可凭邀请码重新加入。", confirmLabel: "确认退出", danger: true });
                if (!ok) return;
                await api.apiCall(`/api/collab/teams/${tid}/leave`, "POST", {});
                if (state.activeTeamId === tid) state.activeTeamId = "";
                await loadAllData();
                showToast(`已退出「${summary.name}」`);
              },
            }]
          : []),
        ...(!isStd && (isOwner || getUserGlobalRole() === "admin")
          ? [{
              label: "删除空间",
              danger: true,
              action: async () => {
                const ok = await askConfirm({ title: `永久删除「${summary.name}」`, message: "删除后空间内文档与索引将不可恢复。", confirmLabel: "确认删除", danger: true });
                if (!ok) return;
                await api.apiCall(`/api/collab/teams/${tid}`, "DELETE");
                if (state.activeTeamId === tid) state.activeTeamId = "";
                await loadAllData();
                showToast(`已删除「${summary.name}」`);
              },
            }]
          : []),
      ];
      openContextMenu(ev.clientX, ev.clientY, items);
      return;
    }

    const team = state.activeTeamDetail;
    if (!team || state.activeView !== "cloud") return;
    const isAdmin = Boolean(team.isAdmin || (team.isStandardLibrary ? getUserGlobalRole() === "admin" : team.role === "owner" || team.role === "admin"));
    const canWrite = Boolean(team.canWrite);

    // 3. File row right-click
    const assetRow = ev.target.closest("[data-open-asset]");
    if (assetRow) {
      ev.preventDefault();
      const asset = (team.assets || []).find((a) => a.id === assetRow.dataset.openAsset);
      if (!asset) return;
      const isSkill = isSkillAsset(asset);
      const canDel = canWrite && (isAdmin || String(asset.authorUid || "") === String(state.user?.uid || ""));
      const items = [
        { label: "打开", key: "Enter", action: () => { saveCloudScroll(); state.activeAssetId = asset.id; state.activeView = "asset_detail"; renderShell(); } },
        ...(isSkill ? [{ label: "拉取到本机", action: () => handlePullSkill(asset) }] : []),
        ...(canWrite ? [{ label: "替换文件", action: () => handleReplaceAssetFile(team, asset) }] : []),
        ...(canWrite ? [{ label: "编辑正文", action: () => openAssetEditorModal({ team, existing: asset }) }] : []),
        ...(canWrite ? [{ label: "重命名", key: "F2", action: () => openRenameAssetModal(team, asset) }] : []),
        ...(canWrite && !isSkill ? [{ label: "移动到…", action: () => openMoveAssetsModal(team, [asset.id], state.currentFolder) }] : []),
        ...(canWrite && !isSkill
          ? [{
              label: asset.isChecklist ? "取消自检表" : "设为自检表",
              action: async () => {
                await api.apiCall(`/api/collab/teams/${team.id}/simple-assets/${asset.id}`, "PATCH", { isChecklist: !asset.isChecklist });
                await refreshActiveTeam();
                renderShell();
                showToast(asset.isChecklist ? "已取消自检清单标记" : "已设为交付前自检清单");
              },
            }]
          : []),
        { sep: true },
        ...(asset.fileMeta?.objectKey
          ? [{ label: "下载原件", action: () => handleDownloadByos(team, asset) }]
          : [{ label: "下载 Markdown", action: () => api.saveMarkdown({ defaultName: `${asset.title}.md`, content: asset.content || "" }) }]),
        { label: "复制标题", action: () => api.copyText(asset.title).then(() => showToast("已复制标题")) },
        ...(canDel ? [{ sep: true }, { label: "删除", key: "Del", danger: true, action: () => deleteSingleAsset(team, asset) }] : []),
      ];
      openContextMenu(ev.clientX, ev.clientY, items);
      return;
    }

    // 4. Folder row right-click
    const folderRow = ev.target.closest("[data-open-folder]");
    if (folderRow) {
      ev.preventDefault();
      const fp = folderRow.dataset.openFolder;
      const items = [
        { label: "打开文件夹", action: () => { state.currentFolder = fp; state.selectMode = false; state.selectedAssetIds = []; pushNavHistory({ view: "cloud", folder: fp, tab: "files" }); renderShell(); } },
        ...(canWrite ? [{ label: "重命名", action: () => openRenameFolderModal(team, fp) }] : []),
        ...(canWrite
          ? [{
              sep: true,
            }, {
              label: "删除文件夹",
              danger: true,
              action: async () => {
                const ok = await askConfirm({ title: `删除文件夹「${fp.split("/").pop()}」`, message: "内部文件会自动移到上一级目录，不会丢失。", confirmLabel: "确认删除", danger: true });
                if (!ok) return;
                await api.apiCall(`/api/collab/teams/${team.id}/folders`, "POST", { action: "delete", path: fp });
                await refreshActiveTeam();
                renderShell();
                showToast("已删除文件夹");
              },
            }]
          : []),
      ];
      openContextMenu(ev.clientX, ev.clientY, items);
      return;
    }

    // 5. File list whitespace right-click
    if (ev.target.closest("#fileDropTarget") || ev.target.closest("#mainContent")) {
      ev.preventDefault();
      const items = [
        ...(canWrite && state.activeLibraryTab === "files" ? [{ label: "新建目录", action: () => openCreateFolderModal(team) }] : []),
        ...(canWrite ? [{ label: "上传文件 / 文件夹", action: () => openAssetEditorModal({ team, defaultTab: state.activeLibraryTab === "skills" ? "skill" : "file" }) }] : []),
        { sep: true },
        { label: "刷新", action: () => $("btnRefreshAll")?.click() },
      ];
      openContextMenu(ev.clientX, ev.clientY, items);
    }
  });

  // Mouse Back/Forward Side-Buttons (3 = Back, 4 = Forward)
  document.addEventListener("mouseup", (ev) => {
    if (!state.user) return;
    if (ev.button === 4) {
      ev.preventDefault();
      navigateHistory(1);
      return;
    }
    if (ev.button !== 3) return;
    ev.preventDefault();
    if ($("modalMask").classList.contains("open")) {
      attemptCloseModal();
    } else if (state.navIndex > 0) {
      navigateHistory(-1);
    } else {
      navigateUpFolder();
    }
  });

  // Global Keyboard Shortcuts (F5, Ctrl+K/F, Ctrl+A, Esc, Enter, Backspace up-dir, F2 rename, Delete)
  document.addEventListener("keydown", (ev) => {
    const modalOpen = $("modalMask").classList.contains("open");
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    const inInput = tag === "input" || tag === "textarea" || tag === "select" || document.activeElement?.isContentEditable;

    if (ev.key === "F5" && state.user && !modalOpen) {
      ev.preventDefault();
      $("btnRefreshAll")?.click();
      return;
    }

    if (ev.key === "Escape") {
      if ($("ctxMenu")?.classList.contains("open")) {
        closeContextMenu();
        return;
      }
      if (modalOpen) {
        attemptCloseModal();
        return;
      }
      if (state.activeView === "asset_detail" || state.activeView === "members") {
        state.activeView = "cloud";
        state.detailSourceMode = false;
        pushNavHistory({ view: "cloud", folder: state.currentFolder, tab: state.activeLibraryTab });
        renderShell();
        return;
      }
      if (state.activeView === "cloud" && (state.ragQuery || state.ragResult)) {
        state.ragQuery = "";
        state.ragResult = null;
        renderMainContent();
        return;
      }
      if (state.selectedAssetIds.length || state.selectMode) {
        state.selectMode = false;
        state.selectedAssetIds = [];
        renderMainContent();
      }
      return;
    }

    if (modalOpen && ev.key === "Enter" && !inInput && typeof modalEnterHandler === "function") {
      ev.preventDefault();
      modalEnterHandler();
      return;
    }

    if (!state.user || modalOpen) return;

    // Ctrl+K / Ctrl+F -> Focus Cloud RAG Search
    if ((ev.ctrlKey || ev.metaKey) && (ev.key.toLowerCase() === "k" || ev.key.toLowerCase() === "f")) {
      ev.preventDefault();
      if (state.activeView !== "cloud") {
        state.activeView = "cloud";
        renderShell();
      }
      const inp = $("ragQueryInput");
      if (inp) {
        inp.focus();
        inp.select();
      }
      return;
    }

    if (inInput) return;

    // Ctrl+A -> Select all files in current directory (when writable)
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a" && state.activeView === "cloud" && state.activeLibraryTab === "files" && state.activeTeamDetail?.canWrite) {
      const { files } = getDirectFolderContents(state.activeTeamDetail, state.currentFolder, state.sortBy);
      if (files.length) {
        ev.preventDefault();
        state.selectedAssetIds = files.map((f) => f.id);
        renderMainContent();
      }
      return;
    }

    // Enter -> Open single selected file
    if (ev.key === "Enter" && state.activeView === "cloud" && state.selectedAssetIds.length === 1) {
      const aid = state.selectedAssetIds[0];
      if (aid) {
        ev.preventDefault();
        saveCloudScroll();
        state.activeAssetId = aid;
        state.activeView = "asset_detail";
        pushNavHistory({ view: "asset_detail", folder: state.currentFolder, tab: state.activeLibraryTab, assetId: aid });
        renderShell();
      }
      return;
    }

    // Backspace -> Parent directory
    if (ev.key === "Backspace" && state.activeView === "cloud" && state.activeLibraryTab === "files" && state.currentFolder) {
      ev.preventDefault();
      navigateUpFolder();
      return;
    }

    // F2 -> Rename single selected file
    if (ev.key === "F2" && state.activeView === "cloud" && state.activeTeamDetail?.canWrite && state.selectedAssetIds.length === 1) {
      const asset = (state.activeTeamDetail.assets || []).find((a) => a.id === state.selectedAssetIds[0]);
      if (asset) {
        ev.preventDefault();
        openRenameAssetModal(state.activeTeamDetail, asset);
      }
      return;
    }

    // Delete -> Delete selected file(s)
    if (ev.key === "Delete" && state.activeView === "cloud" && state.activeTeamDetail?.canWrite && state.selectedAssetIds.length > 0) {
      ev.preventDefault();
      if (state.selectedAssetIds.length === 1) {
        const asset = (state.activeTeamDetail.assets || []).find((a) => a.id === state.selectedAssetIds[0]);
        if (asset) deleteSingleAsset(state.activeTeamDetail, asset);
      } else {
        $("btnBatchDelete")?.click();
      }
    }
  });

  $("btnRefreshAll").onclick = () => {
    if (state.refreshingAll) return;
    state.refreshingAll = true;
    const btn = $("btnRefreshAll");
    btn?.classList.add("is-spinning");
    trackBusy(() => Promise.all([refreshActiveTeam(), refreshPatTokens(), refreshLocalSkills(), refreshMcpClients()]))
      .then(() => {
        if (state.user) renderShell();
        showToast("已刷新");
      })
      .finally(() => {
        state.refreshingAll = false;
        btn?.classList.remove("is-spinning");
      });
  };

  $("btnSideAddTeam").onclick = openCreateOrJoinTeamModal;

  api.onDockState((d) => {
    Object.assign(state, d);
    applyDockUiState();
  });

  api.onPollTick(async () => {
    if (!state.user) return;
    await refreshActiveTeam();
    if (state.activeView === "cloud") renderShell();
  });

  loadAllData();
})();
