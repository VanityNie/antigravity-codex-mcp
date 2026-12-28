'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { gitExecutable, codexExecutable } = require('../codex-readonly/executable.cjs');
const { tools } = require('../codex-readonly/tools.cjs');
const { mcpServers } = require('../mcp_config.example.json');

const root = path.resolve(__dirname, '..');

async function configuration({ includeGit = true } = {}) {
    const env = {};
    if (includeGit) env.CODEX_REVIEW_GIT = await gitExecutable(root);
    if (process.env.CODEX_HOME) env.CODEX_HOME = path.resolve(process.env.CODEX_HOME);
    return {
        mcpServers: {
            codex: {
                command: process.execPath,
                args: [path.join(root, 'codex-mcp-server.cjs')],
                env,
                enabledTools: tools.map(tool => tool.name),
                timeoutSeconds: mcpServers.codex.timeoutSeconds,
            },
        },
    };
}

async function main() {
    const config = await configuration();
    const codex = await codexExecutable(root);
    for (const file of [config.mcpServers.codex.env.CODEX_REVIEW_GIT, codex]) {
        const version = execFileSync(file, ['--version'], { encoding: 'utf8', windowsHide: true });
        console.error(version.trim());
    }
    console.log(JSON.stringify(config, null, 2));
}

if (require.main === module) main();
module.exports = { configuration };
