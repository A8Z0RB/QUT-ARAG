# QUT-ARAG

> **青岛理工大学建筑知识库 · 跨 AI 客户端的云端混合 RAG 规范底座与 Skills 协同工作台**

QUT-ARAG 是一个面向高校建筑设计教学与方案协作的轻量化桌面工作台，通过 **Streamable HTTP MCP** 与 **一键全局配置注入**，将学院统一制图规范、常用构造/结构参考、任务书红线与共享 Skills 无感接入学生常用的任意 AI 客户端（Codex、Antigravity、WorkBuddy、Claude Code、Cursor、Windsurf）。

## 核心特性

- **三角色权限治理与三层空间**：管理员 / 教师 / 学生三角色体系；全校统一 **公共标准库**（管理员维护、师生只读、持有全校总存储）→ **课程空间**（教师创建、学生只读）→ **个人/小组设计空间**（自由新建、自动继承总存储与三层联查、支持结课归档）。
- **零外部依赖一键自托管**：服务端采用纯 Node 22 + `node:sqlite`（无须外置数据库或中转站），内置独立账号认证、三角色权限、S3/WebDAV 存算分离签名、Hybrid RAG 与 Streamable HTTP MCP，`docker compose up -d` 即可独立部署在高校校内服务器或个人 VPS。
- **存算分离与目录感知混合 RAG**：原件（PDF / DWG / 图片等）直传对象存储（缤纷云 S4 / 阿里云 OSS / 腾讯云 COS / R2 / 坚果云 WebDAV）；纯文本与向量检索运行在零外置数据库依赖的 Node 22 `node:sqlite` 引擎上（BM25 + `BAAI/bge-m3` 语义向量 RRF 融合，内置纯 JS PDF/Word 正文提取）。
- **默认基线 + 创意优先 + 防上下文压缩漂移**：知识库全量作为默认基线，尊重学生明确的差异化设计创意；通过设计空间单一 `设计决策备忘.md` 与 MCP 确定性置顶 `activeOverrides`，防止长对话压缩或新开会话导致 AI 退回平庸默认做法。
- **一键接入与批量同步**：一键签发令牌、写入 6 大主流 AI 客户端 MCP 配置与全局触发规则并自动重启；Skills 页支持版本比对与一键批量同步到本机全局 Agent 目录。

## 快速开发、测试与自托管部署

```powershell
# 1. 启动独立服务端（纯 Node 22，零外置数据库依赖）
cp .env.example .env
pnpm server

# 或使用 Docker 一键部署
docker compose up -d --build

# 2. 启动桌面客户端开发模式
pnpm install
pnpm dev

# 3. 运行服务端与客户端全量单元测试
powershell -ExecutionPolicy Bypass -File .\scripts\test-all.ps1

# 4. 运行 Electron 13 视口 UI 自动化审计（Windows 需带 --no-sandbox）
.\node_modules\.bin\electron.cmd --no-sandbox desktop/tests/ui-audit.cjs

# 5. 打包 Windows 绿色免安装版（输出 release/win-unpacked/QUT-ARAG.exe）
powershell -ExecutionPolicy Bypass -File .\scripts\build-win.ps1
```

## 项目文档

- [AGENTS.md](./AGENTS.md) — AI Agent 开发规范与记忆索引
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — 系统架构、数据流与目录定位
- [docs/DECISIONS.md](./docs/DECISIONS.md) — 架构决策记录（ADRs）与已否决方案账本
- [docs/PROGRESS.md](./docs/PROGRESS.md) — 上线状态与运维清单
- [docs/FRONTEND_DESIGN.md](./docs/FRONTEND_DESIGN.md) — Alpine Silver 暗色视觉规范

## License

[MIT](./LICENSE)
