import { segments, pointer, get, copyJson } from '../schema/paths.js';
import { scopes } from '../runtime/scopes.js';
import { freezeData } from '../packages/manifest.js';
import { estimateTokens } from './activation.js';

const VALID_SCOPES = new Set([...scopes, 'resolved']);
const ROLE_ORDER = new Map([['system', 0], ['user', 1], ['assistant', 2]]);
const SLOT_NAMES = Object.freeze([
    'before_char',
    'after_char',
    'before_an',
    'after_an',
    'at_depth',
    'before_em',
    'after_em',
    'outlet',
]);

function compareStrings(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function deepEqual(a, b) {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
        return false;
    }
    if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

function normalizeAuthorizedSet(authorizedPaths) {
    if (!authorizedPaths) return null;
    const out = new Set();
    for (const item of authorizedPaths) {
        out.add(pointer(item));
    }
    return out;
}

function isPathAuthorized(keys, authSet) {
    if (!authSet || !authSet.size) return false;
    for (let len = keys.length; len >= 1; len--) {
        if (authSet.has(pointer(keys.slice(0, len)))) return true;
    }
    return false;
}

export function isHiddenPath(pathOrKeys, { registry, scope = 'resolved', allowHidden = false, authorizedPaths = null, _authSet = null } = {}) {
    if (allowHidden === true) return false;
    const keys = Array.isArray(pathOrKeys) ? pathOrKeys : segments(pathOrKeys);
    if (!keys.length) return false;
    const authSet = _authSet ?? normalizeAuthorizedSet(authorizedPaths);
    if (isPathAuthorized(keys, authSet)) return false;
    if (keys.some(k => k.startsWith('_'))) return true;
    if (registry?.describe) {
        for (let len = 1; len <= keys.length; len++) {
            const candidates = scope === 'resolved' ? scopes : [scope];
            if (candidates.some(candidate => {
                const rule = registry.describe(keys.slice(0, len), candidate);
                return rule?.hidden === true || rule?.internal === true;
            })) return true;
        }
    }
    return false;
}

export function filterVisibleState(value, { pathPrefix = [], registry, scope = 'resolved', allowHidden = false, authorizedPaths = null, _authSet = null } = {}) {
    const authSet = _authSet ?? normalizeAuthorizedSet(authorizedPaths);
    const opts = { registry, scope, allowHidden, _authSet: authSet };

    function walk(node, keys) {
        if (isHiddenPath(keys, opts)) return undefined;
        if (node === null || typeof node !== 'object') return node;
        if (Array.isArray(node)) {
            return node.map((item, idx) => walk(item, [...keys, String(idx)]) ?? null);
        }
        const out = {};
        for (const key of Object.keys(node).sort(compareStrings)) {
            const nextKeys = [...keys, key];
            if (isHiddenPath(nextKeys, opts)) continue;
            out[key] = walk(node[key], nextKeys);
        }
        return out;
    }

    const detached = value === undefined ? undefined : copyJson(value);
    return freezeData(walk(detached, [...pathPrefix]));
}

function copyFallback(fallback) {
    return fallback === undefined ? undefined : freezeData(copyJson(fallback));
}

function mergePlainDefaults(target, source) {
    for (const [k, v] of Object.entries(source)) {
        if (!Object.hasOwn(target, k)) {
            target[k] = copyJson(v);
        } else if (isPlainRecord(v) && isPlainRecord(target[k])) {
            mergePlainDefaults(target[k], v);
        }
    }
}

function readFromScopeMap(scopeMap, scope, keys) {
    if (scope !== 'resolved' || Object.hasOwn(scopeMap, 'resolved')) {
        return get(scopeMap[scope], keys);
    }
    let resolved;
    for (const candidate of scopes) {
        const value = get(scopeMap[candidate], keys);
        if (value === undefined) continue;
        if (resolved === undefined) {
            if (!isPlainRecord(value)) return copyJson(value);
            resolved = copyJson(value);
        } else if (isPlainRecord(value)) {
            mergePlainDefaults(resolved, value);
        }
    }
    return resolved;
}

export function getScopeVar(source, scope, path = '', fallback = undefined, options = {}) {
    if (!VALID_SCOPES.has(scope)) throw new Error('Unknown state scope: ' + scope);
    const keys = segments(path);
    const authSet = normalizeAuthorizedSet(options.authorizedPaths);
    const hiddenOpts = { scope, registry: options.registry, allowHidden: options.allowHidden, _authSet: authSet };
    if (keys.length && isHiddenPath(keys, hiddenOpts)) {
        return copyFallback(fallback);
    }
    let value;
    if (typeof source === 'function') {
        value = source(scope, pointer(keys));
    } else if (isPlainRecord(source)) {
        value = readFromScopeMap(source, scope, keys);
    } else {
        throw new TypeError('Expected scope reader function or scope map');
    }
    if (value === undefined) return copyFallback(fallback);
    return filterVisibleState(value, { ...hiddenOpts, pathPrefix: keys });
}

export function createScopeReader({ read, identity, registry } = {}) {
    if (typeof read !== 'function') throw new TypeError('Expected runtime read function');
    return freezeData({
        getScopeVar(scope, path = '', fallback = undefined, options = {}) {
            return getScopeVar(
                (targetScope, targetPath) => read(identity, targetScope, targetPath),
                scope,
                path,
                fallback,
                { registry, ...options },
            );
        },
        readVisible(scope = 'resolved', path = '', options = {}) {
            return getScopeVar(
                (targetScope, targetPath) => read(identity, targetScope, targetPath),
                scope,
                path,
                undefined,
                { registry, ...options },
            );
        },
    });
}

function bucketIdFor(identity, scope) {
    switch (scope) {
        case 'swipe': return JSON.stringify([scope, identity.chatId, identity.messageId, identity.swipeId]);
        case 'chat': return JSON.stringify([scope, identity.chatId]);
        case 'character': return JSON.stringify([scope, identity.characterId ?? '']);
        case 'global': return JSON.stringify([scope]);
        default: return JSON.stringify([scope]);
    }
}

function diffVisibleLeaves(scope, before, after, keys = [], out = []) {
    if (deepEqual(before, after)) return out;
    if (isPlainRecord(before) && isPlainRecord(after)) {
        const allKeys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort(compareStrings);
        for (const key of allKeys) {
            const hasBefore = Object.hasOwn(before, key);
            const hasAfter = Object.hasOwn(after, key);
            const nextKeys = [...keys, key];
            if (!hasBefore && hasAfter) {
                if (isPlainRecord(after[key]) && Object.keys(after[key]).length > 0) {
                    diffVisibleLeaves(scope, {}, after[key], nextKeys, out);
                } else {
                    out.push({ scope, path: pointer(nextKeys), op: 'added', after: after[key] });
                }
            } else if (hasBefore && !hasAfter) {
                if (isPlainRecord(before[key]) && Object.keys(before[key]).length > 0) {
                    diffVisibleLeaves(scope, before[key], {}, nextKeys, out);
                } else {
                    out.push({ scope, path: pointer(nextKeys), op: 'removed', before: before[key] });
                }
            } else {
                diffVisibleLeaves(scope, before[key], after[key], nextKeys, out);
            }
        }
        return out;
    }
    if (before === undefined) {
        out.push({ scope, path: pointer(keys), op: 'added', after });
    } else if (after === undefined) {
        out.push({ scope, path: pointer(keys), op: 'removed', before });
    } else {
        out.push({ scope, path: pointer(keys), op: 'changed', before, after });
    }
    return out;
}

export function summarizeJournalDiffs(journalEvents = [], {
    chatId,
    messageId,
    swipeId,
    registry,
    allowHidden = false,
    authorizedPaths = null,
    maxTurns = 16,
    maxChanges = 64,
} = {}) {
    if (!Array.isArray(journalEvents)) throw new TypeError('Expected journalEvents array');
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 0) throw new RangeError('Invalid maxTurns');
    if (!Number.isSafeInteger(maxChanges) || maxChanges < 0) throw new RangeError('Invalid maxChanges');

    const authSet = normalizeAuthorizedSet(authorizedPaths);
    const filterOpts = { registry, allowHidden, _authSet: authSet };
    const sortedEvents = [...journalEvents].sort((a, b) => a.sequence - b.sequence);
    const prevByBucket = new Map();
    const summaries = [];

    for (const event of sortedEvents) {
        if (!event || typeof event !== 'object' || !event.identity || !event.states) continue;
        const matchesFilter =
            (chatId === undefined || event.identity.chatId === chatId) &&
            (messageId === undefined || event.identity.messageId === messageId) &&
            (swipeId === undefined || event.identity.swipeId === swipeId);

        const changes = [];
        for (const scope of Object.keys(event.states).sort(compareStrings)) {
            const bucket = bucketIdFor(event.identity, scope);
            const prevVisible = prevByBucket.get(bucket);
            const nextVisible = filterVisibleState(event.states[scope], { ...filterOpts, scope });
            prevByBucket.set(bucket, nextVisible);
            if (!matchesFilter || event.type === 'open') continue;
            diffVisibleLeaves(scope, prevVisible ?? {}, nextVisible, [], changes);
        }

        if (matchesFilter && event.type !== 'open' && changes.length > 0) {
            summaries.push({
                sequence: event.sequence,
                revision: event.revision,
                kind: event.type,
                owner: event.owner ?? null,
                key: event.key ?? null,
                changes,
            });
        }
    }

    if (maxTurns === 0 || maxChanges === 0) return freezeData([]);

    const recentTurns = summaries.slice(-maxTurns);
    let remaining = maxChanges;
    const bounded = [];
    for (let i = recentTurns.length - 1; i >= 0 && remaining > 0; i--) {
        const turn = recentTurns[i];
        const sliced = turn.changes.length <= remaining
            ? turn.changes
            : turn.changes.slice(turn.changes.length - remaining);
        bounded.unshift({ ...turn, changes: sliced });
        remaining -= sliced.length;
    }

    return freezeData(bounded);
}

