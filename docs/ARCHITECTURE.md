# QUT-ARAG · 系统架构与模块定位（Living Architecture）

## 一、系统总体定位

**QUT-ARAG（青岛理工大学建筑知识库）** 是一个 **跨 AI 客户端（Codex / Antigravity / WorkBuddy / Claude Code / Cursor / Windsurf）的云端规范底座与轻量化桌面伴侣**。

它不取代学生偏好的 AI 编程/绘图客户端，而是通过 **Streamable HTTP MCP + 全球目录手动 Skill 同步 + 存算分离云盘**，让所有外部 AI 都能无感接入学院统一标准库与个人/小组设计空间。

```mermaid
flowchart LR
  subgraph Client["QUT-ARAG 桌面端 (Electron)"]
    UI["Renderer UI\n(知识文件 / Skills / MCP 接入 / 总存储)"]
    MAIN["Main Process IPC\n(整目录上传 / Skill 批量同步 / MCP 一键注入重启)"]
  end

  subgraph Agents["外部 AI 客户端"]
    AG["Codex / Antigravity / WorkBuddy\nClaude Code / Cursor / Windsurf"]
  end

  subgraph VPS["云端计算层 (api.cocollab.top · gateway-client-bff)"]
    COLLAB["collab-service.mjs\n双层空间 / 权限隔离 / 总存储继承"]
    MCP["mcp-extension.mjs (teamsync-ext)\nStreamable HTTP MCP / activeOverrides / 自检清单"]
    RAG["rag-engine.mjs\nSQLite BM25 + BAAI/bge-m3 混合向量检索"]
  end

  subgraph BYOS["对象存储层 (全校总存储 · 缤纷云 S4)"]
    S3["PDF / DWG / 图片 / 压缩包原件\n按空间 ID 隔离路径"]
  end

  UI --> MAIN
  MAIN -- "直传/直下原件 (Presigned URL)" --> S3
  MAIN -- "元数据 / 正文提取 / RAG 检索" --> VPS
  MAIN -- "一键写入 MCP 配置 + 全局触发规则" --> AG
  AG -- "静默调用 search_knowledge_base /\nget_compliance_checklist / save_team_asset" --> MCP
  MCP --> RAG
  MCP --> COLLAB
```

---

## 二、核心机制与数据模型

### 1. 双层树形空间模型（School Root → Design Spaces）
- **顶层：公共标准库（`isStandardLibrary: true`）**
  - 全校所有登录师生**自动挂载可见**，无需邀请码。
  - **严格权限隔离**：普通师生只读（前端隐藏写入口，后端 API 与 MCP `save_team_asset` 同步拦截 403）；仅平台管理员/标准库管理员可上传、迭代、改名与配置总存储。
  - **持有全校总存储**：在公共标准库配置一次 S3/WebDAV 存储（当前为缤纷云 S4），所有隶属设计空间自动继承。
- **子级：设计空间（`isStandardLibrary: false`, `parentStandardId`）**
  - 师生按课程课题、竞赛小组或个人方案自由新建（`+ 新建`）或通过邀请码加入小组空间。
  - 支持结课一键归档只读（`POST /archive`）。
  - 自动继承公共标准库的总存储（对象键 `cocollab/teams/{spaceId}/{sha256}/{fileName}` 天然隔离）与双层 RAG 联查。

### 2. 存算分离（Storage-Compute Split）
- **原件存储层**：原始二进制文件（PDF、DWG、图片、Office 文档等）由客户端通过预签名直传/直下，**不占用 VPS 磁盘与带宽**。
- **计算与检索层**：VPS（Node 22 Alpine，`mem_limit: 128m`）仅保存结构化元数据（`collab-store.json`）与零外部依赖的 `node:sqlite` 混合检索库（`rag-index.sqlite`，WAL 模式）。
- **纯 JS 文档解析**：内置纯 JS 的 `.docx` XML 解析器与 `.pdf` 解析器（`FlateDecode` + `ToUnicode` CMap + UTF-16BE），无须系统安装 `pdftotext`。

