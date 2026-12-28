'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');
const { configuration } = require('./config.cjs');
const load = createRequire(path.resolve(__dirname, '../codex-readonly/package.json'));
const { Client } = load('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = load('@modelcontextprotocol/sdk/client/stdio.js');

async function main() {
    const focusPaths = process.argv.slice(2);
    if (!focusPaths.length) throw new Error('请传入需要评审的文件路径，路径相对于当前目录。');
    const { mcpServers } = await configuration({ includeGit: false });
    const client = new Client({ name: 'antigravity-codex-review', version: '1.0.0' });
    async function call(name, args) {
        const result = await client.callTool({ name, arguments: args }, undefined, {
            timeout: mcpServers.codex.timeoutSeconds * 1000,
            onprogress: event => console.error(event.message),
        });
        const data = JSON.parse(result.content[0].text);
        if (result.isError && data.ok) throw new Error('MCP 返回了矛盾的调用状态');
        return data;
    }
    await client.connect(new StdioClientTransport(mcpServers.codex));
    try {
        let data = await call('codex_review', { cwd: process.cwd(), mode: 'files', focusPaths });
        while (data.ok && (!data.completed || data.hasMore)) {
            const { jobId, nextCursor } = data;
            data = await call('codex_wait', { jobId, cursor: nextCursor, waitSeconds: 40 });
        }
        console.log(JSON.stringify(data, null, 2));
        if (!data.ok || data.coverage !== 'COMPLETE') process.exitCode = 2;
        else if (data.verdict === 'FINDINGS') process.exitCode = 1;
        else if (data.verdict !== 'LGTM') throw new Error('评审结论无效');
    } finally {
        await client.close();
    }
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 2;
});
