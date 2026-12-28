'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { homedir } = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const cwd = path.resolve(__dirname, '..');
const load = createRequire(path.join(cwd, 'codex-readonly', 'package.json'));
const { Client } = load('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = load('@modelcontextprotocol/sdk/client/stdio.js');
const client = new Client({ name: 'codex-readonly-tests', version: '1.0.0' });
const emptyReview = { cwd, mode: 'base', base: 'HEAD', focusPaths: ['.'] };

before(async () => {
    await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [path.join(cwd, 'codex-mcp-server.cjs')],
        cwd,
    }));
});

after(() => client.close());

async function call(name, args, onprogress) {
    const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 75000, onprogress });
    const data = JSON.parse(reply.content[0].text);
    assert.equal(reply.isError, !data.ok);
    if (data.calls) assert.deepEqual(data.calls, []);
    assert(data.verdict == null);
    return data;
}

async function reject(name, args, pattern) {
    const result = await call(name, args);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.coverage, 'FAILED');
    assert.match(result.error, pattern);
}

async function review(args) {
    const started = await call('codex_review', args);
    assert.equal(started.completed, false);
    assert.equal(started.status, 'running');
    const { jobId, nextCursor } = started;
    assert(jobId && Number.isInteger(nextCursor));
    const result = await call('codex_wait', { jobId, cursor: nextCursor, waitSeconds: 60 });
    assert.equal(result.jobId, jobId);
    assert.equal(result.completed, true);
    assert.equal(result.droppedEvents, 0);
    assert.equal(result.nextCursor, nextCursor + result.events.length);
    for (const [i, event] of result.events.entries()) assert.equal(event.seq, nextCursor + i + 1);
    return result;
}

test('仅公开只读业务和任务管理工具', async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(),
        ['codex_cancel', 'codex_diagnose', 'codex_jobs', 'codex_review', 'codex_wait']);
    for (const { inputSchema } of tools) {
        assert.equal(inputSchema.additionalProperties, false);
        for (const key of ['sandbox', 'allowedFiles', 'autoRevertOutOfScope', 'sessionId']) {
            assert(!Object.hasOwn(inputSchema.properties, key));
        }
    }
    for (const name of ['codex_exec', 'codex_resume']) await reject(name, {}, /未知工具/);
});

test('拒绝写权限、自动恢复和会话参数', async () => {
    for (const [key, value] of Object.entries({
        sandbox: 'workspace-write', allowedFiles: ['codex-mcp-server.cjs'],
        autoRevertOutOfScope: true, sessionId: randomUUID(),
    })) {
        await reject('codex_review', { ...emptyReview, [key]: value }, /additional properties/);
    }
});

test('要求绝对路径、明确文件和互斥的评审模式', async () => {
    await reject('codex_review', { mode: 'files' }, /cwd/);
    await reject('codex_review', { ...emptyReview, cwd: '.' }, /绝对路径/);
    await reject('codex_review', { ...emptyReview, commit: 'HEAD' }, /模式/);
    await reject('codex_review', { cwd, mode: 'files' }, /focusPaths/);
    await reject('codex_review', { ...emptyReview, focusPaths: [] }, /focusPaths/);
});

test('诊断须有两种不同的修改以及各自的失败证据', async () => {
    const context = {
        cwd, symptom: '合并提交的补丁为空', expectedBehavior: '显示相对第一父提交的文件变化',
        reproCommand: 'git show --format= -U3 HEAD', errorLog: '输出为空',
    };
    const change = { change: '移除忽略空白的选项', evidence: '补丁仍为空' };
    for (const triedApproaches of [
        [change], [change, change], [change, { ...change, evidence: '未显示任何变更' }],
        [change, { change: '指定单个文件', evidence: '  ' }],
    ]) {
        await reject('codex_diagnose', { ...context, triedApproaches }, /triedApproaches|两次不同/);
    }
});

test('拒绝缺失文件、目录和超出范围的路径', async () => {
    const root = path.join(cwd, 'skills');
    for (const [file, reason] of [
        [randomUUID() + '.cjs', /ENOENT/],
        ['codex-delegation', /收到目录/],
        ['../codex-mcp-server.cjs', /超出指定目录/],
    ]) {
        const result = await review({ cwd: root, mode: 'files', focusPaths: [file] });
        assert.equal(result.coverage, 'FAILED');
        assert.match(result.error, reason);
    }
});

test('读取前过滤凭据路径，不产生评审结论', async () => {
    const file = randomUUID() + '/.env';
    const result = await review({ cwd, mode: 'files', focusPaths: [file] });
    assert.equal(result.coverage, 'SKIPPED');
    assert.deepEqual(result.skippedFiles.map(item => item.path), [file]);
    assert.deepEqual(result.reviewedFiles, []);
});

test('根目录与 HEAD 比较无变更，重复查询保留结果', async () => {
    const result = await review(emptyReview);
    assert.equal(result.coverage, 'NO_CHANGES', result.error);
    assert(result.targetSha && result.targetSha === result.baseSha);
    assert.deepEqual(result.reviewedFiles, []);
    const { jobId, nextCursor } = result;
    const again = await call('codex_wait', { jobId, cursor: nextCursor });
    assert.equal(again.coverage, 'NO_CHANGES');
    assert.equal(again.fingerprint, result.fingerprint);
    assert.deepEqual(again.events, []);
    await reject('codex_wait', { jobId, cursor: nextCursor + 1 }, /cursor/);
    assert.equal((await call('codex_cancel', { jobId })).cancelled, false);
    const { jobs } = await call('codex_jobs', {});
    assert(jobs.some(job => job.jobId === jobId && job.status === 'completed'));
    assert.deepEqual((await call('codex_jobs', { includeCompleted: false })).jobs, []);
});

test('同步评审通过 MCP 发送递增的进度通知', async () => {
    const events = [];
    const result = await call('codex_review', { ...emptyReview, async: false, waitSeconds: 60 },
        event => events.push(event));
    assert.equal(result.coverage, 'NO_CHANGES', result.error);
    assert.equal(result.completed, true);
    assert(events.length > 0);
    for (const [i, event] of events.entries()) {
        assert(event.message.includes(result.jobId));
        assert(event.progress > (events[i - 1]?.progress ?? 0));
    }
});

test('文件评审保留 CODEX_HOME，独立于 Git 查找', async () => {
    const { configuration } = require('../scripts/config.cjs');
    const previous = process.env.CODEX_HOME;
    const home = previous || path.join(homedir(), '.codex');
    try {
        process.env.CODEX_HOME = home;
        const { mcpServers } = await configuration({ includeGit: false });
        assert.deepEqual(mcpServers.codex.env, { CODEX_HOME: path.resolve(home) });
        assert.deepEqual(mcpServers.codex.enabledTools.toSorted(),
            (await client.listTools()).tools.map(tool => tool.name).sort());
    } finally {
        if (previous === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previous;
    }
});

test('没有 Git 时命令行仍可启动，传入目录返回结构化失败结果与退出码 2', () => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
        if (['PATH', 'CODEX_REVIEW_GIT'].includes(key.toUpperCase())) delete env[key];
    }
    const result = spawnSync(process.execPath, ['scripts/review.cjs', 'scripts'], {
        cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    assert.equal(result.status, 2, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.coverage, 'FAILED');
    assert.equal(data.verdict, null);
    assert.deepEqual(data.calls, []);
    assert.match(data.error, /收到目录/);
});
