'use strict';

const { isUtf8 } = require('node:buffer');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { buffer } = require('node:stream/consumers');
const run = require('node:util').promisify(execFile);
const { secretPath, hasSecret } = require('./secrets.cjs');
const { attachJob, invocation } = require('./job-object.cjs');
const { gitExecutable } = require('./executable.cjs');

const MAX_FILE = 2 * 1024 * 1024;
const MAX_TOTAL = 4 * 1024 * 1024;
const MAX_PATHS = 256;
const MAX_LISTED = 4096;
const DEFAULT_EXCLUDES = [
    'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
    'Cargo.lock', 'poetry.lock', '*.min.js', '*.min.css', '*.map', '*.snap',
    '*.generated.*', 'dist/**', 'build/**', 'out/**', 'coverage/**',
].map(pattern => ':(top,glob,exclude)**/' + pattern);

function inside(root, absolute) {
    const rel = path.relative(root, absolute);
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) {
        throw new Error('路径超出指定目录 ' + absolute);
    }
    return rel.split(path.sep).join('/') || '.';
}

function literal(name) {
    if (name === '.') return name;
    const icase = process.platform === 'win32' ? ',icase' : '';
    return ':(top,literal' + icase + ')' + name;
}

function excludes(pattern) {
    const glob = pattern.replace(/^:!/, '');
    if (!glob || glob.startsWith(':') || glob.startsWith('/') || glob.split('/').includes('..')) {
        throw new Error('无效的仓库相对排除规则 ' + pattern);
    }
    return ':(top,exclude)' + glob;
}

function reader(executable, cwd, signal) {
    return async (args, allowMissing = false) => {
        signal?.throwIfAborted();
        const command = invocation(executable, ['--no-optional-locks', '--no-lazy-fetch', '--no-replace-objects',
            '-c', 'core.fsmonitor=false', ...args]);
        const pending = run(command.command, command.args, {
            cwd, signal, windowsHide: true, encoding: 'buffer', maxBuffer: args.includes('-v') ? 32 * 1024 * 1024 : MAX_FILE,
        });
        const closed = new Promise(resolve => pending.child.once('close', resolve));
        let group;
        try {
            group = attachJob(pending.child);
            pending.child.stdin?.end(command.input);
            return (await pending).stdout;
        } catch (err) {
            if (allowMissing && err.code === 1) return null;
            throw err;
        } finally {
            await Promise.allSettled([pending]);
            await closed;
            await group?.close();
            signal?.throwIfAborted();
        }
    };
}

async function revisions(input, git) {
    if ((await git(['rev-parse', '--show-prefix'])).toString().trimEnd()) {
        throw new Error('Git 模式的 cwd 必须是仓库根目录');
    }
    const resolve = async (ref, optional = false) => {
        if (!ref || ref.startsWith('-')) throw new Error('无效的 Git 版本 ' + ref);
        const sha = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}'], optional);
        return sha ? sha.toString().trim() : null;
    };
    // 首次提交及尚未建立 HEAD 的仓库使用当前 Git 对象格式的空树。
    const empty = async () => (await git(['hash-object', '-t', 'tree', '--stdin'])).toString().trim();
    if (input.mode === 'uncommitted') {
        const head = await resolve('HEAD', true);
        if (!head) {
            const ref = (await git(['symbolic-ref', '--quiet', 'HEAD'])).toString().trim();
            if ((await git(['for-each-ref', '--format=%(objectname)', ref])).length) {
                throw new Error('HEAD 指向的 Git 对象不可用');
            }
        }
        return { baseSha: head || await empty(), targetSha: null };
    }
    if (input.mode === 'commit') {
        const targetSha = await resolve(input.commit);
        const baseSha = await resolve(targetSha + '^1', true);
        if (baseSha) return { baseSha, targetSha };
        // 让 Git 从提交本身核实父提交。浅克隆边界也可能无法解析 ^1。
        const parents = await git(['--shallow-file', '', 'show', '--no-patch', '--no-notes',
            '--no-show-signature', '--format=%P', targetSha]);
        if (parents.toString().trim()) throw new Error('当前 Git 仓库缺少第一父提交，无法评审 ' + targetSha);
        return { baseSha: await empty(), targetSha };
    }
    const targetSha = await resolve('HEAD');
    const base = await resolve(input.base);
    const baseSha = (await git(['merge-base', base, targetSha])).toString().trim();
    return { baseSha, targetSha };
}

