# Antigravity × Codex MCP

Antigravity 负责编写代码、执行测试和决定如何修改。Codex CLI 通过本机 stdio MCP 服务参与两项工作。

- **独立评审**。修改完成后，检查 Git 差异或明确指定的完整文件。每个问题都要给出源码位置、触发条件、证据、反例和修复建议。
- **根因分析**。同一故障经过两次不同修复仍然存在，Antigravity 在第三次修改前提交两次失败证据，Codex 给出可验证的解释和实验步骤。

服务为每次调用启动独立的只读会话。使用方式见 [Antigravity Skill](skills/codex-delegation/SKILL.md)，工具参数见 [tools.cjs](codex-readonly/tools.cjs)。

## 安装

以下命令适用于 Windows PowerShell。已验证的环境为 Node.js 24.21.0、Git 2.54.0.windows.1 和 Codex CLI 0.177.4。需要 Node.js 24 或更高版本，以及已登录的 Codex CLI。请将项目保存在固定目录，Antigravity 会按绝对路径启动服务。

```powershell
git clone https://github.com/VanityNie/antigravity-codex-mcp.git
Set-Location antigravity-codex-mcp
npm ci --prefix codex-readonly
node --test
node scripts/config.cjs
```

1. 将最后一条命令输出的 `mcpServers.codex` 条目合并到 `~/.gemini/config/mcp_config.json`，保留其他服务。脚本只输出配置，Git 和 Codex 的版本信息写入标准错误。配置结构见 [mcp_config.example.json](mcp_config.example.json)。
2. 将 [codex-delegation](skills/codex-delegation) 目录复制到 `~/.gemini/config/skills/`。已有同名 Skill 时，核对需要保留的本地修改。
3. 在 Antigravity 的 MCP 服务管理界面重启 `codex`，确认工具清单包含 `codex_review`、`codex_diagnose`、`codex_wait`、`codex_jobs` 和 `codex_cancel`。

更新时执行 `git pull --ff-only` 和 `npm ci --prefix codex-readonly`，同步 Skill 后重启服务。移动项目或切换 Node、Git 安装位置时，重新生成配置。

## 验证真实调用

`node --test` 启动真实 MCP 服务，检查参数、权限、Git 范围和进度通知。测试使用仓库提交历史，不需要模型登录，也不会请求模型。

以下命令会启动 Codex，发送指定文件内容并消耗模型额度。先核对文件中是否含有敏感信息。进度写入标准错误，服务返回的最终 JSON 写入标准输出。退出码 0 表示通过，1 表示发现问题，2 表示执行失败或评审不完整。

```powershell
node scripts/review.cjs codex-mcp-server.cjs codex-readonly/tools.cjs
```

也可以从非 Git 目录调用，将脚本路径替换为本机实际路径。

```powershell
node C:/tools/antigravity-codex-mcp/scripts/review.cjs settings.json src/main.ts
```

## 在 Antigravity 中评审

可以直接要求 Antigravity 使用 `codex_review` 检查某个提交，或者评审某个目录中的指定文件。以下是评审非 Git 文件的工具参数示例。

```json
{
  "cwd": "C:/work/service",
  "mode": "files",
  "focusPaths": ["src/main.ts", "settings.json"],
  "prompt": "检查配置缺失时的启动行为，以及任务取消后是否仍会写入数据。"
}
```

| mode | 检查内容 | 需要的参数 |
| --- | --- | --- |
| `uncommitted` | 当前工作区相对 HEAD 的差异和未跟踪文件 | 默认模式 |
| `base` | 指定版本与 HEAD 的共同祖先到 HEAD 的提交差异 | `base` |
| `commit` | 指定提交相对第一父提交的差异，首次提交使用空树 | `commit` |
| `files` | 逐个读取完整文件，可用于非 Git 目录 | `focusPaths` |

Git 模式要求 `cwd` 为仓库根目录，`focusPaths` 可指定文件或目录。默认保留空白差异，过滤常见锁文件和构建产物。需要评审被过滤的文件时，明确指定路径并设置 `includeDefaultExcluded: true`。

### 如何读取结果

任务默认异步执行。记录 `jobId` 和 `nextCursor`，在同一个 MCP 连接上调用 `codex_wait`，令 `cursor` 等于上次返回的 `nextCursor`。默认每次等待 40 秒。继续读取，直到 `completed=true` 且 `hasMore=false`。关闭连接会取消运行中的任务，重启后需要重新提交。

**仅在 `ok=true` 且 `coverage=COMPLETE` 时使用 `verdict`。** 检查 `reviewedFiles` 和 `excludedFiles` 是否符合预期。`LGTM` 表示指定范围内未发现 P0 或 P1 问题，`FINDINGS` 的具体证据见 [评审结果格式](codex-readonly/review.schema.json)。

| coverage | 如何处理 |
| --- | --- |
| `PARTIAL`、`SKIPPED` | 查看 `skippedFiles` 和 `limitations`，补充检查未覆盖的文件 |
| `NO_CHANGES` | 核对 Git 版本和路径 |
| `STALE` | 文件、索引或版本已变化，重新评审 |
| `FAILED` | 检查错误、取消或超时原因 |

### 两次修复失败

调用 `codex_diagnose` 时提供 `cwd`、`symptom`、`expectedBehavior`、`reproCommand`、`errorLog` 和 `triedApproaches`。每条记录包含实际修改 `change` 和验证证据 `evidence`。服务校验至少两条不同修改记录，实际执行过程由 Antigravity 记录。

根据 [诊断结果格式](codex-readonly/diagnosis.schema.json)，使用 `experiment` 验证根因，检查 `falsifier` 指出的反例后再决定如何修复。

## 使用边界

- 服务调用 `codex exec`，使用 `read-only`、`--ephemeral` 和 `--output-schema`。服务只继承用户的模型、推理强度及 Windows 沙箱设置。配置脚本会保留已设置的 `CODEX_HOME`。升级 Codex CLI 时请复测 `-c` 配置项和功能开关。
- 模型能通过只读命令检查相关源码。`focusPaths` 限定送审范围，不能作为文件访问权限控制。凭据筛选依赖路径和内容特征，仍需人工移除密钥、个人信息及无关日志。
- 单个文件或补丁上限 2 MiB，累计 4 MiB，最多 256 个候选文件。每批最多 60,000 个 UTF-16 代码单元，包含提示词和文件标签，每个任务最多 20 批。超出范围会明确报告。不同批次独立分析，建议把相关文件放在同一评审范围。
- 默认任务时限为 1,800 秒。Windows 使用 Job Object 管理进程，Windows 和 Linux 支持同一项目跨服务进程互斥。已完成的任务仅在当前连接中保留，最多 50 个，最长约两小时。
