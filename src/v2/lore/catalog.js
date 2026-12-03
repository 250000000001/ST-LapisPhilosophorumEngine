import { get, copyJson } from '../schema/paths.js';
import { freezeData } from '../packages/manifest.js';

export const POSITION = Object.freeze({
    BEFORE_CHAR: 0,
    AFTER_CHAR: 1,
    BEFORE_AN: 2,
    AFTER_AN: 3,
    AT_DEPTH: 4,
    BEFORE_EM: 5,
    AFTER_EM: 6,
    OUTLET: 7,
});

export const SELECTIVE_LOGIC = Object.freeze({
    AND_ANY: 0,
    NOT_ALL: 1,
    NOT_ANY: 2,
    AND_ALL: 3,
});

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const POSITION_BY_NAME = new Map([
    ['before_char', 0],
    ['after_char', 1],
    ['before_an', 2],
    ['after_an', 3],
    ['at_depth', 4],
    ['before_em', 5],
    ['after_em', 6],
    ['outlet', 7],
]);
const ROLE_BY_CODE = new Map([[0, 'system'], [1, 'user'], [2, 'assistant']]);
const VALID_ROLES = new Set(['system', 'user', 'assistant']);
const ALLOWED_SET_FIELDS = new Set([
    'comment', 'content', 'enabled', 'disable', 'constant', 'position', 'depth', 'role',
    'order', 'insertion_order', 'priority', 'key', 'keys', 'keysecondary', 'secondary_keys',
    'selective', 'selectiveLogic', 'selective_logic', 'scanDepth', 'scan_depth',
    'caseSensitive', 'case_sensitive', 'matchWholeWords', 'match_whole_words',
    'sticky', 'cooldown', 'delay', 'probability', 'useProbability', 'use_probability',
    'vectorized', 'preventRecursion', 'prevent_recursion', 'excludeRecursion', 'exclude_recursion',
    'group', 'groupOverride', 'group_override', 'groupWeight', 'group_weight',
    'ignoreBudget', 'ignore_budget', 'tags',
]);

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function compareStrings(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function normalizePosition(value) {
    if (value === undefined) return POSITION.BEFORE_CHAR;
    if (typeof value === 'string') {
        const mapped = POSITION_BY_NAME.get(value.trim().toLowerCase());
        if (mapped !== undefined) return mapped;
        if (/^[0-7]$/.test(value.trim())) return Number(value.trim());
    }
    if (Number.isInteger(value) && value >= 0 && value <= 7) return value;
    throw new RangeError('Invalid lore entry position: ' + value);
}

function normalizeRole(value) {
    if (value === undefined || value === null) return 'system';
    if (ROLE_BY_CODE.has(value)) return ROLE_BY_CODE.get(value);
    if (typeof value === 'string') {
        const lower = value.trim().toLowerCase();
        if (VALID_ROLES.has(lower)) return lower;
    }
    throw new TypeError('Invalid lore entry role: ' + value);
}

function normalizeStringList(value) {
    const items = Array.isArray(value) ? value
        : typeof value === 'string' ? value.split(',')
        : value === undefined || value === null ? []
        : (() => { throw new TypeError('Expected keyword or tag list'); })();
    const out = [];
    for (const item of items) {
        if (typeof item !== 'string') throw new TypeError('Expected string item in list');
        const trimmed = item.trim();
        if (trimmed) out.push(trimmed);
    }
    return out;
}

function normalizeNullableBoolean(value, label) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'boolean') throw new TypeError('Expected boolean or null for ' + label);
    return value;
}

function normalizeNonNegativeInt(value, fallback, label) {
    const num = value === undefined || value === null ? fallback : value;
    if (!Number.isSafeInteger(num) || num < 0) throw new RangeError('Invalid ' + label);
    return num;
}

function normalizeNullableNonNegativeInt(value, label) {
    if (value === undefined || value === null) return null;
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid ' + label);
    return value;
}

