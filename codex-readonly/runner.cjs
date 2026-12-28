'use strict';

const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const { readFile } = require('node:fs/promises');
const { homedir } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { parse } = require('smol-toml');
const { attachJob, invocation } = require('./job-object.cjs');
const { codexExecutable } = require('./executable.cjs');

const windows = process.platform === 'win32';
const PIPE_DRAIN_MS = 1500;
const KILL_TREE_MS = 4000;

async function settings(signal) {
    const dir = process.env.CODEX_HOME || path.join(homedir(), '.codex');
    const file = path.join(dir, 'config.toml');
    if (!existsSync(file)) return {};
    return parse(await readFile(file, { encoding: 'utf8', signal }));
}

function monitor(child, signal) {
    const job = attachJob(child);
    let failure, stopping, drainTimer, killTimer, finish;
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    const closed = new Promise(resolve => { finish = resolve; });
    const release = () => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        finish();
    };
    const stop = () => {
        if (stopping) return;
        stopping = true;
        if (job) job.terminate();
        else if (!windows && child.pid) {
            // 组长退出后子进程仍可持有管道。
            try {
                process.kill(-child.pid, 'SIGKILL');
            } catch (error) {
                if (error.code !== 'ESRCH') failure ??= error;
            }
        }
        if (exited()) return release();
        killTimer = setTimeout(() => {
            failure ??= new Error('Codex 进程未在时限内退出');
            child.unref();
            release();
        }, KILL_TREE_MS + PIPE_DRAIN_MS);
    };
    const fail = error => {
        failure ??= error;
        stop();
    };
    child.once('close', finish);
    child.once('exit', () => {
        if (stopping) return release();
        // 正常退出时保留最后一批 JSONL，子进程继承管道时限定等待时间。
        drainTimer = setTimeout(() => fail(new Error('Codex 已退出，输出管道仍未关闭')), PIPE_DRAIN_MS);
    });
    child.on('error', fail);
    signal.addEventListener('abort', stop, { once: true });
    return {
        fail,
        async wait() {
            await closed;
            clearTimeout(drainTimer);
            clearTimeout(killTimer);
            signal.removeEventListener('abort', stop);
            await job?.close();
            signal.throwIfAborted();
            if (failure) throw failure;
        },
    };
}

async function runCodex({ cwd, prompt, schemaPath, signal, emit }) {
    const config = await settings(signal);
    const model = config.model ?? null;
    const reasoningEffort = config.model_reasoning_effort ?? null;
    const args = [
        'exec', '-C', cwd, '-s', 'read-only', '--ephemeral', '--json', '--skip-git-repo-check',
        '--output-schema', schemaPath, '--color', 'never', '--ignore-user-config',
        '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks',
        '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
        '--disable', 'skill_mcp_dependency_install', '--disable', 'mcp_connection_sharing',
    ];
    if (model) args.push('-m', model);
    // 只继承模型、推理强度和本机沙箱设置，隔离其他 MCP 与用户通知命令。
    const options = { approval_policy: 'never', web_search: 'disabled' };
    if (reasoningEffort) options.model_reasoning_effort = reasoningEffort;
    if (windows && config.windows?.sandbox) options['windows.sandbox'] = config.windows.sandbox;
    for (const [key, value] of Object.entries(options)) {
        args.push('-c', `${key}=${JSON.stringify(value)}`);
    }
    args.push('-');

    const executable = await codexExecutable(cwd);
    signal.throwIfAborted();
    const cli = invocation(executable, args, prompt);
    const child = spawn(cli.command, cli.args, {
        cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !windows,
    });
    const { fail, wait } = monitor(child, signal);
    let inputError, detail = '', stderr = '';
    let text, usage, completed = false;
    child.stdin.on('error', error => { inputError = error; });
    child.stderr.on('error', fail);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', fail);
    lines.on('line', line => {
        if (signal.aborted || !line.trim()) return;
        try {
            const event = JSON.parse(line);
            switch (event.type) {
                case 'turn.started':
                    emit(event.type, 'Codex 已开始分析');
                    break;
                case 'item.started':
                    if (event.item.type === 'command_execution') emit(event.type, 'Codex 正在检查源码');
                    break;
                case 'item.completed':
                    if (event.item.type === 'agent_message' && event.item.phase !== 'commentary') {
                        text = event.item.text;
                    }
                    break;
                case 'turn.completed':
                    completed = true;
                    usage = event.usage;
                    emit(event.type, 'Codex 已完成分析');
                    break;
                case 'turn.failed':
                    fail(new Error(event.error?.message || 'Codex 分析失败'));
                    break;
                case 'error':
                    detail = event.message || event.error?.message;
                    break;
            }
        } catch (error) {
            fail(error);
        }
    });
    child.stdin.end(cli.input, 'utf8');
    await wait();
    if (child.exitCode !== 0) throw new Error(`Codex 退出（${child.signalCode ?? child.exitCode}）${detail || stderr.trim()}`);
    if (inputError) throw inputError;
    if (!completed || !text?.trim()) throw new Error(detail || 'Codex 未提供完整的最终结果');
    return { text, usage, model, reasoningEffort };
}

module.exports = { runCodex };
