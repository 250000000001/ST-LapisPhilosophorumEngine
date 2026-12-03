import { copyJson } from '../schema/paths.js';
import { freezeData } from '../packages/manifest.js';

export const INTERNAL_BLOCK_TAGS = Object.freeze(['UpdateVariable', 'update', 'lpe_tail', 'vexa_tail',
    'internal_states', 'lpe_receipt', 'vexa_receipt', 'state:vent', 'state:world', 'state:locations', 'state:entity_state',
    'lpe_choices', 'vexa_choices']);
export const DEFAULT_WIDGET_TAGS = Object.freeze(['lpe-widget', 'lpe_widget', 'widget-mount']);

const VALID_PASSES = new Set(['display', 'prompt']);
const VALID_ROLES = new Set(['user', 'assistant', 'system']);
const FORBIDDEN_ATTRS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compareStrings(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeStringArray(value, label) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
        throw new TypeError('Invalid ' + label);
    }
    return [...new Set(value.map(item => item.trim()))];
}

export const MAX_LORE_REGEX_INPUT = 8192;
const MAX_PIPELINE_CHARS = 262144;

export function assertSafeLoreRegex(pattern) {
    const groups = [{ repeats: 0, alternates: false }];
    let inClass = false;
    let lastGroup = null;
    let quantifier = false;
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '\\') {
            if (/[1-9k]/.test(pattern[i + 1] ?? '')) throw new Error('Unsafe lore regex backreference');
            i++;
        } else if (ch === '[' && !inClass) {
            inClass = true;
        } else if (ch === ']' && inClass) {
            inClass = false;
        } else if (inClass) {
            continue;
        } else if (ch === '(') {
            if (pattern[i + 1] === '?') {
                if (pattern[i + 2] !== ':') throw new Error('Unsafe lore regex group extension');
                i += 2;
            }
            groups.push({ repeats: 0, alternates: false });
        } else if (ch === ')' && groups.length > 1) {
            lastGroup = groups.pop();
            groups.at(-1).repeats += lastGroup.repeats;
            groups.at(-1).alternates ||= lastGroup.alternates;
            quantifier = false;
            continue;
        } else if (ch === '|') {
            groups.at(-1).alternates = true;
        } else if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
            if (ch === '?' && quantifier) continue;
            if (ch === '{') {
                const repeat = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
                if (!repeat) throw new Error('Unsafe lore regex repetition');
                if (Number(repeat[1]) > 256 || Number(repeat[2]) > 256) throw new Error('Unsafe lore regex repetition');
                i += repeat[0].length - 1;
            }
            if (lastGroup && (lastGroup.repeats || lastGroup.alternates)) {
                throw new Error('Unsafe lore regex nested or ambiguous repetition');
            }
            groups.at(-1).repeats++;
            lastGroup = null;
            quantifier = true;
            continue;
        }
        lastGroup = null;
        quantifier = false;
    }
    if (groups[0].repeats > (pattern.startsWith('^') ? 2 : 1)) {
        throw new Error('Unsafe lore regex repetition budget');
    }
}