function normalizeEntry(raw, sourceIndex, fallbackId) {
    if (!isPlainRecord(raw)) throw new TypeError('Expected lore entry object');
    const rawId = raw.uid ?? raw.id ?? fallbackId ?? sourceIndex;
    const id = String(rawId).trim();
    if (!id || FORBIDDEN_IDS.has(id)) throw new TypeError('Invalid lore entry id');
    const uid = (typeof rawId === 'string' || (typeof rawId === 'number' && Number.isFinite(rawId))) ? rawId : id;

    const key = normalizeStringList(raw.key ?? raw.keys);
    const keysecondary = normalizeStringList(raw.keysecondary ?? raw.secondary_keys);
    const selectiveLogic = raw.selectiveLogic ?? raw.selective_logic ?? SELECTIVE_LOGIC.AND_ANY;
    if (!Number.isInteger(selectiveLogic) || selectiveLogic < 0 || selectiveLogic > 3) {
        throw new RangeError('Invalid selectiveLogic: ' + selectiveLogic);
    }
    const order = raw.order ?? raw.insertion_order ?? 100;
    if (typeof order !== 'number' || !Number.isFinite(order)) throw new RangeError('Invalid lore entry order');
    const priority = raw.priority ?? order;
    if (typeof priority !== 'number' || !Number.isFinite(priority)) throw new RangeError('Invalid lore entry priority');
    const probability = raw.probability ?? 100;
    if (typeof probability !== 'number' || !Number.isFinite(probability) || probability < 0 || probability > 100) {
        throw new RangeError('Invalid lore entry probability');
    }
    const groupWeight = raw.groupWeight ?? raw.group_weight ?? 100;
    if (typeof groupWeight !== 'number' || !Number.isFinite(groupWeight) || groupWeight <= 0) {
        throw new RangeError('Invalid lore entry groupWeight');
    }
    const enabled = raw.enabled !== undefined
        ? Boolean(raw.enabled)
        : (raw.disable !== undefined ? !raw.disable : true);

    return {
        id,
        uid,
        sourceIndex,
        comment: String(raw.comment ?? raw.name ?? ''),
        content: String(raw.content ?? ''),
        enabled,
        constant: Boolean(raw.constant ?? false),
        position: normalizePosition(raw.position),
        depth: normalizeNonNegativeInt(raw.depth, 4, 'depth'),
        role: normalizeRole(raw.role),
        order,
        priority,
        key,
        keysecondary,
        selective: raw.selective !== undefined ? Boolean(raw.selective) : keysecondary.length > 0,
        selectiveLogic,
        scanDepth: normalizeNullableNonNegativeInt(raw.scanDepth ?? raw.scan_depth, 'scanDepth'),
        caseSensitive: normalizeNullableBoolean(raw.caseSensitive ?? raw.case_sensitive, 'caseSensitive'),
        matchWholeWords: normalizeNullableBoolean(raw.matchWholeWords ?? raw.match_whole_words, 'matchWholeWords'),
        sticky: normalizeNonNegativeInt(raw.sticky, 0, 'sticky'),
        cooldown: normalizeNonNegativeInt(raw.cooldown, 0, 'cooldown'),
        delay: normalizeNonNegativeInt(raw.delay, 0, 'delay'),
        probability,
        useProbability: raw.useProbability !== undefined
            ? Boolean(raw.useProbability)
            : (raw.use_probability !== undefined ? Boolean(raw.use_probability) : true),
        vectorized: Boolean(raw.vectorized ?? false),
        preventRecursion: Boolean(raw.preventRecursion ?? raw.prevent_recursion ?? false),
        excludeRecursion: Boolean(raw.excludeRecursion ?? raw.exclude_recursion ?? false),
        group: String(raw.group ?? '').trim(),
        groupOverride: Boolean(raw.groupOverride ?? raw.group_override ?? false),
        groupWeight,
        ignoreBudget: Boolean(raw.ignoreBudget ?? raw.ignore_budget ?? false),
        tags: [...new Set(normalizeStringList(raw.tags))],
    };
}

