import { copyJson, normalizeCommands, pointer } from '../schema/paths.js';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function json(text) {
    const value = text.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i, '$1');
    return copyJson(JSON.parse(value));
}

function projectObject(value, keys = [], out = []) {
    if (!record(value)) throw new TypeError('Expected structured object');
    for (const [key, node] of Object.entries(value)) {
        const path = [...keys, key];
        if (record(node) && Object.keys(node).length) projectObject(node, path, out);
        else out.push({ op: 'set', path: pointer(path), value: node });
    }
    return out;
}

function commandData(value) {
    const envelope = ['op', 'set', 'delta', 'insert', 'unset'].some(key => Object.hasOwn(value ?? {}, key));
    return Array.isArray(value) || envelope ? normalizeCommands(value) : projectObject(value);
}

function snapshot(raw) {
    if (raw.startsWith('{')) return json(raw);
    // Legacy section tags are observations. Decode structured section bodies
    // without running the v1 reducer or interpreting its domain-specific commands.
    const sections = {};
    const matches = raw.matchAll(/<state:([a-z_][a-z0-9_]*)\s*>([\s\S]*?)<\/state:\1\s*>/gi);
    for (const [, name, body] of matches) {
        const key = name.toLowerCase();
        if (key === 'vent' || Object.hasOwn(sections, key)) continue;
        const clean = body.trim();
        if (/^[{[]/.test(clean)) {
            try { Object.defineProperty(sections, key, { value: json(clean), enumerable: true }); }
            catch { /* A malformed section supplies no commands. */ }
            continue;
        }
        const pairs = clean.split(/\r?\n/).map(line => /^\s*([^:<>\r\n]+):\s*(.+?)\s*$/.exec(line)).filter(Boolean);
        if (pairs.length) Object.defineProperty(sections, key, {
            value: Object.fromEntries(pairs.map(([, k, v]) => [k.trim(), v])), enumerable: true,
        });
    }
    return copyJson(sections);
}

export function inlineSnapshotAdapter(envelope) {
    return envelope.inlineSnapshot ? projectObject(snapshot(envelope.inlineSnapshot.raw)) : [];
}

export function inlineLpeAdapter(envelope) {
    const commands = [];
    for (const { name, value } of envelope.lpeTail?.receipt ?? []) {
        if (['delta', 'lpe_delta', 'jsonpatch', 'update'].includes(name)) commands.push(...commandData(json(value)));
        if (name === 'tracker_propose') {
            // A proposal is a candidate for a declared queue, not a tracker creation.
            commands.push({ op: 'add', path: '/tracker_proposals/-', value });
        }
    }
    return commands;
}

export function inlineMvuAdapter(envelope, { enableMvu } = {}) {
    if (!enableMvu) return [];
    return envelope.updateVariable.flatMap(({ patches }) =>
        patches.filter(patch => patch.commands !== null).flatMap(patch => normalizeCommands(patch.commands)));
}

export function clerkAdapter(observation) {
    if (typeof observation === 'string' && observation.length > 65536) throw new RangeError('Worker observation exceeds limit');
    return commandData(typeof observation === 'string' ? json(observation) : copyJson(observation));
}

export const builtinAdapters = Object.freeze({
    inline_snapshot: inlineSnapshotAdapter,
    inline_lpe: inlineLpeAdapter,
    inline_mvu: inlineMvuAdapter,
    clerk: clerkAdapter,
    user_action: observation => normalizeCommands(observation),
});
