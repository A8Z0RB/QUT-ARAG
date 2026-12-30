# 贡献与 GitHub 提交规范（Contributing & Commit Rules）

欢迎为 **QUT-ARAG（青岛理工大学建筑知识库）** 贡献代码、规范文档与 Skills。为保持提交历史清晰、支持自动化 CI 校验与版本演进，所有人工及 AI 辅助提交均须遵守本规范。

---

## 一、提交信息规范（Conventional Commits 1.0）

每条 Commit 必须遵循以下格式：

```text
<type>(<scope>): <subject>

[可选 body：说明改动动机与关键取舍]

[可选 footer：如 Closes #12 或 BREAKING CHANGE: ...]
```

### 1. 允许的 `type`（必填）

| Type | 含义 | 适用场景 |
| :--- | :--- | :--- |
| `feat` | 新功能 | 新增客户端功能、MCP 工具、RAG 能力等 |
| `fix` | 缺陷修复 | 修复 Bug、边界异常、渲染错位 |
| `docs` | 仅文档变更 | 更新 `README.md`、`AGENTS.md`、`docs/` 等 |
| `refactor` | 重构 | 不改变外部行为的代码结构整理与精简 |
| `perf` | 性能优化 | 检索耗时、向量缓存、启动速度优化 |
| `test` | 测试补充 | 新增或修正单元测试与 UI 截图回归测试 |
| `build` | 构建打包 | `package.json`、`electron-builder.yml`、打包脚本 |
| `ci` | 持续集成 | `.github/workflows/`、钩子脚本 |
| `chore` | 杂项维护 | `.gitignore`、依赖锁文件更新等 |

### 2. 推荐的 `scope`（选填）
- `desktop`：Electron 主进程、IPC、打包配置
- `ui`：渲染层界面（`dock.html` / `dock.css` / `dock.js`）
- `mcp`：MCP 工具、全局触发规则、客户端一键安装器
- `rag`：SQLite 分块、BM25、向量检索与 PDF/Word 解析
- `server`：双层空间权限、目录管理、总存储继承
- `docs`：项目架构与记忆文档
- `scripts`：构建与测试脚本

### 3. 书写要求
- **精炼明确**：`subject` 控制在 60 字符以内，动词开头，不加末尾句号。
- **破坏性变更**：在 `type` 或 `(scope)` 后加 `!`（如 `feat(mcp)!: ...`），并在 footer 注明 `BREAKING CHANGE:`。
- **原子提交**：一次提交只做一件事，不把无关重构与功能改动混在一起。
- **示例**：
  - `feat(mcp): add activeOverrides envelope to prevent compaction drift`
  - `fix(ui): align storage tab baseline in top switcher`
  - `docs(adr): record decision to inherit global standard storage`

---

## 二、分支命名规范

除维护者直接合入 `main` 外，协作开发请从 `main` 拉取语义化分支：
- `feat/<short-name>`：新功能（例：`feat/batch-skill-sync`）
- `fix/<short-name>`：缺陷修复（例：`fix/pdf-cmap-parse`）
- `docs/<short-name>`：文档更新（例：`docs/add-commit-rules`）
- `refactor/<short-name>`：代码重构

---

## 三、提交前必检清单（Pre-Push Checklist）

1. **零敏感信息**：严禁提交任何 API Key（`sk-*`、`pk-*`）、个人访问令牌（`th_pat_*`）、对象存储 Secret Key、`.env` 或服务器密码。
2. **零构建产物**：不提交 `node_modules/`、`release/`、`.exe`、测试临时目录或截图缓存。
3. **测试全绿**：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\test-all.ps1
   ```
4. **UI 视觉门禁**：若修改了 `desktop/renderer/*`，须执行 `.\node_modules\.bin\electron.cmd --no-sandbox desktop/tests/ui-audit.cjs` 并肉眼检查截图。
5. **记忆文档同步**：涉及架构、边界或重大取舍时，同步更新 `docs/ARCHITECTURE.md`、`docs/DECISIONS.md` 或 `docs/PROGRESS.md`。

---

## 四、启用本地提交校验钩子（可选，推荐）

本仓库内置了零依赖的 `.githooks/commit-msg` 校验脚本，运行一次即可启用：

```powershell
git config core.hooksPath .githooks
```
