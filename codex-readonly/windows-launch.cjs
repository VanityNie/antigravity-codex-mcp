'use strict';

const { spawn } = require('node:child_process');
const { text } = require('node:stream/consumers');

// 父进程完成 Job Object 关联后才发送输入。所有子进程从创建时就属于同一作业。
async function main() {
    const input = JSON.parse(await text(process.stdin));
    const child = spawn(process.argv[2], process.argv.slice(3), {
        stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true,
    });
    child.stdin.end(input, 'utf8');
    child.once('exit', code => { process.exitCode = code ?? 1; });
}

main();