function extractRawEntries(rawInput) {
    if (Array.isArray(rawInput)) return rawInput.map((entry, idx) => ({ raw: entry, fallbackId: idx }));
    if (isPlainRecord(rawInput)) {
        if (Array.isArray(rawInput.entries)) {
            return rawInput.entries.map((entry, idx) => ({ raw: entry, fallbackId: idx }));
        }
        if (isPlainRecord(rawInput.entries)) {
            return Object.entries(rawInput.entries).map(([key, entry]) => ({ raw: entry, fallbackId: key }));
        }
    }
    throw new TypeError('Expected lorebook array or { entries } container');
}

export function createCatalog(id, rawInput) {
    if (typeof id !== 'string' || !id.trim() || id.length > 128) {
        throw new TypeError('Invalid lore catalog id');
    }
    const items = extractRawEntries(rawInput);
    const seenIds = new Set();
    const entries = [];
    const byId = {};

    for (let i = 0; i < items.length; i++) {
        const { raw, fallbackId } = items[i];
        const entry = normalizeEntry(raw, i, fallbackId);
        if (seenIds.has(entry.id)) throw new Error('Duplicate lore entry id: ' + entry.id);
        seenIds.add(entry.id);
        entries.push(entry);
        byId[entry.id] = entry;
    }

    return freezeData({
        id: id.trim(),
        entries,
        byId,
        count: entries.length,
    });
}

function deepEqual(a, b) {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
        return false;
    }
    if (Array.isArray(a)) {
        return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
    }
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

export function evaluatePredicate(predicate, readState, depth = 0) {
    if (depth > 16) throw new Error('Predicate depth exceeds limit');
    if (typeof predicate === 'boolean') return predicate;
    if (!isPlainRecord(predicate)) throw new TypeError('Expected predicate object');

    if (Array.isArray(predicate.all)) {
        return predicate.all.every(child => evaluatePredicate(child, readState, depth + 1));
    }
    if (Array.isArray(predicate.any)) {
        return predicate.any.some(child => evaluatePredicate(child, readState, depth + 1));
    }
    if (predicate.not !== undefined) {
        return !evaluatePredicate(predicate.not, readState, depth + 1);
    }
    if (predicate.op === 'and' && Array.isArray(predicate.conditions)) {
        return predicate.conditions.every(child => evaluatePredicate(child, readState, depth + 1));
    }
    if (predicate.op === 'or' && Array.isArray(predicate.conditions)) {
        return predicate.conditions.some(child => evaluatePredicate(child, readState, depth + 1));
    }
    if (predicate.op === 'not' && predicate.condition !== undefined) {
        return !evaluatePredicate(predicate.condition, readState, depth + 1);
    }

    const scope = predicate.scope ?? 'resolved';
    const path = predicate.path ?? '';
    const op = predicate.op ?? 'truthy';
    const expected = predicate.value;
    const actual = typeof readState === 'function'
        ? readState(scope, path)
        : (readState && typeof readState === 'object' ? get(readState, path) : undefined);

    switch (op) {
        case 'truthy': return Boolean(actual);
        case 'falsy': return !actual;
        case 'exists': return actual !== undefined;
        case 'absent': return actual === undefined;
        case 'eq': return deepEqual(actual, expected);
        case 'neq': return !deepEqual(actual, expected);
        case 'gt': return typeof actual === 'number' && typeof expected === 'number' && actual > expected;
        case 'gte': return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
        case 'lt': return typeof actual === 'number' && typeof expected === 'number' && actual < expected;
        case 'lte': return typeof actual === 'number' && typeof expected === 'number' && actual <= expected;
        case 'in': return Array.isArray(expected) && expected.some(item => deepEqual(actual, item));
        case 'notIn': return Array.isArray(expected) && !expected.some(item => deepEqual(actual, item));
        case 'includes':
            return (Array.isArray(actual) && actual.some(item => deepEqual(item, expected))) ||
                (typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected));
        default:
            throw new Error('Unsupported predicate operator: ' + op);
    }
}

