'use strict';

const { createHash, randomUUID } = require('node:crypto');
const net = require('node:net');
const { projectRoot } = require('./executable.cjs');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { tools, validate } = require('./tools.cjs');
const { review, diagnose } = require('./tasks.cjs');
const { checkFresh } = require('./scope.cjs');

const server = new Server({ name: 'codex-mcp', version: '3.0.0' }, { capabilities: { tools: {} } });
const jobs = new Map();
const active = new Set();
let closing = false;

// Windows 命名管道和 Linux 抽象套接字在进程退出后由系统释放。
async function acquire(cwd) {
    let root = await projectRoot(cwd);
    if (process.platform === 'win32') root = root.toLowerCase();
    const busy = new Error('该目录已有运行中的任务，请等待任务完成 ' + root);
    if (active.has(root)) throw busy;
    let lock;
    if (process.platform === 'win32' || process.platform === 'linux') {
        const key = createHash('sha256').update(root).digest('hex');
        lock = net.createServer(socket => socket.destroy());
        await new Promise((resolve, reject) => {
            lock.once('error', error => reject(error.code === 'EADDRINUSE' ? busy : error));
            const prefix = process.platform === 'win32' ? '\\\\.\\pipe\\' : '\0';
            lock.listen(prefix + 'codex-readonly-' + key, resolve);
        });
    }
    active.add(root);
    return () => {
        active.delete(root);
        lock?.close();
    };
}

function prune() {
    const finished = [...jobs.values()].filter(job => job.finished).sort((a, b) => b.finished - a.finished);
    for (const [i, job] of finished.entries()) {
        if (i >= 50 || Date.now() - job.finished > 7200000) jobs.delete(job.jobId);
    }
}
setInterval(prune, 60000).unref();

function start(kind, input) {
    if (closing) throw new Error('MCP 服务正在关闭');
    const controller = new AbortController();
    const job = {
        kind, cwd: input.cwd, jobId: randomUUID(), started: Date.now(), status: 'running',
        events: [], seq: 0, listeners: new Set(), calls: [], signal: controller.signal,
        emit(type, message) {
            const event = { seq: ++job.seq, type, message };
            job.events.push(event);
            if (job.events.length > 500) job.events.shift();
            for (const notify of job.listeners) notify(event);
        },
        stop(reason) {
            if (job.finished || controller.signal.aborted) return false;
            job.status = 'cancelling';
            controller.abort(new Error(reason));
            job.emit('cancelling', '正在停止任务');
            return true;
        },
    };
    jobs.set(job.jobId, job);
    job.emit('started', '已接收只读任务');
    job.done = execute(job, input);
    return job;
}

async function execute(job, input) {
    const timeout = setTimeout(() => job.stop('timed_out'), (input.timeoutSeconds ?? 1800) * 1000);
    let release;
    try {
        release = await acquire(input.cwd);
        job.signal.throwIfAborted();
        const result = await (job.kind === 'review' ? review : diagnose)(input, job);
        job.signal.throwIfAborted();
        if (result.fingerprint) {
            job.verifyMs = Math.min(input.timeoutSeconds ?? 1800, 600) * 1000;
            const { cwd, mode, base, commit, focusPaths, ignoreWhitespace, excludePatterns, includeDefaultExcluded } = input;
            job.scope = { cwd, mode, base, commit, focusPaths, ignoreWhitespace, excludePatterns, includeDefaultExcluded };
        }
        job.result = result;
        job.status = 'completed';
    } catch (error) {
        const cancelled = job.signal.aborted && error.code !== 'JOB_CLEANUP_FAILED';
        job.status = cancelled ? job.signal.reason.message : 'failed';
        job.result = { error: cancelled ? job.signal.reason.message : error.message, verdict: null, coverage: 'FAILED' };
    } finally {
        clearTimeout(timeout);
        release?.();
        job.finished = Date.now();
        job.emit(job.status, '任务结束 ' + job.status);
        prune();
    }
}

function summary(job) {
    return {
        jobId: job.jobId, kind: job.kind, cwd: job.cwd, status: job.status, completed: !!job.finished,
        elapsedSeconds: Math.round(((job.finished ?? Date.now()) - job.started) / 100) / 10,
        lastEvent: job.events.at(-1), coverage: job.result?.coverage,
    };
}

