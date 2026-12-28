'use strict';

const { access, constants, realpath, stat } = require('node:fs/promises');
const path = require('node:path');

const windows = process.platform === 'win32';

async function projectRoot(cwd) {
    const root = await realpath(cwd);
    if (!(await stat(root)).isDirectory()) throw new Error('cwd 必须是目录');
    for (let dir = root; ; dir = path.dirname(dir)) {
        try {
            await stat(path.join(dir, '.git'));
            return dir;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        if (dir === path.dirname(dir)) return root;
    }
}

function absolute(file) {
    return path.isAbsolute(file) && (!windows || path.parse(file).root.length > 1);
}

function outside(root, file) {
    const relative = path.relative(root, file);
    return path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
}

function directories(root) {
    return (process.env.PATH ?? '').split(path.delimiter).filter(dir => absolute(dir) && outside(root, dir));
}

async function executable(root, file) {
    if (!outside(root, file)) return null;
    try {
        const resolved = await realpath(file);
        if (!outside(root, resolved) || !(await stat(resolved)).isFile()) return null;
        if (windows && path.extname(resolved).toLowerCase() !== '.exe') return null;
        if (!windows) await access(resolved, constants.X_OK);
        return resolved;
    } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return null;
        throw error;
    }
}

async function gitExecutable(cwd) {
    const root = await projectRoot(cwd);
    const configured = process.env.CODEX_REVIEW_GIT;
    if (configured) {
        if (!absolute(configured)) throw new Error('CODEX_REVIEW_GIT 必须为绝对路径');
        const git = await executable(root, configured);
        if (!git) throw new Error('CODEX_REVIEW_GIT 必须指向项目目录外的 Git 可执行文件');
        return git;
    }
    for (const dir of directories(root)) {
        const git = await executable(root, path.join(dir, windows ? 'git.exe' : 'git'));
        if (git) return git;
    }
    throw new Error('请使用 CODEX_REVIEW_GIT 指定项目目录外的 Git 可执行文件');
}

function* windowsCandidates(dir) {
    const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
    if (arch) {
        const modules = path.join(dir, 'node_modules', '@openai');
        const cli = path.join(modules, 'codex');
        const platform = 'codex-win32-' + process.arch;
        // npm 支持嵌套安装和共享依赖，部分版本直接携带 vendor 目录。
        for (const pkg of [path.join(cli, 'node_modules', '@openai', platform), path.join(modules, platform), cli]) {
            const vendor = path.join(pkg, 'vendor', arch + '-pc-windows-msvc');
            yield path.join(vendor, 'bin', 'codex.exe');
            yield path.join(vendor, 'codex', 'codex.exe');
        }
    }
    yield path.join(dir, 'codex.exe');
}

async function codexExecutable(cwd) {
    const root = await projectRoot(cwd);
    const dirs = new Set([path.dirname(process.execPath), ...directories(root)]);
    for (const dir of dirs) {
        const candidates = windows ? windowsCandidates(dir) : [path.join(dir, 'codex')];
        for (const candidate of candidates) {
            const cli = await executable(root, candidate);
            if (cli) return cli;
        }
    }
    throw new Error('在 Node 安装目录和 PATH 中找不到项目目录外的 Codex 可执行文件');
}

module.exports = { gitExecutable, codexExecutable, projectRoot };