async function worktreeReader(git) {
    const keys = await git(['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process)$'], true);
    if (!keys) return git;
    if (!isUtf8(keys)) throw new Error('Git 过滤器名称不能使用 UTF-8 解码');
    const options = [];
    // 仅覆盖本次 Git 命令的配置，防止工作区内容触发外部过滤程序。
    const drivers = new Set(keys.toString().split('\0').filter(Boolean).map(key => key.slice(0, key.lastIndexOf('.'))));
    for (const driver of drivers) {
        if (/[=\r\n]/.test(driver)) throw new Error('Git 过滤器名称含有无效字符');
        options.push('-c', driver + '.clean=', '-c', driver + '.process=', '-c', driver + '.required=false');
    }
    return args => git([...options, ...args]);
}

class ManifestLimit extends Error {}
class ScopeChanged extends Error {}

async function fileVersion(file) {
    try {
        const s = await fs.lstat(file, { bigint: true });
        return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join('/');
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
    }
}

function sameEntries(a, b) {
    return a.size === b.size && [...a].every(([name, value]) => b.get(name) === value);
}

async function gitScope(input, focus, runGit, omit, signal) {
    const { baseSha, targetSha } = await revisions(input, runGit);
    const git = targetSha ? runGit : await worktreeReader(runGit);
    const refs = targetSha ? [baseSha, targetSha] : [baseSha];
    const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color',
        '--ignore-submodules=none', '--submodule=short', '--no-relative'];
    const tooMany = 'Git 文件清单超过 ' + MAX_LISTED + ' 项或 ' + MAX_FILE + ' 字节，请使用 focusPaths 缩小评审范围';
    const names = async args => {
        let bytes;
        try {
            bytes = await git(args);
        } catch (err) {
            if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new ManifestLimit(tooMany, { cause: err });
            throw err;
        }
        if (!isUtf8(bytes)) throw new Error('Git 返回的文件名无法使用 UTF-8 解码');
        return bytes.toString().split('\0', MAX_LISTED + 1).filter(Boolean);
    };
    const list = async specs => {
        const tracked = await names([...diff, '--name-only', '-z', ...refs, '--', ...specs]);
        const untracked = targetSha ? [] : await names(['ls-files', '--others', '--exclude-standard', '-z', '--', ...specs]);
        if (tracked.length + untracked.length > MAX_LISTED) throw new ManifestLimit(tooMany);
        const entries = new Map(tracked.map(name => [name, 'diff']));
        for (const name of untracked) entries.set(name, entries.has(name) ? 'conflict' : 'file');
        return entries;
    };
    const roots = focus.length ? focus : ['.'];
    const paths = roots.map(literal);
    const specs = [...paths, ...omit];
    const readSelected = async () => {
        const entries = await list(specs);
        const hidden = new Map();
        const modules = new Set();
        if (targetSha) return { entries, hidden, modules };
        // 从索引确认子模块和未检查的路径，允许稀疏工作树中缺少文件。
        let flags;
        try {
            flags = await git(['ls-files', '-v', '--stage', '-z', '--', ...specs]);
        } catch (err) {
            if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
                throw new ManifestLimit('Git 索引查询超过上限，请使用 focusPaths 缩小评审范围', { cause: err });
            }
            throw err;
        }
        if (!isUtf8(flags)) throw new Error('Git 索引文件名无法使用 UTF-8 解码');
        signal?.throwIfAborted();
        const index = createHash('sha256').update(flags).digest('hex');
        for (const [, flag, mode, name] of flags.toString().matchAll(/(?:^|\0)([a-zS]|.(?= 160000 )) (\d+) [^\t\0]+\t([^\0]+)/g)) {
            signal?.throwIfAborted();
            if (mode === '160000') modules.add(name);
            if (flag.toUpperCase() === 'S') {
                if (!await fileVersion(path.join(input.cwd, name))) continue;
                hidden.set(name, 'Git skip-worktree');
            } else if (flag !== flag.toUpperCase()) hidden.set(name, 'Git assume-unchanged');
            else continue;
            if (!entries.has(name)) entries.set(name, 'hidden');
            if (entries.size > MAX_LISTED) throw new ManifestLimit(tooMany);
        }
        return { entries, hidden, modules, index };
    };
    const { entries: selected, hidden, modules, index } = await readSelected();
    const verify = async () => {
        if (!targetSha) {
            const current = await readSelected();
            if (index !== current.index || !sameEntries(selected, current.entries) || !sameEntries(hidden, current.hidden)) {
                throw new ScopeChanged('读取期间 Git 索引或文件清单发生变化，请重新评审');
            }
        }
        const latest = await revisions(input, runGit);
        if (latest.baseSha !== baseSha || latest.targetSha !== targetSha) {
            throw new ScopeChanged('读取期间 Git 版本发生变化，请重新评审');
        }
    };
    const excluded = [];
    if (omit.length) {
        try {
            const all = await list(paths);
            const filtered = [...all.keys()].filter(name => !selected.has(name));
            for (const name of filtered.slice(0, MAX_PATHS)) excluded.push({ path: name, reason: 'excluded by pathspec' });
            if (filtered.length > MAX_PATHS) {
                excluded.push({ path: '.', reason: '另有 ' + (filtered.length - MAX_PATHS) + ' 个路径因排除规则省略' });
            }
        } catch (err) {
            if (!(err instanceof ManifestLimit)) throw err;
            excluded.push({ path: '.', reason: '完整清单超过上限，省略被排除的路径明细' });
        }
    }
    const patch = async name => {
        // 文件与同名目录相互转换时，子文件由各自的路径单独评审。
        const specs = ['--', ':(top,literal)' + name, ':(top,exclude,literal)' + name + '/', ...omit];
        const flags = ['--text', '-U3', ...(input.ignoreWhitespace ? ['-w'] : []), ...refs, ...specs];
        const data = await git([...diff, ...flags]);
        if (modules.has(name) && !data.equals(await git([...diff, '--ignore-submodules=dirty', ...flags]))) {
            return 'dirty submodule requires a separate review';
        }
        return data;
    };
    return { baseSha, targetSha, selected, hidden, excluded, patch, verify, index };
}

