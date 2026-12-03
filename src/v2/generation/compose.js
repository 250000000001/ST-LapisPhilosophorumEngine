import { freezeData } from '../packages/manifest.js';
import { identityOf, requireId } from '../runtime/revisions.js';
import { copyJson } from '../schema/paths.js';
import { estimateTokens } from '../lore/activation.js';
import { parseEnvelope, stripInternalBlocksFromHistory } from './envelope.js';
import { createAcceptance } from './acceptance.js';

const roles = new Set(['system', 'user', 'assistant']);
const slots = ['before_char', 'after_char', 'before_an', 'after_an', 'before_em', 'after_em',
    'outlet', 'state', 'diffs', 'at_depth', 'tail'];
const shared = ['chat', 'character', 'global'];

function count(value, max, label) {
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new RangeError('Invalid ' + label);
    return value;
}

function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) throw new TypeError('Invalid prompt message content');
    return content.filter(part => part?.type === 'text').map(part => part.text ?? '').join('\n');
}

function contributionOf(input) {
    const { id, source, slot = 'tail', priority = 0, order = 0, role = 'system',
        depth = 0, content, dedupeKey = source + ':' + id, maxChars = 65536 } = input;
    for (const key of [id, source, dedupeKey]) requireId(key, 'contribution identifier');
    if (!slots.includes(slot) || !roles.has(role) || !Number.isSafeInteger(priority) ||
        !Number.isSafeInteger(order) || typeof content !== 'string') throw new TypeError('Invalid prompt contribution');
    return { id, source, slot, priority, order, role, depth: count(depth, 512, 'prompt depth'),
        content, dedupeKey, maxChars: count(maxChars, 262144, 'contribution character cap') };
}

const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const orderByPriority = (a, b) => b.priority - a.priority || a.order - b.order ||
    cmp(a.source, b.source) || cmp(a.id, b.id);