export function formatJournalDiffs(summaries = [], { maxLines = 40 } = {}) {
    if (!Array.isArray(summaries)) throw new TypeError('Expected summaries array');
    if (!Number.isSafeInteger(maxLines) || maxLines < 0) throw new RangeError('Invalid maxLines');
    if (maxLines === 0) return '';

    const lines = [];
    for (const turn of summaries) {
        for (const change of turn.changes ?? []) {
            if (change.op === 'added') {
                lines.push(`[rev ${turn.revision}][${change.scope}] ${change.path}: + ${JSON.stringify(change.after)}`);
            } else if (change.op === 'removed') {
                lines.push(`[rev ${turn.revision}][${change.scope}] ${change.path}: - ${JSON.stringify(change.before)}`);
            } else {
                lines.push(`[rev ${turn.revision}][${change.scope}] ${change.path}: ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`);
            }
        }
    }
    return lines.slice(-maxLines).join('\n');
}

function formatYamlKey(key) {
    if (key && /^[\p{L}\p{N}_-]+$/u.test(key)) return key;
    return JSON.stringify(key);
}

function formatYamlScalar(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return String(value);
    if (typeof value === 'string') {
        if (!value || /^\s|\s$/.test(value) || /^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(value) ||
            /[:#{}[\]"'\\\r\n\t]|^- /.test(value)) {
            return JSON.stringify(value);
        }
        return value;
    }
    return JSON.stringify(value);
}

function renderYaml(value, depth, indentSize) {
    const pad = ' '.repeat(depth * indentSize);
    if (value === null || typeof value !== 'object') return formatYamlScalar(value);
    if (Array.isArray(value)) {
        if (!value.length) return '[]';
        return value.map(item => {
            if (item && typeof item === 'object') {
                if (Array.isArray(item) && !item.length) return `${pad}- []`;
                if (!Array.isArray(item) && !Object.keys(item).length) return `${pad}- {}`;
                const nested = renderYaml(item, depth + 1, indentSize);
                return `${pad}-\n${nested}`;
            }
            return `${pad}- ${formatYamlScalar(item)}`;
        }).join('\n');
    }
    const keys = Object.keys(value);
    if (!keys.length) return '{}';
    return keys.map(key => {
        const child = value[key];
        const label = formatYamlKey(key);
        if (child && typeof child === 'object') {
            if (Array.isArray(child) && !child.length) return `${pad}${label}: []`;
            if (!Array.isArray(child) && !Object.keys(child).length) return `${pad}${label}: {}`;
            return `${pad}${label}:\n${renderYaml(child, depth + 1, indentSize)}`;
        }
        return `${pad}${label}: ${formatYamlScalar(child)}`;
    }).join('\n');
}

function truncateChars(text, maxChars) {
    if (!Number.isFinite(maxChars) || text.length <= maxChars) return text;
    if (maxChars <= 0) return '';
    if (maxChars <= 3) return text.slice(0, maxChars);
    return text.slice(0, maxChars - 3) + '...';
}

export function formatVisibleState(state, {
    format = 'yaml',
    indent = 2,
    maxChars = Infinity,
    registry,
    allowHidden = false,
    authorizedPaths = null,
} = {}) {
    if (!['yaml', 'json'].includes(format)) throw new TypeError('Unsupported state format: ' + format);
    if (!Number.isSafeInteger(indent) || indent < 0 || indent > 8) throw new RangeError('Invalid indent');
    const visible = state === undefined
        ? {}
        : filterVisibleState(state, { registry, allowHidden, authorizedPaths });
    const rendered = format === 'json'
        ? JSON.stringify(visible, null, indent)
        : renderYaml(visible, 0, indent);
    return truncateChars(rendered, maxChars);
}

export function projectPrompt({
    entries = [],
    visibleState = undefined,
    stateFormat = 'yaml',
    stateLabel = 'STATE',
    diffSummaries = [],
    diffLabel = 'RECENT CHANGES',
    registry,
    allowHidden = false,
    authorizedPaths = null,
    maxChars = Infinity,
    maxTokens = Infinity,
    tokenCounter = estimateTokens,
} = {}) {
    if (!Array.isArray(entries)) throw new TypeError('Expected lore entries array');
    if (typeof tokenCounter !== 'function') throw new TypeError('Expected tokenCounter function');

    const orderedEntries = [...entries].sort((a, b) =>
        ((a.position ?? 0) - (b.position ?? 0)) ||
        ((a.position ?? 0) === 4 ? (b.depth ?? 4) - (a.depth ?? 4) : 0) ||
        ((ROLE_ORDER.get(a.role) ?? 0) - (ROLE_ORDER.get(b.role) ?? 0)) ||
        ((a.order ?? 100) - (b.order ?? 100)) ||
        ((a.sourceIndex ?? 0) - (b.sourceIndex ?? 0)),
    );

    const candidateBlocks = [];
    for (const entry of orderedEntries) {
        const position = entry.position ?? 0;
        candidateBlocks.push({
            kind: 'lore',
            id: String(entry.id ?? entry.uid ?? candidateBlocks.length),
            position,
            slot: SLOT_NAMES[position] ?? 'before_char',
            depth: entry.depth ?? 4,
            role: entry.role ?? 'system',
            content: String(entry.content ?? ''),
            ignoreBudget: Boolean(entry.ignoreBudget),
        });
    }

    const rawStateText = visibleState !== undefined
        ? formatVisibleState(visibleState, { format: stateFormat, registry, allowHidden, authorizedPaths })
        : '';
    if (rawStateText) {
        candidateBlocks.push({
            kind: 'state',
            id: '__state__',
            position: null,
            slot: 'state',
            depth: null,
            role: 'system',
            content: stateLabel ? `[${stateLabel}]\n${rawStateText}` : rawStateText,
            ignoreBudget: false,
        });
    }

    const rawDiffText = Array.isArray(diffSummaries) && diffSummaries.length
        ? formatJournalDiffs(diffSummaries)
        : '';
    if (rawDiffText) {
        candidateBlocks.push({
            kind: 'diffs',
            id: '__diffs__',
            position: null,
            slot: 'diffs',
            depth: null,
            role: 'system',
            content: diffLabel ? `[${diffLabel}]\n${rawDiffText}` : rawDiffText,
            ignoreBudget: false,
        });
    }

    const slots = Object.fromEntries(SLOT_NAMES.map(name => [name, []]));
    const admittedBlocks = [];
    const truncated = [];
    let usedChars = 0;
    let usedTokens = 0;
    let stateText = '';
    let diffText = '';

    for (const block of candidateBlocks) {
        const separatorChars = admittedBlocks.length > 0 ? 2 : 0;
        const blockChars = block.content.length + separatorChars;
        const blockTokens = tokenCounter(block.content);
        const fits = block.ignoreBudget || (usedChars + blockChars <= maxChars && usedTokens + blockTokens <= maxTokens);
        if (!fits) {
            truncated.push({ kind: block.kind, id: block.id, chars: block.content.length, tokens: blockTokens });
            continue;
        }
        usedChars += blockChars;
        usedTokens += blockTokens;
        admittedBlocks.push({
            kind: block.kind,
            id: block.id,
            slot: block.slot,
            position: block.position,
            depth: block.depth,
            role: block.role,
            content: block.content,
        });
        if (block.kind === 'lore') {
            slots[block.slot].push(block.content);
        } else if (block.kind === 'state') {
            stateText = rawStateText;
        } else if (block.kind === 'diffs') {
            diffText = rawDiffText;
        }
    }

    const text = admittedBlocks.map(b => b.content).join('\n\n');
    return freezeData({
        blocks: admittedBlocks,
        slots,
        stateText,
        diffText,
        text,
        budget: {
            maxTokens,
            usedTokens,
            maxChars,
            usedChars,
            truncatedCount: truncated.length,
        },
        truncated,
    });
}
