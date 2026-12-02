// Package descriptors cross a trust boundary. Accept the JSON data model only.
const identifier = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const scopes = new Set(['swipe', 'chat', 'character', 'global', 'ephemeral']);
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const fields = ['id', 'version', 'digest', 'engine', 'provides', 'requires', 'conflicts',
    'capabilities', 'scopes', 'schemas', 'overlays', 'uiMounts'];

function insist(condition, message) {
    if (!condition) throw new TypeError(message);
}

function record(value) {
    return value !== null && typeof value === 'object' &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function canonicalJSON(input) {
    let count = 0;
    function encode(value, depth) {
        insist(++count <= 100000 && depth <= 64, 'JSON exceeds package limits');
        if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) {
            return JSON.stringify(value);
        }
        const array = Array.isArray(value);
        insist(array || record(value), 'Expected JSON data');
        const keys = Object.keys(value);
        insist(keys.length <= 100000 - count && Reflect.ownKeys(value).length === keys.length + Number(array), 'Invalid JSON object');
        if (array) insist(value.length === keys.length && keys.every((k, i) => k === String(i)), 'Invalid JSON array');
        const members = (array ? keys : keys.sort()).map(key => {
            const field = Object.getOwnPropertyDescriptor(value, key);
            insist(!forbidden.has(key) && 'value' in field, 'Invalid JSON member');
            const item = encode(field.value, depth + 1);
            return array ? item : JSON.stringify(key) + ':' + item;
        });
        return array ? '[' + members.join(',') + ']' : '{' + members.join(',') + '}';
    }
    return encode(input, 0);
}

export function freezeData(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.values(value).forEach(freezeData);
        Object.freeze(value);
    }
    return value;
}

function versionParts(text) {
    insist(typeof text === 'string' && text.length <= 128, 'Invalid semver');
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(text);
    insist(match && match[0] === text, 'Invalid semver: ' + text);
    const pre = match[4]?.split('.') ?? [];
    insist(!pre.some(id => /^0\d+$/.test(id)), 'Invalid prerelease identifier');
    return { core: match.slice(1, 4).map(BigInt), pre };
}

function compare(a, b) {
    for (let i = 0; i < 3; i++) {
        if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
    }
    if (!a.pre.length || !b.pre.length) return Math.sign(b.pre.length - a.pre.length);
    for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
        const x = a.pre[i], y = b.pre[i];
        if (x === y) continue;
        const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
        if (xn && yn) return BigInt(x) < BigInt(y) ? -1 : 1;
        if (xn !== yn) return xn ? -1 : 1;
        return x < y ? -1 : 1;
    }
    return Math.sign(a.pre.length - b.pre.length);
}

// The beta range grammar is one of *, exact, ^version or ~version.
export function satisfies(version, range) {
    const actual = versionParts(version);
    if (range === '*') return true;
    insist(typeof range === 'string', 'Invalid range');
    const op = range[0];
    if (!['^', '~'].includes(op)) return compare(actual, versionParts(range)) === 0;
    const lower = versionParts(range.slice(1));
    if (actual.pre.length && (!lower.pre.length || !actual.core.every((n, i) => n === lower.core[i]))) return false;
    const core = [...lower.core];
    let index = op === '~' ? 1 : core.findIndex(n => n !== 0n);
    if (index < 0) index = 2;
    core[index]++;
    core.fill(0n, index + 1);
    return compare(actual, lower) >= 0 && compare(actual, {core, pre: []}) < 0;
}

export function validateManifest(input) {
    const m = JSON.parse(canonicalJSON(input));
    insist(record(m) && Object.keys(m).length === fields.length && fields.every(k => Object.hasOwn(m, k)), 'Invalid manifest fields');
    const validId = id => typeof id === 'string' && id.length <= 128 && identifier.test(id) && !forbidden.has(id);
    insist(validId(m.id), 'Invalid package id');
    versionParts(m.version);
    satisfies(m.version, m.engine);
    insist(typeof m.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(m.digest) && m.digest.length === 71, 'Invalid SHA-256 digest');
    for (const field of ['provides', 'conflicts', 'capabilities', 'scopes']) {
        const values = m[field];
        insist(Array.isArray(values) && values.every(validId) && values.length === new Set(values).size, 'Invalid ' + field);
    }
    insist(m.scopes.every(s => scopes.has(s)), 'Unknown state scope');
    insist(record(m.requires), 'Invalid requires');
    for (const [id, range] of Object.entries(m.requires)) {
        insist(validId(id), 'Invalid dependency id');
        satisfies(m.version, range);
    }
    for (const field of ['schemas', 'overlays', 'uiMounts']) {
        insist(Array.isArray(m[field]) && m[field].every(record), 'Invalid ' + field);
    }
    return freezeData(m);
}
