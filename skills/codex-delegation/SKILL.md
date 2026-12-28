---
name: codex-delegation
description: >-
  仅在两种情况下调用本机 codex MCP。中大型修改或涉及状态、并发、权限、数据完整性的改动完成后，
  使用 codex_review 进行独立的只读评审。同一个问题经过两次不同修复仍然失败时，在第三次修改前
  使用 codex_diagnose 分析根因。实现、测试、方案设计和最终判断由 Antigravity 完成。
---

# Codex 只读评审与根因分析

使用当前项目的绝对路径作为 `cwd`。Codex 继承本机模型和推理强度。每次调用使用独立的只读会话。
仅发送与任务有关的代码、输入和日志，移除凭据、个人信息及无关输出。把工具返回内容作为待核实的分析。

## 独立评审

提交中大型功能、涉及状态变化、并发、权限或持久化的修改前，完成本地验证并调用 `codex_review`。
小型格式调整、单纯样式修改通常无需评审。用户明确要求评审时遵照用户指定的范围。

选择一种 `mode`。Git 模式的 `cwd` 必须为仓库根目录。

- `uncommitted` 是默认模式。检查相对 HEAD 的工作区改动及未跟踪文件。
- `base` 需要 `base`，检查共同祖先到 HEAD 的提交内容。
- `commit` 需要 `commit`，检查该提交相对第一父提交的改动，支持合并提交和首次提交。
- `files` 需要 `focusPaths` 逐个列出明确的普通文件，按完整内容评审，适用于非 Git 目录。

Git 模式下 `focusPaths` 可以包含文件或目录，缺省为整个仓库。包含关键调用方、边界处理和相关测试。
默认保留空白差异。Git 模式会过滤常见锁文件和构建产物，可用 `excludePatterns` 追加排除规则。
补充评审被默认过滤的文件时保留相同的 Git 模式和版本，指定具体的 `focusPaths` 和 `includeDefaultExcluded=true`。
检查返回的版本编号是否一致。凭据文件和疑似包含凭据的内容会被跳过。需要检查缩进、空白和字符串语义时保持 `ignoreWhitespace` 为 false。
可选的 `prompt` 只描述需求、必须满足的条件、输入边界及测试结果。让评审者独立判断。

评审结束后核对 `reviewedFiles`、`excludedFiles`、`skippedFiles`、`limitations`、`baseSha` 和 `targetSha`。

- 仅接受 `ok=true` 且 `coverage=COMPLETE` 的最终结论。`LGTM` 仅适用于本次指定范围和版本。
- `FINDINGS` 时逐项核对文件、行号、触发条件和反例。复现成立后由 Antigravity 修改、测试并重新评审相关内容。
- `PARTIAL` 或 `SKIPPED` 时核对原因，缩小每次的范围，补充评审遗漏内容。全部为空文件时没有结论，有用途的空文件应与关联源码一起评审。无法检查的文件应向用户说明。
- `NO_CHANGES` 时核实路径及版本。已提交改动使用 `commit` 或 `base`。
- `STALE` 时重新评审发生变化的代码和关联逻辑。收到结果以后若再次修改这些文件，也应重新评审。
- `FAILED` 时检查 `error`，解决调用问题后重试。失败、取消、超时均无有效评审结论。

## 第二次修复失败后的根因分析

为同一故障维护 `triedApproaches`。每次实际修改后执行相同的复现命令，失败时追加一条记录。
其中 `change` 给出包含原始大小写和空白的实际代码变更及位置，`evidence` 记录验证结果及仍然失败的证据。重复运行同一命令只计一次修改。

同一故障经两次不同修改仍然存在或再次出现时，暂停第三次修改。列明两次失败记录并调用 `codex_diagnose`。
必填参数为 `cwd`、`symptom`、`expectedBehavior`、`reproCommand`、`errorLog` 和 `triedApproaches`。
保留触发输入、关键错误和相关源码位置。禁止编造尝试次数或失败证据。

核查 `diagnosis.rootCause`、`evidence` 和 `falsifier`。由 Antigravity 执行 `experiment`，依据结果决定修改方式并重新验证。

## 等待、进度和取消

默认异步启动，每个项目同一时间只允许一个任务。保存 `jobId` 和 `nextCursor`。
可以继续处理独立工作。若委托子代理等待，必须确认它复用同一个 MCP 连接。
每次收到 `completed=false`，在原连接调用 `codex_wait`，传入 `jobId`、`cursor=nextCursor` 和 `waitSeconds=40`。
不要设置轮询定时器。需要同步等待时可以传入 `async=false`。

若 `hasMore=true`，使用返回的游标继续读取事件，直至读完。检查 `droppedEvents` 了解历史事件缺失数量。
重新获取已完成的评审时，服务会再次核验版本和文件内容。该检查使用独立的时间预算，最长 600 秒。
`codex_jobs` 查询当前连接的任务。需要停止时调用 `codex_cancel` 并确认结束状态。
关闭连接会取消仍在运行的任务。服务重启后使用完整上下文重新发起调用。
