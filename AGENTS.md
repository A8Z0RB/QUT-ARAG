# QUT-ARAG · AI Agent 工作指南与记忆索引

> **项目定位**：**QUT-ARAG（青岛理工大学建筑知识库）** — 面向建筑学院师生的**双层云端混合 RAG 知识库、Skills 同步与跨 AI 客户端 MCP 规范底座**。
> 旨在解决学生使用 Codex / Antigravity / WorkBuddy / Claude Code 等外部 AI 出图时“不遵循统一图层、布柱、布墙与制图规范”的痛点，同时保护学生的差异化设计创意不被死板规范抹杀。

---

## 一、开始任何任务前：按需查阅记忆库（Index-Based Memory）

严禁凭记忆猜项目结构或重提已否决的旧方案。按任务类型查阅对应文档：

| 文档 | 定位 | 何时必须先读 |
| :--- | :--- | :--- |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | **活体架构与模块定位**（数据流、目录职责、双层空间、MCP、存算分离） | 修改前后端逻辑、新增接口或排查问题前 |
| [docs/DECISIONS.md](./docs/DECISIONS.md) | **ADR 决策与已否决方案账本**（为什么这么做、明确不做哪些功能） | 提出新方案、重构或考虑引入新机制前 |
| [docs/PROGRESS.md](./docs/PROGRESS.md) | **当前上线状态、运维与里程碑**（线上服务、测试门禁、下一步待办） | 接手新对话、准备部署或收尾交接时 |
| [docs/FRONTEND_DESIGN.md](./docs/FRONTEND_DESIGN.md) | **Windows 11 浅色文件资源管理器 × 设置视觉规范**（Mica / Fluent 浅色、字号、圆角、主按钮预算） | 修改 `desktop/renderer/*` 任何界面前 |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | **GitHub 提交与协作规范**（Conventional Commits、分支与提交流程） | 执行 `git commit`、提交 PR 或配置 CI 前 |

> **收尾纪律**：完成重大功能、架构变更或线上部署后，同步更新 `docs/PROGRESS.md`（若涉及结构/决策变更，同步更新 `docs/ARCHITECTURE.md` / `docs/DECISIONS.md`）。

---

## 二、不可违背的硬边界（Hard Constraints）

1. **零干扰旧产品**：绝不修改 `f:\api\desktop-client` 中的旧版 Cocollab Full Harness 代码；本仓库 `f:\api\qut-arag` 为完全自包含独立项目（独立服务端、账号与数据）。
2. **锁定生产服务端地址**：客户端默认强制连接 `https://cocollab.top/arag`（仅在自动化测试 `TEAMSYNC_HEADLESS_TEST=1` 时允许覆盖）。
3. **坚持极简无分支工作流**：不做 Git 分支、待审队列、三方合并、本地工作区自动同步、`fs.watch` 或 `.zip` 导出（详见 `docs/DECISIONS.md` ADR-002）。
4. **默认基线 + 创意优先 + 本地决策优先**：知识库全部作为默认基线；学生无需创建云端个人空间，仅靠只读公共标准库 + 本地 `<项目>/设计决策备忘.md` 即可完整运行；非建筑项目完全静默跳过不建任何建筑文件（详见 ADR-005 / ADR-006）。
5. **UI 克制与视觉门禁**：遵循 `docs/FRONTEND_DESIGN.md`（Windows 11 浅色文件资源管理器 + 设置风格），每屏 `<= 1` 个 `.btn.primary`、每行 `<= 1` 个彩色 `.badge`、无嵌套边框卡片、零学科偏见占位符。任何 UI 改动必须通过 15 视口截图测试并用 `read_file` 肉眼复核。
6. **密钥安全**：严禁在代码、文档、日志或 Git 提交中输出 API Key、PAT、对象存储密钥或服务器密码。
7. **版本纪律**：未经用户明确批准，不擅自升级正式发布版本号（当前基准 `1.0.2`）。

---

## 三、常用命令（Commands）

```powershell
# 1. 运行服务端 + 客户端全部单元测试
powershell -ExecutionPolicy Bypass -File .\scripts\test-all.ps1

# 2. 运行 Electron 11 视口 UI 自动化审计与截图（Windows 必须带 --no-sandbox）
.\node_modules\.bin\electron.cmd --no-sandbox desktop/tests/ui-audit.cjs

# 3. 打包 Windows 绿色免安装版（输出 release/win-unpacked/QUT-ARAG.exe）
powershell -ExecutionPolicy Bypass -File .\scripts\build-win.ps1

# 4. 本地开发启动桌面端
pnpm run dev
```