### 3. 目录感知混合 RAG 引擎（`server/rag-engine.mjs`）
- **结构化切块**：按 Markdown 标题层级切块（`560–860` 字，`100` 字重叠），记录 `sectionPath` 与 `folder` 目录路径。
- **双路融合**：
  - 词法路：中文二元切片（CJK Bigram）+ 英文标识符 + 条款编号（如 `5.5.12`）BM25 打分（含标题与目录名加权）。
  - 语义路：SiliconFlow `BAAI/bge-m3`（1024 维）余弦相似度 + SQLite 内容哈希向量缓存（`rag_vec_cache`）+ 查询 LRU 缓存 + 上游异常自动降级 BM25。
  - 融合：RRF（Reciprocal Rank Fusion）。
- **检索日志与知识盲区**：记录所有侧栏与外部 Agent 的检索（`rag_search_logs`），汇总 0 命中高频查询供管理员一键补充标准库。

### 4. MCP 协议与防上下文漂移（`server/mcp-extension.mjs`）
- 端点：`https://api.cocollab.top/client-api/collab/mcp`（Bearer `th_pat_*` 个人访问令牌鉴权）。
- 暴露工具：`search_knowledge_base`、`get_compliance_checklist`、`list_teams`、`list_team_assets`、`get_team_asset`、`search_team_assets`、`save_team_asset`。
- **受保护覆盖区（`activeOverrides`）**：每次调用 `search_knowledge_base` 或 `get_compliance_checklist` 时，服务端确定性地将当前设计空间中的 `设计决策备忘.md`（截断上限 1500 字，按 `teamId` 严格隔离）置顶附带返回，彻底防止上下文压缩或新对话导致 AI 退回默认做法。

---

## 三、仓库目录与文件定位

```text
f:\api\qut-arag\
├── AGENTS.md                       # AI 总控索引、硬边界与命令
├── package.json                    # 独立项目依赖与脚本（Electron 44 + electron-builder）
├── electron-builder.yml            # Windows/macOS 打包配置（产物：QUT-ARAG.exe）
├── docs/
│   ├── ARCHITECTURE.md             # 本文档：架构与模块地图
│   ├── DECISIONS.md                # ADR 决策与已否决方案账本
│   ├── PROGRESS.md                 # 线上状态、里程碑与运维清单
│   └── FRONTEND_DESIGN.md          # Alpine Silver 视觉与组件规范
├── desktop/
│   ├── assets/                     # 应用图标（icon.png / icon.ico）
│   ├── main/
│   │   ├── main.cjs                # Electron 主进程、IPC、整目录递归扫描、Skill 版本同步
│   │   ├── preload.cjs             # contextBridge 安全暴露 window.teamDock
│   │   ├── collab-api.cjs          # 统一 HTTP API 客户端与 MCP 端点解析
│   │   └── mcp-installer.cjs       # 6 大 AI 客户端非破坏式 MCP + 护栏规则一键注入与重启
│   ├── renderer/
│   │   ├── dock.html               # 标准桌面工作台壳层（常驻左侧树形导航 + 右侧画布）
│   │   ├── dock.css                # Alpine Silver × 纯石墨暗色样式系统
│   │   └── dock.js                 # 文件夹云盘、Skills 批量同步、双层空间与 MCP 视图
│   └── tests/
│       ├── desktop.test.cjs        # 主进程契约与 mcp-installer 单元测试
│       └── ui-audit.cjs            # Electron 11 视口自动化审计与截图回归
├── server/                         # 云端服务核心源码（与线上 /opt/ai-gateway/client-bff 同步）
│   ├── rag-engine.mjs              # SQLite 混合 RAG 引擎与纯 JS PDF 解析
│   ├── mcp-extension.mjs           # 线上部署为 teamsync-ext.mjs（MCP + RAG + Simple CRUD）
│   ├── collab-service.mjs          # 双层空间、只读权限隔离、总存储继承、目录 CRUD
│   └── rag-engine.test.mjs         # 11 项服务端 RAG / 目录 / 双层联查 / activeOverrides 单测
└── scripts/
    ├── test-all.ps1                # 一键跑全量服务端 + 客户端单测
    └── build-win.ps1               # 自动关闭旧进程、清理旧包并打包 QUT-ARAG.exe
```
