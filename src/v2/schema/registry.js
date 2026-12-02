import { segments, pointer, get, copyJson } from './paths.js';
import { checkRule, coerce } from './coercion.js';
import { compileFormulas, evaluateFormula } from './formulas.js';

const scopes = new Set(['swipe', 'chat', 'character', 'global', 'ephemeral']);
const prefix = (a, b) => a.length <= b.length && a.every((k, i) => k === '*' || b[i] === '*' || k === b[i]);
const matches = (pattern, keys) => pattern.length <= keys.length && pattern.every((k, i) => k === '*' || k === keys[i]);

function put(root, path, value) {
    const keys = segments(path);
    const last = keys.pop();
    let parent = root;
    for (const key of keys) {
        if (!Object.hasOwn(parent, key)) parent[key] = {};
        parent = parent[key];
        if (!parent || typeof parent !== 'object') throw new Error('Invalid seed parent');
    }
    parent[last] = value;
}

export function createRegistry() {
    let rules = [];
    let order = [];
    const packages = new Map();

    function lookup(keys, scope, entries = rules) {
        return entries.find(r => (scope === undefined || r.scope === scope) && matches(r.keys, keys));
    }

    function register(owner, spec) {
        if (typeof owner !== 'string' || !owner.trim() || packages.has(owner)) throw new Error('Invalid or duplicate schema owner');
        if (!Number.isSafeInteger(spec.version) || spec.version < 1) throw new Error('Expected positive schema version');
        if (!spec.paths || typeof spec.paths !== 'object' || Array.isArray(spec.paths)) throw new Error('Invalid schema paths');
        const additions = [];
        const formulas = copyJson(spec.formulas ?? []);
        for (const [raw, input] of Object.entries(spec.paths)) {
            const keys = segments(raw);
            const path = pointer(keys);
            const rule = { ...copyJson(input), owner, keys, path };
            if (!keys.length || !scopes.has(rule.scope)) throw new Error('Invalid schema path or scope');
            checkRule(rule);
            rule.readOnly = !!(rule.readOnly || rule.protected || formulas.some(f => pointer(f.path) === path && (f.scope === undefined || f.scope === rule.scope)) || keys.some(k => k.startsWith('_')));
            for (const existing of [...rules, ...additions]) {
                if (existing.scope !== rule.scope || (!prefix(existing.keys, keys) && !prefix(keys, existing.keys))) continue;
                if (existing.owner !== owner || keys.length === existing.keys.length) throw new Error('Overlapping schema declaration at ' + path);
                const parent = existing.keys.length < keys.length ? existing : rule;
                const child = parent === rule ? existing : rule;
                if (!['object', 'record', 'array', 'json'].includes(parent.type)) throw new Error('Scalar schema parent');
                if (parent.type === 'array' && child.keys[parent.keys.length] !== '*') throw new Error('Array entries require wildcard schema');
            }
            if (Object.hasOwn(rule, 'default')) rule.default = coerce(rule.default, rule, path);
            additions.push(rule);
        }
        const merged = [...rules, ...additions].sort((a, b) => b.keys.length - a.keys.length);
        for (const f of formulas) {
            const targets = additions.filter(r => r.path === pointer(f.path) && (f.scope === undefined || f.scope === r.scope));
            const target = targets.length === 1 ? targets[0] : undefined;
            if (!target || target.keys.includes('*') || !['number', 'integer'].includes(target.type)) throw new Error('Invalid formula target');
            for (const dep of f.deps ?? []) {
                const input = merged.find(r => r.path === pointer(dep) && r.scope === target.scope);
                if (!input || input.keys.includes('*') || input.scope !== target.scope || !['number', 'integer'].includes(input.type)) throw new Error('Invalid formula dependency');
            }
            f.scope = target.scope;
        }
        const all = [...order, ...formulas];
        if (all.length > 256) throw new Error('Formula limit exceeded');
        const compiled = [...scopes].flatMap(scope => compileFormulas(all.filter(f => f.scope === scope)));
        const migrations = new Map();
        for (const [v, fn] of Object.entries(spec.migrations ?? {})) {
            if (!/^[1-9]\d*$/.test(v) || Number(v) >= spec.version || typeof fn !== 'function') throw new Error('Invalid migration');
            migrations.set(Number(v), fn);
        }
        // Build defaults on the candidate registry first. A bad registration must leave no declarations behind.
        for (const scope of new Set(additions.map(r => r.scope))) seed(scope, merged, compiled);
        rules = merged;
        order = compiled;
        packages.set(owner, { version: spec.version, migrations });
    }

    function describe(path, scope) {
        const rule = lookup(segments(path), scope);
        return rule && copyJson(rule);
    }

    function checkWrite(owner, scope, path) {
        const keys = segments(path);
        const matched = lookup(keys, scope);
        if (!matched || matched.owner !== owner || matched.scope !== scope) throw new Error('Undeclared path, scope or owner at ' + pointer(keys));
        if (keys.some(k => k.startsWith('_')) || rules.some(r => r.scope === scope && r.readOnly && (prefix(r.keys, keys) || prefix(keys, r.keys)))) throw new Error('Read-only path at ' + pointer(keys));
    }

    function validateTree(scope, keys, value, warnings, trusted, entries) {
        const rule = lookup(keys, scope, entries);
        if (!rule || rule.scope !== scope) throw new Error('Unregistered value scope');
        const result = rule.keys.length === keys.length ? coerce(value, rule, pointer(keys), warnings) : copyJson(value);
        if (result && typeof result === 'object') {
            // A new record entry or array element gets the defaults attached to its template.
            if (!Array.isArray(result)) {
                for (const child of entries) {
                    if (child.scope !== scope || child.keys.length !== keys.length + 1 || !child.keys.includes('*')) continue;
                    const key = child.keys.at(-1);
                    if (key !== '*' && matches(child.keys.slice(0, -1), keys) && Object.hasOwn(child, 'default') && !Object.hasOwn(result, key)) {
                        result[key] = copyJson(child.default);
                    }
                }
            }
            for (const [k, v] of Object.entries(result)) {
                if (!trusted && k.startsWith('_')) throw new Error('Read-only key at ' + pointer([...keys, k]));
                result[k] = validateTree(scope, [...keys, k], v, warnings, trusted, entries);
            }
        } else if (entries.some(r => r.scope === scope && r.keys.length > keys.length && prefix(keys, r.keys))) throw new Error('Expected container');
        return result;
    }

    function validate(owner, scope, path, value, warnings = []) {
        checkWrite(owner, scope, path);
        return validateTree(scope, segments(path), value, warnings, false, rules);
    }

    function derive(scope, state, compiled = order, entries = rules) {
        for (const f of compiled) {
            if (f.scope !== scope) continue;
            const rule = lookup(segments(f.path), scope, entries);
            put(state, f.path, coerce(evaluateFormula(f, state), rule, f.path));
        }
        return state;
    }

    function seed(scope, entries = rules, compiled = order) {
        const state = {};
        for (const r of [...entries].reverse()) {
            if (r.scope !== scope || r.keys.includes('*')) continue;
            if (Object.hasOwn(r, 'default')) {
                put(state, r.keys, validateTree(scope, r.keys, r.default, [], true, entries));
            } else if (get(state, r.keys) === undefined && ['object', 'array', 'record'].includes(r.type)) {
                put(state, r.keys, r.type === 'array' ? [] : {});
            } else if (r.keys.length > 1) {
                const parent = r.keys.slice(0, -1);
                if (get(state, parent) === undefined) put(state, parent, {});
            }
        }
        return derive(scope, state, compiled, entries);
    }

    function migrate(owner, fromVersion, data) {
        const pkg = packages.get(owner);
        if (!pkg || !Number.isSafeInteger(fromVersion) || fromVersion < 1 || fromVersion > pkg.version) throw new Error('Invalid migration version');
        let draft = copyJson(data);
        for (let v = fromVersion; v < pkg.version; v++) {
            const step = pkg.migrations.get(v);
            if (!step) throw new Error('Missing migration for version ' + v);
            draft = copyJson(step(draft));
        }
        return draft;
    }
    function seedOwner(scope, owner) {
        if (!packages.has(owner)) throw new Error('Unknown schema owner');
        const full = seed(scope);
        const result = {};
        for (const rule of rules) {
            if (rule.scope !== scope || rule.owner !== owner || rule.keys.includes('*')) continue;
            const value = get(full, rule.keys);
            if (value !== undefined) put(result, rule.keys, copyJson(value));
            else if (rule.keys.length > 1) {
                const parent = rule.keys.slice(0, -1);
                if (get(result, parent) === undefined) put(result, parent, {});
            }
        }
        return result;
    }

    return {
        register, checkWrite, validate, describe, migrate, seedOwner,
        owners: () => [...packages.keys()],
        seed: scope => seed(scope),
        derive: (scope, state) => derive(scope, state),
    };
}