async function readSource(root, name, signal, explicit) {
    const requested = path.resolve(root, name);
    inside(root, requested);
    const stat = await fs.lstat(requested);
    if (explicit && stat.isDirectory()) throw new Error('files 模式要求指定文件，收到目录 ' + name);
    if (!stat.isFile()) return 'not a regular file';
    if (stat.size > MAX_FILE) return 'file exceeds ' + MAX_FILE + ' bytes';
    const real = await fs.realpath(requested);
    if (secretPath(inside(root, real))) return 'sensitive path';
    const file = await fs.open(real, 'r');
    try {
        const stream = file.createReadStream({ autoClose: false, end: MAX_FILE, signal });
        return await buffer(stream);
    } finally {
        await file.close();
    }
}

async function collect(input, signal) {
    signal?.throwIfAborted();
    const { mode, cwd, base, commit } = input;
    if (!path.isAbsolute(cwd)) throw new Error('cwd 必须为绝对路径');
    if (!['files', 'uncommitted', 'base', 'commit'].includes(mode)
        || (mode === 'base') !== (base !== undefined) || (mode === 'commit') !== (commit !== undefined)) {
        throw new Error('mode 和 Git 版本参数不匹配');
    }
    const focus = (input.focusPaths || []).map(name => {
        if (!name.trim()) throw new Error('空路径无效');
        return inside(cwd, path.resolve(cwd, name));
    });
    if (mode === 'files' && (!focus.length || focus.includes('.') || input.ignoreWhitespace || input.excludePatterns?.length || input.includeDefaultExcluded)) {
        throw new Error('files 模式需要提供明确的文件路径，仅支持完整文件评审');
    }
    if (input.includeDefaultExcluded && (!focus.length || focus.includes('.'))) {
        throw new Error('includeDefaultExcluded 需要通过 focusPaths 指定具体文件或目录');
    }
    const omit = [...(input.includeDefaultExcluded ? [] : DEFAULT_EXCLUDES), ...(input.excludePatterns || []).map(excludes)];
    const root = await fs.realpath(cwd);
    const scope = mode === 'files'
        ? { baseSha: null, targetSha: null, selected: new Map(focus.map(name => [name, 'file'])), excluded: [] }
        : await gitScope(input, focus, reader(await gitExecutable(root), root, signal), omit, signal);
    const { baseSha, targetSha, selected, excluded } = scope;
    const files = [];
    const skipped = [];
    const versions = new Map();
    const hash = createHash('sha256').update(JSON.stringify([root, mode, baseSha, targetSha, scope.index]));
    let total = 0;
    let count = 0;
    for (const [name, kind] of selected) {
        signal?.throwIfAborted();
        const skip = reason => skipped.push({ path: name, reason });
        if (scope.hidden?.has(name)) skip(scope.hidden.get(name));
        if (kind === 'hidden') continue;
        if (secretPath(name)) {
            skip('sensitive path');
            continue;
        }
        if (++count > MAX_PATHS || total >= MAX_TOTAL) {
            skip('review input limit');
            continue;
        }
        if (kind === 'conflict') {
            skip('tracked and untracked changes share the same path');
            continue;
        }
        let data;
        if (!targetSha) {
            const file = path.join(root, name);
            versions.set(file, await fileVersion(file));
        }
        try {
            data = kind === 'diff' ? await scope.patch(name) : await readSource(root, name, signal, mode === 'files');
        } catch (err) {
            if (err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw err;
            skip('diff exceeds ' + MAX_FILE + ' bytes');
            continue;
        }
        if (typeof data === 'string') skip(data);
        else if (data.length > MAX_FILE) skip('file exceeds ' + MAX_FILE + ' bytes');
        else if (total + data.length > MAX_TOTAL) skip('review input limit');
        else if (data.includes(0) || !isUtf8(data)) skip('binary or non-UTF-8 content');
        else if (hasSecret(data.toString())) skip('sensitive content');
        else if (kind === 'diff' && !data.length) {
            if (input.ignoreWhitespace) excluded.push({ path: name, reason: 'ignored whitespace' });
            else skip('empty diff for a changed path');
        } else {
            total += data.length;
            hash.update(JSON.stringify([name, kind, data.length])).update(data);
            files.push({ path: name, kind, text: data.toString() });
        }
    }
    if (files.length && files.every(file => file.text.length === 0)) {
        for (const file of files) skipped.push({ path: file.path, reason: 'empty file' });
        files.length = 0;
    }
    await scope.verify?.();
    signal?.throwIfAborted();
    await Promise.all([...versions].map(async ([file, version]) => {
        if (await fileVersion(file) !== version) throw new ScopeChanged('读取评审内容期间文件已变化 ' + file);
    }));
    const fingerprint = hash.update(JSON.stringify(skipped)).digest('hex');
    return { baseSha, targetSha, files, skipped, excluded, fingerprint };
}

async function checkFresh(input, scope, signal) {
    try {
        return (await collect(input, signal)).fingerprint === scope.fingerprint;
    } catch (err) {
        if (err instanceof ScopeChanged || err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
        throw err;
    }
}

module.exports = { collect, checkFresh };
