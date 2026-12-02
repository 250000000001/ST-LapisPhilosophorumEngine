import { createDice } from '../rules/dice.js';
import { freezeData } from '../packages/manifest.js';
import { assertSafeLoreRegex, MAX_LORE_REGEX_INPUT } from './displayPipeline.js';
import { SELECTIVE_LOGIC } from './catalog.js';

export function estimateTokens(text) {
    return Math.ceil(String(text ?? '').length / 4);
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchSingleKey(haystack, rawKey, { caseSensitive, matchWholeWords, warnings, entryId }) {
    if (typeof rawKey !== 'string' || !rawKey || rawKey.length > 512) return false;
    const regexMatch = /^\/([\s\S]+)\/([a-z]*)$/.exec(rawKey);
    if (regexMatch) {
        const [, pattern, rawFlags] = regexMatch;
        if (!/^[gimsuy]*$/.test(rawFlags)) {
            warnings.push({ entryId, key: rawKey, code: 'invalid-regex-flags' });
            return false;
        }
        const safeFlags = [...new Set(rawFlags.replace(/[gy]/g, '').split(''))].join('');
        try {
            assertSafeLoreRegex(pattern);
            return new RegExp(pattern, safeFlags).test(haystack.slice(-MAX_LORE_REGEX_INPUT));
        } catch {
            warnings.push({ entryId, key: rawKey, code: 'invalid-regex' });
            return false;
        }
    }
    if (!matchWholeWords) {
        return caseSensitive
            ? haystack.includes(rawKey)
            : haystack.toLowerCase().includes(rawKey.toLowerCase());
    }
    const prefix = /^[A-Za-z0-9_]/.test(rawKey) ? '(?<![A-Za-z0-9_])' : '';
    const suffix = /[A-Za-z0-9_]$/.test(rawKey) ? '(?![A-Za-z0-9_])' : '';
    return new RegExp(prefix + escapeRegExp(rawKey) + suffix, caseSensitive ? 'u' : 'iu').test(haystack);
}

function evaluateKeys(entry, primaryText, secondaryText, defaults, warnings) {
    if (!entry.key.length) return null;
    const opts = {
        caseSensitive: entry.caseSensitive ?? defaults.caseSensitive,
        matchWholeWords: entry.matchWholeWords ?? defaults.matchWholeWords,
        warnings,
        entryId: entry.id,
    };
    const matchedKeys = entry.key.filter(k => matchSingleKey(primaryText, k, opts));
    if (!matchedKeys.length) return null;

    let matchedSecondaryKeys = [];
    if (entry.selective && entry.keysecondary.length > 0) {
        matchedSecondaryKeys = entry.keysecondary.filter(k => matchSingleKey(secondaryText, k, opts));
        const matchedCount = matchedSecondaryKeys.length;
        const total = entry.keysecondary.length;
        let passed = false;
        switch (entry.selectiveLogic) {
            case SELECTIVE_LOGIC.AND_ANY: passed = matchedCount > 0; break;
            case SELECTIVE_LOGIC.NOT_ALL: passed = matchedCount < total; break;
            case SELECTIVE_LOGIC.NOT_ANY: passed = matchedCount === 0; break;
            case SELECTIVE_LOGIC.AND_ALL: passed = matchedCount === total; break;
            default: passed = false;
        }
        if (!passed) return null;
    }
    return { matchedKeys, matchedSecondaryKeys };
}

function normalizeMessages(messages) {
    if (!Array.isArray(messages)) throw new TypeError('Expected messages array');
    return messages.map(msg => {
        if (typeof msg === 'string') return msg;
        if (msg && typeof msg === 'object') return String(msg.content ?? msg.mes ?? '');
        throw new TypeError('Invalid message entry for lore scan');
    });
}

function normalizeVectorHits(vectorHits) {
    const map = new Map();
    if (!vectorHits) return map;
    for (const hit of vectorHits) {
        if (typeof hit === 'string') {
            map.set(hit, 1);
        } else if (hit && typeof hit === 'object') {
            const id = hit.entryId ?? hit.id ?? hit.uid;
            if (id !== undefined) map.set(String(id), Number.isFinite(hit.score) ? hit.score : 1);
        }
    }
    return map;
}

function resolveGroupWinner(groupName, members, chatId, branchRevision, turnIndex, swipeId) {
    const overrides = members.filter(m => m.entry.groupOverride);
    const pool = overrides.length ? overrides : members;
    if (overrides.length || pool.length === 1) {
        const sorted = [...pool].sort((a, b) =>
            (b.entry.priority - a.entry.priority) ||
            (b.entry.order - a.entry.order) ||
            (a.entry.sourceIndex - b.entry.sourceIndex),
        );
        return { winner: sorted[0], groupReceipt: null };
    }
    const ordered = [...pool].sort((a, b) => a.entry.sourceIndex - b.entry.sourceIndex);
    const weights = ordered.map(m => Math.max(1, Math.round(m.entry.groupWeight)));
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);
    const dice = createDice({
        chatId,
        branchRevision,
        ruleId: 'lore-group:' + groupName,
        sequence: turnIndex,
        swipeId,
    });
    const receipt = dice.roll(totalWeight, 'group');
    let cursor = 0;
    for (let i = 0; i < ordered.length; i++) {
        cursor += weights[i];
        if (receipt.value <= cursor) return { winner: ordered[i], groupReceipt: receipt };
    }
    return { winner: ordered[0], groupReceipt: receipt };
}