function matchesTarget(entry, target) {
    if (!isPlainRecord(target)) throw new TypeError('Expected overlay target object');
    if (target.all === true) return true;
    if (target.id !== undefined && entry.id !== String(target.id)) return false;
    if (Array.isArray(target.ids) && !target.ids.map(String).includes(entry.id)) return false;
    if (target.tag !== undefined && !entry.tags.includes(String(target.tag))) return false;
    if (target.group !== undefined && entry.group !== String(target.group)) return false;
    return target.id !== undefined || Array.isArray(target.ids) || target.tag !== undefined || target.group !== undefined;
}

const ALIAS_TO_CANONICAL = new Map([
    ['disable', 'enabled'],
    ['insertion_order', 'order'],
    ['keys', 'key'],
    ['secondary_keys', 'keysecondary'],
    ['selective_logic', 'selectiveLogic'],
    ['scan_depth', 'scanDepth'],
    ['case_sensitive', 'caseSensitive'],
    ['match_whole_words', 'matchWholeWords'],
    ['use_probability', 'useProbability'],
    ['prevent_recursion', 'preventRecursion'],
    ['exclude_recursion', 'excludeRecursion'],
    ['group_override', 'groupOverride'],
    ['group_weight', 'groupWeight'],
    ['ignore_budget', 'ignoreBudget'],
]);

function sanitizeSetPatch(patch) {
    if (!isPlainRecord(patch)) throw new TypeError('Expected overlay set patch object');
    const safe = {};
    for (const [k, v] of Object.entries(patch)) {
        if (!ALLOWED_SET_FIELDS.has(k)) throw new Error('Unsupported lore overlay field: ' + k);
        safe[k] = copyJson(v);
    }
    return safe;
}

function mergePatch(entry, patch) {
    const merged = { ...entry, ...patch };
    for (const [alias, canonical] of ALIAS_TO_CANONICAL) {
        if (Object.hasOwn(patch, alias) && !Object.hasOwn(patch, canonical)) {
            delete merged[canonical];
        }
    }
    if (patch.order !== undefined && patch.priority === undefined && entry.priority === entry.order) {
        merged.priority = patch.order;
    }
    return normalizeEntry(merged, entry.sourceIndex, entry.id);
}

