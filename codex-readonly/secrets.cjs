'use strict';

const path = require('node:path');

const credentialFiles = new Set([
    '.envrc', '.npmrc', '.netrc', '_netrc', '.pypirc', '.git-credentials', '.dockercfg',
    '.pgpass', '.my.cnf', 'kubeconfig', 'credentials', 'application_default_credentials.json',
    'oauth_creds.json', 'service_account.json', 'service-account.json',
]);

function secretPath(name) {
    const normalized = name.replaceAll('\\', '/').toLowerCase().replace(/[ .]+$/, '');
    const file = path.posix.basename(normalized);
    return credentialFiles.has(file)
        || /^\.env(?:\.|$)|\.env$/.test(file)
        || /\.(?:pem|key|ppk|p8|p12|pfx|jks|keystore|kdbx|kubeconfig)$/.test(file)
        || /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/.test(file)
        || /^(?:auth|credentials?|tokens?|secrets?)(?:\.[\w-]+)*\.(?:json|ya?ml|toml|ini|xml|txt)$/.test(file)
        || /(?:^client_secret|firebase-adminsdk).*\.json$/.test(file)
        || /(?:^|\/)(?:\.docker\/config\.json|\.kube\/config|\.aws\/config|\.ssh\/[^/]+)$/.test(normalized);
}

const signatures = [
    /\b(?:(?:os\.)?getenv|os\.environ\.get)\(\s*["'][\w.-]*(?:password|passwd|secret|token|api[-_]?key|private[-_]?key|access[-_]?key)[\w.-]*["']\s*,\s*(?:default\s*=\s*)?(?:\(\s*)*["'][^"'\r\n]+["']/i,
    /-----BEGIN (?:[A-Z0-9-]+ )*PRIVATE KEY(?: BLOCK)?-----/,
    /\b(?:sk-[\w-]{20,}|[rs]k_(?:live|test)_[\w-]{16,}|AIza[\w-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16})/,
    /\b(?:gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[\w]{22,}|glpat-[\w-]{16,}|npm_[a-zA-Z0-9]{16,}|xox[baprs]-[\w-]{12,})/,
    /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{12,}/,
    /\b(?:Bearer|Basic)[ \t]+[a-zA-Z0-9+/_=.-]{12,}/i,
    /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]+:[^\s/@$<>{}]+@/i,
];

// 优先匹配同一行内带类型注解的赋值，单独的冒号用于配置文件。
const assignment = /(?:^|[^a-z0-9])(api[-_]?key|(?:api|access|refresh|auth|session|bearer)[-_]?token|token|(?:client[-_]?)?secret|(?:secret[-_]?(?:access[-_]?)?|private[-_]?)key|password|passwd)["'?!]?[ \t]*(?::[ \t]*[a-z_][\w.\[\]<>|? \t]{0,160}(?:,[^\r\n;=]{1,128}[\]>][ \t]*)?=(?![=>])|=(?![=>])|:)\s*(?:\(\s*)*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s,'";{}()[\]]+))/gdi;
const typeName = /^(?:typing\.)?(?:string|str|bytes|number|int|bool|boolean|none|any|unknown|optional|union|final|annotated|promise|secretstr|secretbytes)(?:$|[<|])/i;

// 核对整个环境变量表达式，显式默认值和后续运算仍需要检查。
const environmentOnly = /^(?:(?:os\.environ|process\.env|import\.meta\.env)(?:\.[a-zA-Z_]\w*|\[\s*(?:(["'])[\w.-]+\1|[a-zA-Z_$][\w$]*)\s*\])|(?:(?:os\.)?getenv|os\.environ\.get)\(\s*(["'])[\w.-]+\2\s*\)|\$\{[a-zA-Z_]\w*\})[ \t]*(?=$|[\r\n,;}\])#]|\/\/)/;

function hasSecret(text) {
    if (signatures.some(pattern => pattern.test(text))) return true;
    for (const match of text.matchAll(assignment)) {
        const [, key, double, single, bare] = match;
        const value = (double ?? single ?? bare).trim();
        if (!value || /^(?:\*+|redacted|<redacted>|%[a-z_]\w*%|\$\{[a-z_]\w*\})$/i.test(value)) continue;
        if (bare) {
            const rhs = text.slice(match.indices[4][0]);
            if (environmentOnly.test(rhs)) continue;
            if (/^(?:os\.environ|(?:os\.)?getenv|process\.env|import\.meta\.env)\b/.test(value)) return true;
            if (value === key || /^(?:null|undefined|true|false|require)$/i.test(value)) continue;
            if (typeName.test(value) && match[0].slice(0, -bare.length).trimEnd().endsWith(':')) continue;
        }
        if (key.toLowerCase() === 'token' && value.length < 12) continue;
        if (/^(password|passwd)$/i.test(key)) return true;
        if (!bare || value.length >= 6) return true;
    }
    return false;
}

module.exports = { secretPath, hasSecret };
