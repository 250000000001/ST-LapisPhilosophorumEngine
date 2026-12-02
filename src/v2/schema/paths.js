const unsafe = new Set(['constructor', 'prototype', '__proto__']);

export function segments(path) {
    let keys;
    if (Array.isArray(path)) keys = [...path];
    else if (typeof path !== 'string') throw new TypeError('Expected a path');
    else if (!path) keys = [];
    else if (!path.startsWith('/')) keys = path.split('.');
    else keys = path.slice(1).split('/').map(part => {
        if (/~(?![01])/.test(part)) throw new Error('Invalid JSON Pointer escape');
        return part.replace(/~1/g, '/').replace(/~0/g, '~');
    });
    if (keys.length > 64 || keys.some(k => typeof k !== 'string' || unsafe.has(k))) throw new Error('Invalid path');
    return keys;
}

export function pointer(path) {
    return segments(path).map(k => '/' + k.replace(/~/g, '~0').replace(/\//g, '~1')).join('');
}

function indexKey(key) {
    return /^(0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key));
}

export function get(root, path) {
    for (const key of segments(path)) {
        if (!root || typeof root !== 'object' || !Object.hasOwn(root, key)) return undefined;
        if (Array.isArray(root) && !indexKey(key)) return undefined;
        root = root[key];
    }
    return root;
}

export function copyJson(value, depth = 0) {
    if (depth > 64) throw new Error('JSON depth exceeded');
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
    if (Array.isArray(value)) return Array.from(value, v => copyJson(v, depth + 1));
    if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('Expected JSON data');
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
        if (unsafe.has(k)) throw new Error('Invalid JSON key');
        return [k, copyJson(v, depth + 1)];
    }));
}

const operations = new Set(['add', 'replace', 'remove', 'test', 'move', 'copy', 'delta', 'set']);
// Direct v1 assignment sections; domain-specific reducer operations are replayed by the importer.
const legacyFields = new Map([
    ['world', null],
    ['inv', ['inv', 'titles', 'status']],
    ['story_notes', ['threads', 'seeds', 'motives', 'horizon', 'GremlinNote', 'heckle']],
    ['tracks', ['main', 'tracks', 'history']],
    ['arc', ['info', 'timeline', 'ki', 'sho', 'ten', 'ketsu']],
]);

export function normalizeCommands(input) {
    const out = [];
    function append(command) {
        if (out.length >= 256) throw new Error('Too many commands');
        const { path, from, scope } = command;
        const op = command.op === 'insert' ? 'add' : command.op;
        if (!operations.has(op)) throw new Error('Unknown command');
        const result = { op, path: pointer(path) };
        if (scope !== undefined) result.scope = scope;
        if (op === 'move' || op === 'copy') result.from = pointer(from);
        else if (op !== 'remove') result.value = copyJson(command.value);
        out.push(result);
    }
    for (const command of Array.isArray(input) ? input : [input]) {
        if (!command || typeof command !== 'object') throw new Error('Expected command');
        if ('op' in command) append(command);
        else {
            // LPE path delta envelope. Each operation retains the declared order.
            for (const [op, values] of Object.entries(command)) {
                if (op === 'scope') continue;
                if (op === 'unset' && Array.isArray(values)) {
                    for (const path of values) append({ op: 'remove', path, scope: command.scope });
                } else if (['set', 'delta', 'insert'].includes(op) && values && typeof values === 'object' && !Array.isArray(values)) {
                    for (const [path, value] of Object.entries(values)) append({ op, path, value, scope: command.scope });
                } else if (legacyFields.has(op) && values && typeof values === 'object' && !Array.isArray(values)) {
                    const fields = legacyFields.get(op);
                    for (const [key, value] of Object.entries(values)) {
                        if (fields && !fields.includes(key)) throw new Error('Unsupported v1 assignment field');
                        append({ op: 'set', path: [op, key], value, scope: command.scope });
                    }
                } else throw new Error('Invalid delta envelope');
            }
        }
    }
    if (!out.length) throw new Error('Empty command list');
    return out;
}

function equal(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && equal(a[k], b[k]));
}

// Mutates an isolated transaction draft. The transaction owns atomic publication.
export function applyPatch(root, command) {
    const { op, path, from, value } = command;
    const parts = segments(path);
    if (op === 'test') {
        if (!equal(get(root, parts), value)) throw new Error('Patch test failed');
        return root;
    }
    if (!parts.length) throw new Error('Root mutation forbidden');
    if (op === 'copy' || op === 'move') {
        const source = get(root, from);
        if (source === undefined) throw new Error('Missing source');
        if (op === 'move') {
            if (pointer(parts).startsWith(pointer(from) + '/')) throw new Error('Move into descendant');
            if (pointer(parts) === pointer(from)) return root;
            applyPatch(root, { op: 'remove', path: from });
        }
        return applyPatch(root, { op: 'add', path: parts, value: source });
    }
    const key = parts.pop();
    const parent = get(root, parts);
    if (!parent || typeof parent !== 'object') throw new Error('Missing parent');
    const array = Array.isArray(parent);
    const idx = key === '-' ? parent.length : Number(key);
    if (array && !(indexKey(key) || (op === 'add' && key === '-'))) throw new Error('Invalid array index');
    if (op === 'add' && array) {
        if (idx > parent.length) throw new Error('Array index beyond end');
        parent.splice(idx, 0, copyJson(value));
    } else {
        if ((array || !['set', 'add'].includes(op)) && !Object.hasOwn(parent, key)) throw new Error('Missing target');
        if (op === 'remove') {
            if (array) parent.splice(idx, 1);
            else delete parent[key];
        } else if (op === 'delta') {
            const amount = typeof value === 'string' && value.trim() ? Number(value) : value;
            if (!Number.isFinite(parent[key]) || !Number.isFinite(amount) || !Number.isFinite(parent[key] + amount)) throw new Error('Invalid numeric delta');
            parent[key] += amount;
        } else if (['add', 'set', 'replace'].includes(op)) parent[key] = copyJson(value);
        else throw new Error('Unknown patch operation');
    }
    return root;
}