export function applyOverlays(catalog, overlays = [], { readState, activeProfiles, activeOverlays } = {}) {
    if (!catalog || !Array.isArray(catalog.entries) || typeof catalog.id !== 'string') {
        throw new TypeError('Expected lore catalog');
    }
    if (!Array.isArray(overlays)) throw new TypeError('Expected overlays array');
    const detachedOverlays = copyJson(overlays);
    const profileSet = activeProfiles != null ? new Set(activeProfiles) : null;
    const overlaySet = activeOverlays != null ? new Set(activeOverlays) : null;

    const selected = [];
    const skippedOverlays = [];

    for (const overlay of detachedOverlays) {
        if (!isPlainRecord(overlay)) throw new TypeError('Expected overlay descriptor object');
        if (overlay.target !== undefined && overlay.target !== 'lore') continue;
        if (typeof overlay.id !== 'string' || !overlay.id.trim()) throw new TypeError('Invalid overlay id');
        if (overlay.profile !== undefined && profileSet && !profileSet.has(overlay.profile)) {
            skippedOverlays.push({ id: overlay.id, reason: 'inactive-profile' });
            continue;
        }
        if (overlaySet && !overlaySet.has(overlay.id)) {
            skippedOverlays.push({ id: overlay.id, reason: 'inactive-overlay' });
            continue;
        }
        selected.push(overlay);
    }

    const selectedIds = new Set();
    const selectedProfiles = new Set();
    const conflictGroups = new Set();
    for (const overlay of selected) {
        if (selectedIds.has(overlay.id)) throw new Error('Duplicate overlay id: ' + overlay.id);
        selectedIds.add(overlay.id);
        if (typeof overlay.profile === 'string' && overlay.profile) selectedProfiles.add(overlay.profile);
        if (typeof overlay.conflictGroup === 'string' && overlay.conflictGroup) {
            if (conflictGroups.has(overlay.conflictGroup)) {
                throw new Error('Overlay conflict group: ' + overlay.conflictGroup);
            }
            conflictGroups.add(overlay.conflictGroup);
        }
    }

    for (const overlay of selected) {
        for (const conflict of overlay.conflicts ?? []) {
            if (conflict !== overlay.id && (selectedIds.has(conflict) || selectedProfiles.has(conflict))) {
                throw new Error('Overlay conflict: ' + conflict);
            }
        }
        for (const req of overlay.requires ?? []) {
            if (!selectedIds.has(req) && !selectedProfiles.has(req)) {
                throw new Error('Unsatisfied overlay dependency: ' + req);
            }
        }
    }

    selected.sort((a, b) =>
        ((a.priority ?? 0) - (b.priority ?? 0)) ||
        compareStrings(String(a.owner ?? ''), String(b.owner ?? '')) ||
        compareStrings(a.id, b.id),
    );

    const working = catalog.entries.map(entry => ({
        ...entry,
        key: [...entry.key],
        keysecondary: [...entry.keysecondary],
        tags: [...entry.tags],
    }));
    const indexById = new Map(working.map((entry, idx) => [entry.id, idx]));

    const appliedOverlays = [];
    const provenance = [];

    for (const overlay of selected) {
        if (overlay.when !== undefined && !evaluatePredicate(overlay.when, readState)) {
            skippedOverlays.push({ id: overlay.id, reason: 'predicate-false' });
            continue;
        }

        let mutations = 0;
        const applyToggleIds = (ids, enabled) => {
            if (!Array.isArray(ids)) return;
            for (const rawId of ids) {
                const idx = indexById.get(String(rawId));
                if (idx === undefined) continue;
                working[idx] = normalizeEntry({ ...working[idx], enabled }, working[idx].sourceIndex, working[idx].id);
                mutations++;
            }
        };
        const applyToggleTags = (tags, enabled) => {
            if (!Array.isArray(tags)) return;
            const wanted = new Set(tags.map(String));
            for (let i = 0; i < working.length; i++) {
                if (!working[i].tags.some(t => wanted.has(t))) continue;
                working[i] = normalizeEntry({ ...working[i], enabled }, working[i].sourceIndex, working[i].id);
                mutations++;
            }
        };

        applyToggleIds(overlay.enableIds, true);
        applyToggleIds(overlay.disableIds, false);
        applyToggleTags(overlay.enableTags, true);
        applyToggleTags(overlay.disableTags, false);

        for (const op of overlay.operations ?? []) {
            if (!isPlainRecord(op)) throw new TypeError('Expected overlay operation object');
            if (op.when !== undefined && !evaluatePredicate(op.when, readState)) continue;
            if (op.op === 'addEntry') {
                const candidate = normalizeEntry(op.entry, working.length);
                const existingIdx = indexById.get(candidate.id);
                if (existingIdx !== undefined) {
                    if (op.replace !== true) throw new Error('Duplicate overlay entry id: ' + candidate.id);
                    working[existingIdx] = normalizeEntry(op.entry, working[existingIdx].sourceIndex, candidate.id);
                } else {
                    indexById.set(candidate.id, working.length);
                    working.push(candidate);
                }
                mutations++;
                continue;
            }
            const patch = sanitizeSetPatch(op.set);
            for (let i = 0; i < working.length; i++) {
                if (!matchesTarget(working[i], op.target)) continue;
                working[i] = mergePatch(working[i], patch);
                mutations++;
            }
        }

        appliedOverlays.push(overlay.id);
        provenance.push({
            id: overlay.id,
            owner: overlay.owner ?? null,
            profile: overlay.profile ?? null,
            mutations,
        });
    }

    const byId = Object.fromEntries(working.map(entry => [entry.id, entry]));
    return freezeData({
        catalogId: catalog.id,
        entries: working,
        byId,
        appliedOverlays,
        skippedOverlays,
        provenance,
    });
}