function validateRule(rawRule, index) {
    if (!isPlainRecord(rawRule)) throw new TypeError('Expected rule object');
    const id = typeof rawRule.id === 'string' && rawRule.id.trim() ? rawRule.id.trim() : '';
    if (!id) throw new TypeError('Invalid rule id');

    const order = rawRule.order ?? index;
    if (typeof order !== 'number' || !Number.isFinite(order)) throw new RangeError('Invalid rule order');

    const passes = rawRule.passes === undefined ? ['display'] : normalizeStringArray(rawRule.passes, 'rule passes');
    if (!passes.length || passes.some(p => !VALID_PASSES.has(p))) {
        throw new TypeError('Invalid rule passes at ' + id);
    }

    const roles = rawRule.roles === undefined
        ? ['user', 'assistant', 'system']
        : normalizeStringArray(rawRule.roles, 'rule roles');
    if (!roles.length || roles.some(r => !VALID_ROLES.has(r))) {
        throw new TypeError('Invalid rule roles at ' + id);
    }

    const minDepth = rawRule.minDepth ?? 0;
    if (!Number.isSafeInteger(minDepth) || minDepth < 0) throw new RangeError('Invalid minDepth at ' + id);
    const maxDepth = rawRule.maxDepth ?? null;
    if (maxDepth !== null && (!Number.isSafeInteger(maxDepth) || maxDepth < minDepth)) {
        throw new RangeError('Invalid maxDepth at ' + id);
    }

    const pattern = rawRule.pattern;
    if (typeof pattern !== 'string' || pattern.length > 1024) throw new TypeError('Invalid regex pattern at ' + id);
    const flags = rawRule.flags ?? 'g';
    if (typeof flags !== 'string' || !/^[gimsu]*$/.test(flags) || new Set(flags).size !== flags.length) {
        throw new TypeError('Invalid regex flags at ' + id);
    }
    // Compile eagerly so invalid patterns fail profile registration atomically.
    assertSafeLoreRegex(pattern);
    new RegExp(pattern, flags);

    const replace = rawRule.replace ?? '';
    if (typeof replace !== 'string' || replace.length > 256 || /\$[`']/.test(replace)) throw new TypeError('Invalid replacement string at ' + id);

    return {
        id,
        order,
        enabled: rawRule.enabled !== undefined ? Boolean(rawRule.enabled) : true,
        passes,
        roles,
        minDepth,
        maxDepth,
        runOnEdit: Boolean(rawRule.runOnEdit ?? false),
        pattern,
        flags,
        replace,
    };
}

export function validateRuleProfile(input) {
    if (!isPlainRecord(input)) throw new TypeError('Expected rule profile object');
    const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : '';
    if (!id || id.length > 128) throw new TypeError('Invalid rule profile id');

    const priority = input.priority ?? 100;
    if (typeof priority !== 'number' || !Number.isFinite(priority)) throw new RangeError('Invalid rule profile priority');

    const rawRules = input.rules ?? [];
    if (!Array.isArray(rawRules) || rawRules.length > 256) throw new RangeError('Invalid rule profile rules list');

    const seenRuleIds = new Set();
    const rules = rawRules.map((rule, idx) => {
        const normalized = validateRule(rule, idx);
        if (seenRuleIds.has(normalized.id)) throw new Error('Duplicate rule id in profile: ' + normalized.id);
        seenRuleIds.add(normalized.id);
        return normalized;
    });

    return freezeData({
        id,
        owner: typeof input.owner === 'string' && input.owner.trim() ? input.owner.trim() : null,
        conflictGroup: typeof input.conflictGroup === 'string' ? input.conflictGroup.trim() : '',
        conflicts: normalizeStringArray(input.conflicts, 'profile conflicts'),
        requires: normalizeStringArray(input.requires, 'profile requires'),
        priority,
        rules,
    });
}

export function resolveRuleProfiles(profiles = []) {
    if (!Array.isArray(profiles) || profiles.length > 32) throw new TypeError('Invalid rule profiles array');
    const validated = profiles.map(validateRuleProfile);
    const ids = new Set();
    const groups = new Set();

    for (const profile of validated) {
        if (ids.has(profile.id)) throw new Error('Duplicate rule profile: ' + profile.id);
        ids.add(profile.id);
        if (profile.conflictGroup) {
            if (groups.has(profile.conflictGroup)) {
                throw new Error('Conflicting rule profile group: ' + profile.conflictGroup);
            }
            groups.add(profile.conflictGroup);
        }
    }

    for (const profile of validated) {
        for (const conflict of profile.conflicts) {
            if (conflict !== profile.id && ids.has(conflict)) {
                throw new Error('Rule profile conflict: ' + conflict);
            }
        }
        for (const req of profile.requires) {
            if (!ids.has(req)) {
                throw new Error('Unsatisfied rule profile dependency: ' + req);
            }
        }
    }

    return freezeData([...validated].sort((a, b) => (a.priority - b.priority) || compareStrings(a.id, b.id)));
}

function parseAttributes(attrText) {
    const attrs = {};
    const regex = /([A-Za-z_][A-Za-z0-9_-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let match;
    while ((match = regex.exec(attrText)) !== null) {
        const key = match[1];
        if (FORBIDDEN_ATTRS.has(key)) continue;
        attrs[key] = match[2] ?? match[3] ?? match[4] ?? 'true';
    }
    return attrs;
}

function parseWidgetPayload(bodyText) {
    const trimmed = String(bodyText ?? '').trim();
    if (!trimmed) return null;
    try {
        return copyJson(JSON.parse(trimmed));
    } catch {
        return { raw: trimmed };
    }
}

function stripOrFoldInternalBlocks(pass, text, { internalTags, widgetTags, streaming, foldMarker }) {
    let current = text;
    const records = [];
    const replacement = pass === 'display' ? foldMarker : '';

    if (internalTags.length) {
        const tagAlternation = internalTags.map(escapeRegExp).join('|');
        const closedRegex = new RegExp(`<(${tagAlternation})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, 'gi');
        current = current.replace(closedRegex, (full, tag, offset) => {
            records.push({ tag, incomplete: false, offset });
            return replacement;
        });

        const unclosedRegex = new RegExp(`<(${tagAlternation})\\b[^>]*>[\\s\\S]*$`, 'i');
        current = current.replace(unclosedRegex, (full, tag, offset) => {
            records.push({ tag, incomplete: true, offset });
            return replacement;
        });
    }

    if (streaming) {
        const allTagPrefixes = [...internalTags, ...widgetTags].map(t => t.toLowerCase());
        const partialMatch = /<([A-Za-z_][A-Za-z0-9_-]*)$/.exec(current);
        if (partialMatch) {
            const fragment = partialMatch[1].toLowerCase();
            if (allTagPrefixes.some(tag => tag.startsWith(fragment))) {
                records.push({ tag: partialMatch[1], incomplete: true, offset: partialMatch.index });
                current = current.slice(0, partialMatch.index) + replacement;
            }
        }
    }

    return { text: current, records };
}