export function createGeneration({ runtime, writer, active, lore, readTrigger, isSelected }) {
    const coordinator = createAcceptance({ runtime, writer, active, isSelected });

    function composePromptContext({
        identity: rawIdentity,
        messages = [],
        contributions = [],
        lore: loreOptions,
        profiles,
        turnIndex,
        includeDiffs = true,
        maxChars = 48000,
        maxTokens = 12000,
    } = {}) {
        active();
        const identity = identityOf(rawIdentity);
        const branchRevision = runtime.revision(identity);
        const simulationRevision = runtime.simulationRevision(identity);
        const sharedRevisions = Object.fromEntries(shared
            .filter(scope => scope !== 'character' || identity.characterId)
            .map(scope => [scope, runtime.scopeRevision(identity, scope)]));
        runtime.read(identity, 'swipe');
        count(maxChars, 262144, 'prompt character cap');
        count(maxTokens, 262144, 'prompt token cap');
        if (!Array.isArray(messages) || messages.length > 512 ||
            !Array.isArray(contributions) || contributions.length > 128) throw new RangeError('Invalid prompt inputs');
        const history = stripInternalBlocksFromHistory(copyJson(messages)).map((message, index) => {
            if (!roles.has(message.role)) throw new Error('Unsupported prompt role');
            const depth = messages.length - 1 - index;
            const transform = text => lore.applyPromptPipeline(text, {
                profiles, role: message.role, depth, streaming: true,
                internalTags: [], ...(message.role === 'assistant' ? {} : { widgetTags: [] }),
            }).text;
            return { ...message, content: typeof message.content === 'string' ? transform(message.content) :
                message.content.map(part => part?.type === 'text' ? { ...part, text: transform(part.text) } : part) };
        });

        let usedChars = 0;
        let usedTokens = 0;
        const trace = [];
        function fit(content) {
            // Two delimiter characters per message conservatively account for joins.
            const chars = content.length + 2;
            const tokens = estimateTokens(content) + 1;
            if (usedChars + chars > maxChars || usedTokens + tokens > maxTokens) return false;
            usedChars += chars;
            usedTokens += tokens;
            return true;
        }

        const acceptedHistory = new Set();
        // Keep original order after allocating space to system instructions and recent turns.
        const order = [...history.keys()].sort((a, b) =>
            Number(history[b].role === 'system') - Number(history[a].role === 'system') || b - a);
        for (const index of order) {
            if (fit(textOf(history[index].content))) acceptedHistory.add(index);
            else trace.push({ source: 'history', id: String(index), code: 'BUDGET' });
        }
        const historyMessages = history.filter((_, index) => acceptedHistory.has(index));

        const core = lore.projectPrompt({ identity, includeDiffs, maxChars, maxTokens,
            diffOptions: { maxTurns: 8, maxChanges: 32 } }).blocks;
        const blocks = [];
        for (const block of core) {
            if (fit(block.content)) blocks.push({ ...block, source: 'lpe-core', priority: 0, order: 0 });
            else trace.push({ source: 'lpe-core', id: block.id, code: 'BUDGET' });
        }

        const unique = new Set();
        const external = contributions.map(contributionOf).sort(orderByPriority);
        for (const item of external) {
            if (unique.has(item.dedupeKey)) {
                trace.push({ source: item.source, id: item.id, code: 'DUPLICATE_CONTRIBUTION' });
                continue;
            }
            unique.add(item.dedupeKey);
            if (item.content.length > item.maxChars || !fit(item.content)) {
                trace.push({ source: item.source, id: item.id, code: 'BUDGET' });
                continue;
            }
            blocks.push(item);
        }

        let activation = null;
        let stagedTriggerState = null;
        if (loreOptions) {
            const { catalog, catalogId, entries, overlays, activeProfiles, activeOverlays, vectorHits,
                maxRecursionDepth, defaultScanDepth } = loreOptions;
            const prior = readTrigger(identity);
            activation = lore.resolveActivation({
                identity, catalog, catalogId, entries, overlays, activeProfiles, activeOverlays, vectorHits,
                maxRecursionDepth, defaultScanDepth, messages: historyMessages.map(m => textOf(m.content)),
                turnIndex: turnIndex ?? simulationRevision,
                maxChars: maxChars - usedChars, maxTokens: maxTokens - usedTokens,
            });
            const loreBlocks = lore.projectPrompt({ entries: activation.entries }).blocks;
            const entriesState = copyJson(activation.nextTriggerState.entries);
            for (const block of loreBlocks) {
                if (fit(block.content)) blocks.push({ ...block, source: 'lpe-lore', priority: 0, order: block.position ?? 0 });
                else {
                    if (Object.hasOwn(prior?.entries ?? {}, block.id)) entriesState[block.id] = copyJson(prior.entries[block.id]);
                    else delete entriesState[block.id];
                    trace.push({ source: 'lpe-lore', id: block.id, code: 'BUDGET' });
                }
            }
            stagedTriggerState = { ...activation.nextTriggerState, entries: entriesState };
        }
        blocks.sort((a, b) => slots.indexOf(a.slot) - slots.indexOf(b.slot) ||
            (a.slot === 'at_depth' ? b.depth - a.depth : 0) || orderByPriority(a, b));
        // Depth is measured from the end of accepted history. Terminal blocks follow history.
        const placements = Array.from({ length: historyMessages.length + 1 }, () => []);
        for (const block of blocks) {
            const position = block.slot === 'at_depth' ? Math.max(0, historyMessages.length - block.depth) :
                block.slot === 'tail' ? historyMessages.length : 0;
            placements[position].push({ role: block.role, content: block.content });
        }
        const prompt = placements.flatMap((items, i) => i < historyMessages.length ? [...items, historyMessages[i]] : items);
        return freezeData({ identity, branchRevision, simulationRevision, sharedRevisions,
            messages: prompt, blocks, stagedTriggerState, activation, trace,
            budget: { maxChars, maxTokens, usedChars, usedTokens } });
    }

    return Object.freeze({
        invalidate: coordinator.invalidate,
        api: Object.freeze({ parseEnvelope, stripHistory: stripInternalBlocksFromHistory,
            composePrompt: composePromptContext, ...coordinator.api }),
    });
}