export function resolveActivation({
    entries = [],
    chatId,
    branchRevision,
    turnIndex,
    swipeId = '',
    messages = [],
    branchTriggerState = null,
    vectorHits = [],
    defaultScanDepth = 4,
    defaultCaseSensitive = false,
    defaultMatchWholeWords = false,
    maxRecursionDepth = 3,
    maxTokens = Infinity,
    maxChars = Infinity,
    tokenCounter = estimateTokens,
} = {}) {
    if (!Array.isArray(entries)) throw new TypeError('Expected lore entries array');
    if (typeof chatId !== 'string' || !chatId.trim()) throw new TypeError('Expected non-empty chatId');
    if (!Number.isSafeInteger(branchRevision) || branchRevision < 0) throw new RangeError('Invalid branchRevision');
    if (!Number.isSafeInteger(turnIndex) || turnIndex < 0) throw new RangeError('Invalid turnIndex');
    if (typeof swipeId !== 'string') throw new TypeError('Expected string swipeId');
    if (!Number.isSafeInteger(defaultScanDepth) || defaultScanDepth < 0) throw new RangeError('Invalid defaultScanDepth');
    if (!Number.isSafeInteger(maxRecursionDepth) || maxRecursionDepth < 0) throw new RangeError('Invalid maxRecursionDepth');
    if (typeof tokenCounter !== 'function') throw new TypeError('Expected tokenCounter function');

    const recursionLimit = Math.min(10, maxRecursionDepth);
    const messageTexts = normalizeMessages(messages);
    const vectorMap = normalizeVectorHits(vectorHits);
    const prevEntries = (branchTriggerState && typeof branchTriggerState.entries === 'object' && branchTriggerState.entries) || {};
    const defaults = { caseSensitive: Boolean(defaultCaseSensitive), matchWholeWords: Boolean(defaultMatchWholeWords) };

    const scanCache = new Map();
    const scanTextForDepth = depth => {
        if (depth === 0) return '';
        if (!scanCache.has(depth)) {
            scanCache.set(depth, messageTexts.slice(-depth).join('\n'));
        }
        return scanCache.get(depth);
    };

    const traceById = new Map();
    const candidates = new Map();
    const probabilityFailed = new Set();
    const warnings = [];

    function testProbability(entry) {
        if (!entry.useProbability || entry.probability >= 100) {
            return { passed: true, receipt: null };
        }
        if (entry.probability <= 0) {
            probabilityFailed.add(entry.id);
            return { passed: false, receipt: null };
        }
        const dice = createDice({
            chatId,
            branchRevision,
            ruleId: 'lore:' + entry.id,
            sequence: turnIndex,
            swipeId,
        });
        const receipt = dice.roll(10000, 'probability');
        const threshold = Math.round(entry.probability * 100);
        const passed = receipt.value <= threshold;
        if (!passed) probabilityFailed.add(entry.id);
        return { passed, receipt };
    }

    const recursionSeed = [];
    const eligiblePass0 = [];
    for (const entry of entries) {
        const prev = prevEntries[entry.id];
        if (!entry.enabled) {
            traceById.set(entry.id, { id: entry.id, comment: entry.comment, status: 'skipped', reason: 'disabled' });
            continue;
        }
        if (turnIndex < entry.delay) {
            traceById.set(entry.id, { id: entry.id, comment: entry.comment, status: 'skipped', reason: 'delayed' });
            continue;
        }
        if (prev && turnIndex <= prev.stickyUntilTurn) {
            const candidate = { entry, reason: 'sticky', pass: 0, matchedKeys: [], matchedSecondaryKeys: [], rollReceipt: null };
            candidates.set(entry.id, candidate);
            if (!entry.preventRecursion) recursionSeed.push(entry);
            traceById.set(entry.id, { id: entry.id, comment: entry.comment, status: 'candidate', reason: 'sticky', pass: 0 });
            continue;
        }
        if (prev && turnIndex <= prev.cooldownUntilTurn) {
            traceById.set(entry.id, {
                id: entry.id,
                comment: entry.comment,
                status: 'skipped',
                reason: 'cooldown',
                cooldownUntilTurn: prev.cooldownUntilTurn,
            });
            continue;
        }
        eligiblePass0.push(entry);
    }

    for (const entry of eligiblePass0) {
        const depth = entry.scanDepth ?? defaultScanDepth;
        const directText = scanTextForDepth(depth);
        let match = null;
        let reason = null;
        let vectorScore = null;

        if (entry.constant) {
            reason = 'constant';
        } else {
            const keyHit = evaluateKeys(entry, directText, directText, defaults, warnings);
            if (keyHit) {
                reason = 'keyword';
                match = keyHit;
            } else if (entry.vectorized && vectorMap.has(entry.id)) {
                reason = 'vector';
                vectorScore = vectorMap.get(entry.id);
            }
        }

        if (!reason) continue;
        const { passed, receipt } = testProbability(entry);
        if (!passed) {
            traceById.set(entry.id, {
                id: entry.id,
                comment: entry.comment,
                status: 'skipped',
                reason: 'probability',
                pass: 0,
                trigger: reason,
                ...(receipt ? { rollReceipt: receipt } : {}),
            });
            continue;
        }
        const candidate = {
            entry,
            reason,
            pass: 0,
            matchedKeys: match?.matchedKeys ?? [],
            matchedSecondaryKeys: match?.matchedSecondaryKeys ?? [],
            ...(vectorScore !== null ? { vectorScore } : {}),
            rollReceipt: receipt,
        };
        candidates.set(entry.id, candidate);
        if (!entry.preventRecursion) recursionSeed.push(entry);
        traceById.set(entry.id, {
            id: entry.id,
            comment: entry.comment,
            status: 'candidate',
            reason,
            pass: 0,
            matchedKeys: candidate.matchedKeys,
            matchedSecondaryKeys: candidate.matchedSecondaryKeys,
            ...(vectorScore !== null ? { vectorScore } : {}),
            ...(receipt ? { rollReceipt: receipt } : {}),
        });
    }

    let frontier = recursionSeed;
    const accumulatedRecursion = [];
    for (let pass = 1; pass <= recursionLimit && frontier.length > 0; pass++) {
        const newChunk = frontier.map(e => e.content).join('\n');
        accumulatedRecursion.push(newChunk);
        const totalRecursionText = accumulatedRecursion.join('\n');
        const nextFrontier = [];

        for (const entry of eligiblePass0) {
            if (candidates.has(entry.id) || probabilityFailed.has(entry.id) || entry.excludeRecursion) continue;
            const depth = entry.scanDepth ?? defaultScanDepth;
            const directText = scanTextForDepth(depth);
            const secondaryText = directText ? directText + '\n' + totalRecursionText : totalRecursionText;
            const keyHit = evaluateKeys(entry, newChunk, secondaryText, defaults, warnings);
            if (!keyHit) continue;

            const { passed, receipt } = testProbability(entry);
            if (!passed) {
                traceById.set(entry.id, {
                    id: entry.id,
                    comment: entry.comment,
                    status: 'skipped',
                    reason: 'probability',
                    pass,
                    trigger: 'recursion',
                    ...(receipt ? { rollReceipt: receipt } : {}),
                });
                continue;
            }
            const candidate = {
                entry,
                reason: 'recursion',
                pass,
                matchedKeys: keyHit.matchedKeys,
                matchedSecondaryKeys: keyHit.matchedSecondaryKeys,
                rollReceipt: receipt,
            };
            candidates.set(entry.id, candidate);
            if (!entry.preventRecursion) nextFrontier.push(entry);
            traceById.set(entry.id, {
                id: entry.id,
                comment: entry.comment,
                status: 'candidate',
                reason: 'recursion',
                pass,
                matchedKeys: candidate.matchedKeys,
                matchedSecondaryKeys: candidate.matchedSecondaryKeys,
                ...(receipt ? { rollReceipt: receipt } : {}),
            });
        }
        frontier = nextFrontier;
    }

    // Resolve inclusion groups
    const groups = new Map();
    const ungrouped = [];
    for (const candidate of candidates.values()) {
        if (!candidate.entry.group) {
            ungrouped.push(candidate);
        } else {
            let members = groups.get(candidate.entry.group);
            if (!members) groups.set(candidate.entry.group, members = []);
            members.push(candidate);
        }
    }

    const groupSurviving = [...ungrouped];
    for (const [groupName, members] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
        if (members.length === 1) {
            groupSurviving.push(members[0]);
            continue;
        }
        const { winner, groupReceipt } = resolveGroupWinner(groupName, members, chatId, branchRevision, turnIndex, swipeId);
        groupSurviving.push(winner);
        if (groupReceipt) {
            traceById.set(winner.entry.id, {
                ...traceById.get(winner.entry.id),
                groupWinner: groupName,
                groupReceipt,
            });
        }
        for (const member of members) {
            if (member === winner) continue;
            traceById.set(member.entry.id, {
                id: member.entry.id,
                comment: member.entry.comment,
                status: 'skipped',
                reason: 'group-excluded',
                group: groupName,
                winnerId: winner.entry.id,
            });
        }
    }

    // Budget truncation by priority DESC, order DESC, sourceIndex ASC
    groupSurviving.sort((a, b) =>
        (b.entry.priority - a.entry.priority) ||
        (b.entry.order - a.entry.order) ||
        (a.entry.sourceIndex - b.entry.sourceIndex),
    );

    let usedTokens = 0;
    let usedChars = 0;
    let truncatedCount = 0;
    const admitted = [];

    for (const candidate of groupSurviving) {
        const tokens = tokenCounter(candidate.entry.content);
        const chars = candidate.entry.content.length;
        const fits = candidate.entry.ignoreBudget || (usedTokens + tokens <= maxTokens && usedChars + chars <= maxChars);
        if (!fits) {
            truncatedCount++;
            traceById.set(candidate.entry.id, {
                ...traceById.get(candidate.entry.id),
                status: 'budgeted',
                reason: 'budget-exceeded',
                tokens,
                chars,
            });
            continue;
        }
        usedTokens += tokens;
        usedChars += chars;
        admitted.push(candidate);
        traceById.set(candidate.entry.id, {
            ...traceById.get(candidate.entry.id),
            status: 'active',
            tokens,
            chars,
        });
    }

    const nextEntriesState = {};
    for (const [id, state] of Object.entries(prevEntries)) {
        nextEntriesState[id] = { ...state };
    }
    for (const candidate of admitted) {
        const { entry, reason } = candidate;
        const prev = prevEntries[entry.id];
        if (reason === 'sticky' && prev) continue;
        nextEntriesState[entry.id] = {
            lastActivatedTurn: turnIndex,
            stickyUntilTurn: entry.sticky > 0 ? turnIndex + entry.sticky : -1,
            cooldownUntilTurn: entry.cooldown > 0 ? turnIndex + entry.sticky + entry.cooldown : -1,
            activations: (prev?.activations ?? 0) + 1,
        };
    }

    for (const entry of entries) {
        if (!traceById.has(entry.id)) {
            traceById.set(entry.id, { id: entry.id, comment: entry.comment, status: 'skipped', reason: 'unmatched' });
        }
    }

    admitted.sort((a, b) =>
        (a.entry.position - b.entry.position) ||
        (b.entry.depth - a.entry.depth) ||
        (a.entry.order - b.entry.order) ||
        (a.entry.sourceIndex - b.entry.sourceIndex),
    );

    const orderedTrace = entries.map(e => traceById.get(e.id));

    return freezeData({
        entries: admitted.map(c => c.entry),
        trace: orderedTrace,
        warnings,
        budget: {
            maxTokens,
            usedTokens,
            maxChars,
            usedChars,
            truncatedCount,
        },
        branchTriggerState: {
            chatId,
            swipeId,
            branchRevision,
            turnIndex,
            entries: nextEntriesState,
        },
    });
}
