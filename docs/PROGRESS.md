# QUT-ARAG · 项目进度与线上状态（Progress & Ops）

> 最后更新：2027-01-01

## 一、线上生产环境状态

- **线上 API / MCP 域名**：`https://api.cocollab.top`
  - 健康检查：`GET https://api.cocollab.top/client-api/health` → `{"ok":true,"data":{"status":"ok"}}`
  - MCP 端点：`https://api.cocollab.top/client-api/collab/mcp`（Streamable HTTP，Bearer `th_pat_*`）
- **VPS 容器与数据路径**（`gateway-client-bff`，Node 22 Alpine，`mem_limit: 128m`）：
  - 代码挂载：`/opt/ai-gateway/client-bff/`（`collab-service.mjs`、`rag-engine.mjs`、`teamsync-ext.mjs`）
  - 持久化数据：`/opt/ai-gateway/client-bff-data/`（`collab-store.json`、`rag-index.sqlite`、`teamsync-pats.json`）
  - 向量与精排模型：SiliconFlow `BAAI/bge-m3`（1024 维）+ `BAAI/bge-reranker-v2-m3`（精排，超时/异常自动回退 RRF，密钥配置在服务端 `.env`，绝不入库）
- **线上公共标准库状态**：
  - 原 `513` 空间已升格为全校 **`公共标准库`**（`isStandardLibrary: true`），当前含 **10 条**活跃资料，已绑定 **缤纷云 S4（bitiful）** 作为全校总存储。
  - 平台管理员 UID：`1, 2`（可通过环境变量 `STANDARD_LIBRARY_ADMIN_UIDS` 扩展）。

---

## 二、已完成里程碑

- [x] **云端混合 RAG 引擎**：Markdown 结构切块 + CJK/条款号 BM25 + `BAAI/bge-m3` 语义向量 RRF 融合 + 向量缓存 + 自动降级 + 纯 JS PDF/Word 正文提取。
- [x] **文件夹云盘与 Skills 分离**：面包屑导航、目录 CRUD、批量移动/删除、整文件夹拖入递归上传、文件扩展名后缀展示、Skills 独立页与一键批量同步/版本比对。
- [x] **一键 MCP 接入与无感触发**：支持 Codex / Antigravity / WorkBuddy / Claude Code / Cursor / Windsurf 六大客户端，自动签发 PAT、写入配置、注入围栏式全局触发规则并自动重启客户端。
- [x] **双层树形空间与总存储继承**：学校公共标准库（全员自动挂载 + 学生只读 + 持有全校总存储）→ 隶属设计空间（`+ 新建`、自动继承总存储与双层 RAG 联查、结课归档）。
- [x] **默认基线 + 创意优先 + 防压缩漂移**：取消人工硬/软分类，新增 `get_compliance_checklist` 自检工具与确定性 `activeOverrides`（`设计决策备忘.md`）置顶机制，防止上下文压缩丢失同学差异化设计。
- [x] **2D 切片语义向量地图（知识星图）**：服务端零依赖 1024D → 2D Power-Iteration PCA 投影（BM25 离线自动回退词频 MDS）+ 0 命中检索盲区同基投影；桌面端新增「语义地图」切页，每个切片为一个交互圆点，支持按组筛选、同文档关联高亮、悬停摘要与点击直达详情。
- [x] **桌面端异步加载与 SWR 缓存**：秒开主壳 + 极地霜银骨架屏 + 空间切换 SWR 0ms 瞬切与请求竞态防护。
- [x] **Phase A 检索精度与冲突仲裁升级**：Markdown 表格整块保留/超大表重复表头分页、建筑规范条款号章节路径标注、SiliconFlow `BAAI/bge-reranker-v2-m3` 精排与缓存回退、以及基于 `citation` + `conflictArbitrationRule` 的多资料冲突仲裁机制。
- [x] **Phase B 图纸多模态、冲突体检、样板拉取与入库自动标准化**：上传图片自动调用 VLM（`Qwen/Qwen2.5-VL-7B-Instruct`）生成统一格式 Markdown 图注进入 Hybrid RAG；上传普通文档自动经轻量 LLM（`Qwen/Qwen2.5-7B-Instruct`）清洗为「顶部 YAML 适用场景/检索别名 + 扁平 Markdown 表格」统一格式（超长文仅补头防截断，异常降级不阻塞）；桌面端详情页统一可视化表格阅读器；详情页一键「冲突检测」；MCP `get_asset_download_url` 直连拉取二进制样板。
- [x] **三角色权限组与课程只读空间（RBAC）**：落地管理员 / 教师 / 学生三种全局角色与 `standard / course / personal` 三类空间；新增教师认证码（`TCH-XXXXXXXX`）自助升级与管理员「角色权限」面板；课程空间对学生纯只读，MCP 检索自动三层联合并按「个人空间 > 课程空间 > 公共标准库」裁决。

---

## 三、质量门禁清单

- 服务端 RAG / 目录 / 双层联查 / `activeOverrides` / 表格切分 / Rerank / 冲突仲裁 / VLM 图注 / 冲突体检 / 样板拉取 / 入库自动标准化 / 2D 语义地图单测：`server/rag-engine.test.mjs`（18/18 通过）
- 服务端协作与三角色 RBAC 权限矩阵单测：`compose/client-bff/collab.test.mjs` + `rbac.test.mjs`（17/17 通过）
- 客户端契约与 MCP 安装器单测：`desktop/tests/desktop.test.cjs`（3/3 通过）
- Electron UI 自动化审计与截图回归：`desktop/tests/ui-audit.cjs`（13 视口全部通过，含统一可视化表格、2D 语义地图与管理员「角色权限」页，主 CTA ≤ 1、零水平溢出）
- Windows 完整性级别修复：`scripts/build-win.ps1` 打包后自动执行 `icacls .\release\win-unpacked /setintegritylevel "(OI)(CI)M" /T /Q`，避免继承 `f:\api` 的 `Low Mandatory Level` 导致 SmartScreen 拦截或 Chromium 沙箱报错。

---

## 四、下一步待办（Backlog）

1. **完善青岛理工大学公共标准库内容**：将建筑制图规范、人体工学尺度、Rhino/CAD 联动 Skills 及常用布柱/布墙/图层参考整理上传至线上「公共标准库」。
2. **小范围真机验证**：在建筑学院同学电脑上实测「登录 → 一键同步标准 Skills → 一键导入 MCP 重启 → 新建设计空间画图」全流程，根据「检索盲区」看板持续补充高频缺失规范。
3. **品牌视觉升级（可选）**：如需为 `QUT-ARAG` 更换专属学院图标与启动页，替换 `desktop/assets/icon.png` 与 `icon.ico` 后重跑 `scripts/build-win.ps1` 即可。