function processWidgets(pass, text, { widgetTags, depth, widgetMaxDepth, streaming, mountPlaceholder, keepWidgetsInPrompt }) {
    if (!widgetTags.length) return { text, mounts: [], suppressedMounts: [] };
    const tagAlternation = widgetTags.map(escapeRegExp).join('|');
    const widgetRegex = new RegExp(`<(${tagAlternation})\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/\\1>)`, 'gi');
    const mounts = [];
    const suppressedMounts = [];
    let index = 0;

    let current = text.replace(widgetRegex, (full, tag, rawAttrs = '', body = '') => {
        const attrs = parseAttributes(rawAttrs);
        const mountId = String(attrs.id || attrs['mount-id'] || attrs.mount || `${tag}:${depth}:${index}`);
        const placement = String(attrs.placement || attrs['data-placement'] || 'inline');
        const payload = parseWidgetPayload(body);
        index++;

        if (pass === 'prompt') {
            if (keepWidgetsInPrompt) return full;
            suppressedMounts.push({ mountId, tag, depth, reason: 'prompt-strip' });
            return '';
        }

        if (depth > widgetMaxDepth) {
            suppressedMounts.push({ mountId, tag, depth, reason: 'depth-exceeded' });
            return '';
        }

        const descriptor = { mountId, tag, depth, placement, payload };
        mounts.push(descriptor);
        return mountPlaceholder ? String(mountPlaceholder(descriptor)) : `<!--lpe-mount:${mountId}-->`;
    });

    if (streaming) {
        const unclosedWidget = new RegExp(`<(${tagAlternation})\\b[^>]*>[\\s\\S]*$`, 'i');
        current = current.replace(unclosedWidget, (full, tag) => {
            suppressedMounts.push({ mountId: `${tag}:${depth}:streaming`, tag, depth, reason: 'streaming-incomplete' });
            return '';
        });
    }

    return { text: current, mounts, suppressedMounts };
}

