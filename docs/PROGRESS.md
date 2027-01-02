# QUT-ARAG · 项目进度与线上状态（Progress & Ops）

> 最后更新：2027-01-02

## 一、线上生产环境状态

- **独立线上 API / MCP 地址**：`https://cocollab.top/arag`（已与旧 Harness / `new-api` 彻底切割）
  - 健康检查：`GET https://cocollab.top/arag/api/health` → `{"ok":true,"data":{"status":"ok","service":"qut-arag","version":"1.0.2"}}`
  - MCP 端点：`https://cocollab.top/arag/api/mcp`（Streamable HTTP，Bearer `qar_pat_*`）
- **独立 VPS 容器与数据路径**（`/opt/qut-arag/`，容器名 `qut-arag-server`，Node 22 Alpine，`mem_limit: 128m`，端口 `127.0.0.1:8795`）：
  - 代码与配置：`/opt/qut-arag/server/`、`Dockerfile`、`docker-compose.yml`、`.env`
  - 持久化数据：`/opt/qut-arag/data/`（`auth-users.json`、`spaces-store.json`、`storage.key`、`rag-index.sqlite`、`mcp-pats.json`、`history/`）
  - 向量与精排模型：SiliconFlow `BAAI/bge-m3`（1024 维）+ `BAAI/bge-reranker-v2-m3`（精排，`minScore=0.15`，异常自动回退 RRF）
- **线上公共标准库状态**：
  - 全校 **`公共标准库`**（`isStandardLibrary: true`，12 份建筑通用规范与 4 项 Skills，70 个 1024D 向量切片），已绑定 **缤纷云 S4（bitiful）** 作为全校总存储。
  - 管理员账号：`admin`（UID `2`，受 `STANDARD_LIBRARY_ADMIN_UIDS` 保护）。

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
- [x] **与旧 Harness 彻底切割（独立开源栈）**：移除 4,550 行旧 `collab-service.mjs`，建成纯 Node 22 独立服务端（`index.mjs` + `auth-service.mjs` + `space-service.mjs` + `s3-signer.mjs` + `Dockerfile` + `docker-compose.yml`）；VPS 起独立容器 `qut-arag-server` 并无损迁移公共标准库与向量库；桌面端与 MCP 全面去 `cocollab` 化（`qut-arag`、`qar_pat_`、自动清理旧条目）。
- [x] **桌面端原生交互补齐（P0 + P1 + P2）**：全域上下文右键菜单（文件/目录/空白/侧栏空间/选中文本，含右键一键「替换文件」）、拖入同名文件自动识别升级版本、完整快捷键与鼠标侧键、软件内文件拖拽入目录与 `Ctrl/Shift` 多选、自助修改姓名与密码、退出/删除空间与成员管理、滚动记忆、未保存防误关、上传进度条与代码块一键复制。
- [x] **受控 AI 迭代护栏与目录结构锁**：MCP 权限与用户实时一致；新增 `patch_team_asset` 局部补丁与 `presign_asset_upload` 样板替换；`save_team_asset` 强制锁定已有条目目录、禁止 AI 发明未定义新目录、启用 50% 防截断护栏，且 MCP 零删除/移动/删目录工具。
- [x] **高精度冲突检测降噪与公共标准库校准**：`findAssetConflicts` 改为同量纲 + 局部子句上下文匹配（支持 `1.2 m == 1200 mm` 单位归一、斜杠列表展开、CAD 键值变量 `PLOTTRANSPARENCYOVERRIDE` / `90=0` 精确比对、跳过 YAML 元数据头并将 `skill` 纳入检测）；线上 4 份资产升级至 `v2` 对齐全部 5 处实质冲突（全库 12 份资产现为 0 冲突）。
- [x] **Windows 11 浅色文件资源管理器 × 设置重构**：桌面端全面升级为原生感 Windows 11 浅色界面（Mica 标签栏、前进/后退/上级面包屑地址栏、行内 RAG 搜索框、命令栏、可折叠子目录树、详细信息表/大图标视图切换、右侧详细信息预览窗格、底部状态栏与统一设置卡片），15 视口 UI 视觉审计全部通过。
- [x] **零云端门槛本地工作流与确认门禁（ADR-006）**：全 6 类 AI 客户端全局规则与服务端 `MCP_BASE_INSTRUCTIONS` 统一升级为「末尾一句确认门禁 + 本地极简双文档（`AGENTS.md` + `设计决策备忘.md`）+ 按需 4 目录 + 实证验收」，学生仅凭只读公共标准库即可完整跑通。
- [x] **全量安全加固与交互缺陷清零**：收紧 `/storage` 仅系统管理员可配并补齐 DNS 防 SSRF 与 WebDAV 服务端代传（杜绝主密码下发）；破坏性/目录修改 HTTP 接口禁用 PAT 防绕过；移除 URL Query 令牌并联动校验账号停用态；按 IP + 账号双维度登录限流并收窄 CORS；Electron 开启 `sandbox: true` + 严格 CSP + 防意外导航；修复历史版本恢复字段、存储表单预测试、外链直开与提取码复制、前进/后退与标签标题同步、`F5`/`Ctrl+A`/`Enter` 快捷键、同名 Skill 升级及评测日志隔离（`log: false`）。

---

## 三、质量门禁清单

- 独立服务端端到端（认证 + 三角色 RBAC + 课程空间 + 成员与空间生命周期 + 三层 MCP）与 RAG 单测：`server/server.test.mjs` + `server/rag-engine.test.mjs`（20/20 通过）
- 客户端契约与 MCP 安装器单测：`desktop/tests/desktop.test.cjs`（3/3 通过，含旧 `cocollab` 自动清理验证）
- Electron UI 自动化审计与截图回归：`desktop/tests/ui-audit.cjs`（15 视口全部通过，含右键菜单与账号安全弹窗，主 CTA ≤ 1、零水平溢出）
- Windows 完整性级别修复：`scripts/build-win.ps1` 打包后自动执行 `icacls .\release\win-unpacked /setintegritylevel "(OI)(CI)M" /T /Q`，避免继承 `f:\api` 的 `Low Mandatory Level` 导致 SmartScreen 拦截或 Chromium 沙箱报错。

---

## 四、下一步待办（Backlog）

1. **完善青岛理工大学公共标准库内容**：将建筑制图规范、人体工学尺度、Rhino/CAD 联动 Skills 及常用布柱/布墙/图层参考整理上传至线上「公共标准库」。
2. **小范围真机验证**：在建筑学院同学电脑上实测「登录 → 一键同步标准 Skills → 一键导入 MCP 重启 → 新建设计空间画图」全流程，根据「检索盲区」看板持续补充高频缺失规范。
3. **品牌视觉升级（可选）**：如需为 `QUT-ARAG` 更换专属学院图标与启动页，替换 `desktop/assets/icon.png` 与 `icon.ico` 后重跑 `scripts/build-win.ps1` 即可。