function payload(job, cursor) {
    const events = job.events.filter(event => event.seq > cursor).slice(0, 30);
    const nextCursor = events.at(-1)?.seq ?? cursor;
    return {
        ...summary(job), ok: !job.finished || job.status === 'completed', ...job.result,
        events, nextCursor, hasMore: nextCursor < job.seq, calls: job.calls,
        droppedEvents: Math.max(0, job.events[0].seq - 1 - cursor),
    };
}

async function checkedPayload(job, cursor, extra) {
    // 再次读取时给完整的版本复核保留时限，最长不超过客户端的单次调用预算。
    if (job.finished && job.scope && job.result.coverage !== 'STALE') {
        const signal = AbortSignal.any([extra.signal, AbortSignal.timeout(job.verifyMs)]);
        if (!await checkFresh(job.scope, job.result, signal)) {
            job.result.coverage = 'STALE';
            job.result.verdict = null;
        }
    }
    return payload(job, cursor);
}

async function wait(job, args, extra, owner = false) {
    const { cursor = 0, waitSeconds = 40, wakeOnEvent = false } = args;
    if (cursor > job.seq) throw new Error('cursor 超过任务最新事件编号');
    if (job.finished || !waitSeconds || (wakeOnEvent && cursor < job.seq)) return checkedPayload(job, cursor, extra);
    const { signal } = extra;
    const progressToken = extra._meta?.progressToken;
    let progress = 0;
    let lastSent = 0;
    await new Promise(resolve => {
        const finish = () => {
            clearTimeout(timer);
            clearInterval(heartbeat);
            job.listeners.delete(update);
            signal.removeEventListener('abort', cancel);
            resolve();
        };
        const cancel = () => {
            finish();
            if (owner) job.stop('cancelled');
        };
        const report = event => {
            if (progressToken == null || signal.aborted || Date.now() - lastSent < 300) return;
            lastSent = Date.now();
            const params = { progressToken, progress: ++progress, message: job.jobId + ' ' + event.message };
            extra.sendNotification({ method: 'notifications/progress', params }).catch(cancel);
        };
        const update = event => {
            report(event);
            if (job.finished || wakeOnEvent) finish();
        };
        const timer = setTimeout(finish, waitSeconds * 1000);
        const heartbeat = setInterval(() => report(job.events.at(-1)), 12000);
        job.listeners.add(update);
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
        else report(job.events.at(-1));
    });
    // review 已在完成事件发出前核验文件、索引和 Git 引用。
    return payload(job, cursor);
}

async function dispatch(name, args, extra) {
    if (name === 'codex_jobs') {
        prune();
        const list = [...jobs.values()].reverse().filter(job => args.includeCompleted !== false || !job.finished)
            .slice(0, args.limit ?? 20).map(summary);
        return { ok: true, jobs: list, count: list.length };
    }
    if (name === 'codex_review' || name === 'codex_diagnose') {
        const job = start(name === 'codex_review' ? 'review' : 'diagnose', args);
        return args.async === false ? wait(job, args, extra, true) : payload(job, 0);
    }
    const job = jobs.get(args.jobId);
    if (!job) throw new Error('当前 MCP 连接中找不到任务 ' + args.jobId);
    if (name === 'codex_wait') return wait(job, args, extra);
    if (name === 'codex_cancel') {
        const cancelled = job.stop('cancelled');
        await job.done;
        if (job.status === 'failed') return { ok: false, cancelled: false, ...summary(job), ...job.result };
        return { ok: true, cancelled, ...summary(job) };
    }
    throw new Error('未知工具 ' + name);
}

server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    let data;
    try {
        const args = validate(params.name, params.arguments ?? {});
        data = await dispatch(params.name, args, extra);
    } catch (error) {
        data = { ok: false, completed: true, status: 'failed', error: error.message, verdict: null, coverage: 'FAILED' };
    }
    return { isError: !data.ok, content: [{ type: 'text', text: JSON.stringify(data) }] };
});

async function shutdown() {
    if (closing) return;
    closing = true;
    const pending = [...jobs.values()].filter(job => !job.finished);
    for (const job of pending) job.stop('cancelled');
    await Promise.all(pending.map(job => job.done));
    await server.close();
}
process.stdin.once('end', shutdown);
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
server.onclose = shutdown;
server.onerror = error => console.error(error.message);
server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 1024 * 1024 }));