function runPipeline(pass, inputText, {
    profiles = [],
    role = 'assistant',
    depth = 0,
    isEdit = false,
    streaming = false,
    widgetMaxDepth = 2,
    widgetTags = DEFAULT_WIDGET_TAGS,
    internalTags = INTERNAL_BLOCK_TAGS,
    foldMarker = '',
    mountPlaceholder,
    keepWidgetsInPrompt = false,
} = {}) {
    if (typeof inputText !== 'string') throw new TypeError('Expected string content');
    if (inputText.length > MAX_PIPELINE_CHARS) throw new RangeError('Lore pipeline input exceeds character budget');
    if (!VALID_ROLES.has(role)) throw new TypeError('Invalid message role: ' + role);
    if (!Number.isSafeInteger(depth) || depth < 0) throw new RangeError('Invalid message depth');
    if (!Number.isSafeInteger(widgetMaxDepth) || widgetMaxDepth < 0) throw new RangeError('Invalid widgetMaxDepth');

    const resolvedProfiles = resolveRuleProfiles(profiles);
    const blockStage = stripOrFoldInternalBlocks(pass, inputText, {
        internalTags,
        widgetTags,
        streaming: Boolean(streaming),
        foldMarker: String(foldMarker),
    });
    const widgetStage = processWidgets(pass, blockStage.text, {
        widgetTags,
        depth,
        widgetMaxDepth,
        streaming: Boolean(streaming),
        mountPlaceholder,
        keepWidgetsInPrompt: Boolean(keepWidgetsInPrompt),
    });

    let current = widgetStage.text;
    const appliedRules = [];
    const skippedRules = [];

    let remainingRules = 256;
    for (const profile of resolvedProfiles) {
        const orderedRules = profile.rules
            .map((rule, idx) => ({ rule, idx }))
            .sort((a, b) => (a.rule.order - b.rule.order) || (a.idx - b.idx));

        for (const { rule } of orderedRules) {
            if (!rule.enabled) {
                skippedRules.push({ profileId: profile.id, ruleId: rule.id, reason: 'disabled' });
                continue;
            }
            if (!rule.passes.includes(pass)) {
                skippedRules.push({ profileId: profile.id, ruleId: rule.id, reason: 'pass-mismatch' });
                continue;
            }
            if (!rule.roles.includes(role)) {
                skippedRules.push({ profileId: profile.id, ruleId: rule.id, reason: 'role-mismatch' });
                continue;
            }
            if (depth < rule.minDepth || (rule.maxDepth !== null && depth > rule.maxDepth)) {
                skippedRules.push({ profileId: profile.id, ruleId: rule.id, reason: 'depth-out-of-range' });
                continue;
            }
            if (isEdit && !rule.runOnEdit) {
                skippedRules.push({ profileId: profile.id, ruleId: rule.id, reason: 'edit-skipped' });
                continue;
            }
            if (current.length > MAX_LORE_REGEX_INPUT || remainingRules-- <= 0) {
                skippedRules.push({ profileId: profile.id, ruleId: rule.id, reason: 'regex-budget' });
                continue;
            }
            const before = current;
            const next = current.replace(new RegExp(rule.pattern, rule.flags), rule.replace);
            if (next.length > MAX_PIPELINE_CHARS) {
                skippedRules.push({ profileId: profile.id, ruleId: rule.id, reason: 'regex-output-budget' });
                continue;
            }
            current = next;
            appliedRules.push({
                profileId: profile.id,
                ruleId: rule.id,
                changed: current !== before,
            });
        }
    }

    const trace = {
        pass,
        role,
        depth,
        streaming: Boolean(streaming),
        profiles: resolvedProfiles.map(p => p.id),
        appliedRules,
        skippedRules,
        suppressedMounts: widgetStage.suppressedMounts,
        ...(pass === 'display'
            ? { foldedBlocks: blockStage.records }
            : { strippedBlocks: blockStage.records }),
    };

    return freezeData({
        text: current,
        mounts: widgetStage.mounts,
        trace,
    });
}

export function applyDisplayPipeline(text, options = {}) {
    return runPipeline('display', text, options);
}

export function applyPromptPipeline(text, options = {}) {
    return runPipeline('prompt', text, options);
}
