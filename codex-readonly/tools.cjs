'use strict';

const Ajv = require('ajv');
const path = require('node:path');
const { hasSecret } = require('./secrets.cjs');
const ajv = new Ajv({ strict: true });
const string = (maxLength = 2048) => ({ type: 'string', maxLength, pattern: '\\S' });
const strings = { type: 'array', items: string(), maxItems: 256, uniqueItems: true };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const waitSeconds = { type: 'integer', minimum: 0, maximum: 600, description: '最长等待秒数，默认 40。' };
const common = {
    cwd: { ...string(4096), description: '项目根目录的绝对路径。Git 模式要求仓库根目录。' },
    async: { type: 'boolean', default: true, description: '默认立即返回 jobId，设为 false 时等待结果。' },
    timeoutSeconds: { type: 'integer', minimum: 10, maximum: 7200, default: 1800 },
    waitSeconds,
};
const jobId = { ...string(100), description: '同一个 MCP 连接返回的任务编号。' };
const tools = [
    {
        name: 'codex_review',
        description: '只读评审指定代码，报告有证据的 P0/P1。仅 coverage 为 COMPLETE 时使用 verdict。非 Git 目录请使用 files 模式。',
        inputSchema: object({
            ...common,
            mode: { type: 'string', enum: ['uncommitted', 'base', 'commit', 'files'],
                description: '默认评审未提交改动。base 评审共同祖先到 HEAD，commit 评审相对第一父提交的改动，files 评审完整文件。' },
            base: { ...string(), description: '仅用于 base 模式。' },
            commit: { ...string(), description: '仅用于 commit 模式。' },
            focusPaths: { ...strings, minItems: 1, description: 'Git 模式指定文件或目录，缺省为整个仓库。files 模式必须逐个指定普通文件。' },
            excludePatterns: { ...strings, description: 'Git 模式附加的仓库相对排除规则。' },
            includeDefaultExcluded: { type: 'boolean', description: 'Git 模式显式指定具体路径后，可纳入默认过滤的锁文件或构建产物。' },
            ignoreWhitespace: { type: 'boolean', default: false, description: '仅在明确需要时忽略 Git 补丁的空白差异。' },
            prompt: { ...string(4096), description: '仅提供客观条件、边界和测试结果。' },
        }, ['cwd']),
    },
    {
        name: 'codex_diagnose',
        description: '仅用于同一问题经过两次不同修复仍失败时的只读根因分析。必须提供两次修改及各自的失败证据。',
        inputSchema: object({
            ...common, symptom: string(4096), expectedBehavior: string(4096), reproCommand: string(4096),
            errorLog: string(24000),
            triedApproaches: { type: 'array', minItems: 2, maxItems: 10, uniqueItems: true,
                items: object({ change: string(2048), evidence: string(4096) }, ['change', 'evidence']) },
        }, ['cwd', 'symptom', 'expectedBehavior', 'reproCommand', 'errorLog', 'triedApproaches']),
    },
    {
        name: 'codex_wait', description: '等待同一连接上的任务完成。传入上次的 nextCursor，按顺序取得事件和最终结果。',
        inputSchema: object({ jobId, waitSeconds, cursor: { type: 'integer', minimum: 0 }, wakeOnEvent: { type: 'boolean' } }, ['jobId']),
    },
    {
        name: 'codex_cancel', description: '取消任务并等待进程退出。', inputSchema: object({ jobId }, ['jobId']),
    },
    {
        name: 'codex_jobs', description: '查看同一连接的任务、进度和完成状态。',
        inputSchema: object({ includeCompleted: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }),
    },
];
const validators = new Map(tools.map(t => [t.name, ajv.compile(t.inputSchema)]));

function validate(name, args) {
    const check = validators.get(name);
    if (!check) throw new Error('未知工具 ' + name);
    if (!check(args)) throw new Error(ajv.errorsText(check.errors));
    if (args.cwd && !path.isAbsolute(args.cwd)) throw new Error('cwd 必须是绝对路径');
    if (name === 'codex_review') {
        const mode = args.mode ?? (args.base ? 'base' : args.commit ? 'commit' : 'uncommitted');
        if ((mode === 'base') !== !!args.base || (mode === 'commit') !== !!args.commit) {
            throw new Error('请指定一种评审模式，分别使用匹配的 base 或 commit 参数');
        }
        if (mode === 'files' && (!args.focusPaths?.length || args.ignoreWhitespace || args.excludePatterns?.length || args.includeDefaultExcluded)) {
            throw new Error('files 模式必须通过 focusPaths 明确指定完整文件');
        }
        if (args.prompt && hasSecret(args.prompt)) throw new Error('评审关注点可能包含凭据，请移除后再提交');
        return { ...args, mode };
    }
    if (name === 'codex_diagnose') {
        const fields = [args.symptom, args.reproCommand, args.errorLog, args.expectedBehavior,
            ...args.triedApproaches.flatMap(item => [item.change, item.evidence])];
        if (fields.some(hasSecret)) throw new Error('诊断输入可能包含凭据，请移除后再提交');
        const changes = args.triedApproaches.map(item => item.change);
        if (new Set(changes).size < 2) throw new Error('需要两次不同的修复记录');
    }
    return args;
}

module.exports = { tools, validate };
