'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { gitExecutable } = require('../codex-readonly/executable.cjs');
const { collect, checkFresh } = require('../codex-readonly/scope.cjs');
const { batches } = require('../codex-readonly/tasks.cjs');

const cwd = path.resolve(__dirname, '..');
const lock = 'codex-readonly/package-lock.json';
const files = { cwd, mode: 'files', focusPaths: [lock, 'codex-readonly/scope.cjs', 'codex-readonly/tasks.cjs'] };

test('完整文件评审按预算分批，保留每个文件的全部内容', async () => {
    const scope = await collect(files);
    assert.deepEqual(scope.files.map(file => file.path), files.focusPaths);
    const { items, skipped } = batches(files, scope);
    assert.deepEqual(skipped, []);
    assert.ok(items.length > 1);
    assert.ok(items.every(item => item.prompt.length <= 60000));
    for (const file of scope.files) {
        assert.equal(file.text, await readFile(path.join(cwd, file.path), 'utf8'));
        assert.ok(items.some(item => item.paths.includes(file.path) && item.prompt.includes(file.text)));
    }
    assert.equal(await checkFresh(files, scope), true);
    assert.equal(await checkFresh({ ...files, focusPaths: [lock] }, scope), false);
});

test('拒绝空范围、目录和越界路径', async () => {
    for (const focusPaths of [[], ['.'], ['codex-readonly'], ['../outside']]) {
        await assert.rejects(collect({ ...files, focusPaths }), /文件|目录/);
    }
});

test('同一版本的比较范围为空，无法生成评审批次', async () => {
    const input = { cwd, mode: 'base', base: 'HEAD', focusPaths: ['.'] };
    const scope = await collect(input);
    assert.equal(scope.baseSha, scope.targetSha);
    assert.deepEqual(scope.files, []);
    assert.deepEqual(scope.excluded, []);
    assert.deepEqual(scope.skipped, []);
    assert.deepEqual(batches(input, scope).items, []);
});

test('历史提交默认过滤锁文件，明确指定时仍遵循调用方排除规则', async () => {
    const git = await gitExecutable(cwd);
    const commit = execFileSync(git, ['--no-optional-locks', 'log', '-1', '--format=%H', '--', lock],
        { cwd, encoding: 'utf8', windowsHide: true }).trim();
    assert.ok(commit);
    const input = { cwd, mode: 'commit', commit, focusPaths: [lock] };
    const filtered = await collect(input);
    assert.deepEqual(filtered.files, []);
    assert.deepEqual(filtered.excluded.map(entry => entry.path), [lock]);
    const include = { ...input, includeDefaultExcluded: true };
    const scope = await collect(include);
    assert.equal(scope.targetSha, commit);
    assert.deepEqual(scope.files.map(entry => entry.path), [lock]);
    const patch = execFileSync(git, ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv',
        '--no-renames', '--no-color', '--text', '-U3', scope.baseSha, commit, '--', lock],
        { cwd, encoding: 'utf8', windowsHide: true });
    assert.equal(scope.files[0].text, patch);
    const excluded = await collect({ ...include, excludePatterns: [lock] });
    assert.deepEqual(excluded.files, []);
    assert.deepEqual(excluded.excluded, filtered.excluded);
});
