import { freezeData } from '../packages/manifest.js';
import { identityOf, branchKey, requireId } from '../runtime/revisions.js';
import { copyJson, normalizeCommands, segments, pointer } from '../schema/paths.js';
import { builtinAdapters } from './adapters.js';
import { parseEnvelope, fingerprint } from './envelope.js';

const modes = new Set(['story', 'preview', 'retry', 'quiet_review']);
const shared = ['chat', 'character', 'global'];
const scopes = new Set(['swipe', ...shared]);
const inline = ['inline_snapshot', 'inline_lpe', 'inline_mvu'];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const under = (path, prefix) => prefix === '' || path === prefix || path.startsWith(prefix + '/');
const overlaps = (a, b) => under(a, b) || under(b, a);
const sameBranch = (a, b) => branchKey(a) === branchKey(b) && a.characterId === b.characterId;
const isStory = record => record.mode === 'story' || record.mode === 'retry';

function orderRules(a, b) {
    return b.depth - a.depth || b.priority - a.priority || compare(a.producerId, b.producerId);
}

export function createAcceptance({ runtime, writer, active, isSelected }) {
    const adapters = new Map(Object.entries(builtinAdapters).map(([id, adapt]) => [id, { adapt }]));
    const rules = [];
    const records = new Map();
    const trace = [];
    const maxTrace = 256;
    let committing = false;

    function note(generationId, code, details = {}) {
        const entry = freezeData({ generationId, code, ...details });
        trace.push(entry);
        if (trace.length > maxTrace) trace.shift();
        return entry;
    }

    function refuse(generationId, code, details = {}) {
        note(generationId, code, details);
        return Object.freeze({ ok: false, code });
    }

    function registerAdapter(id, adapter, { owner } = {}) {
        active();
        requireId(id, 'producer id');
        if (typeof adapter !== 'function' || adapters.has(id) || adapters.size >= 64) {
            throw new Error('Invalid or duplicate output adapter');
        }
        adapters.set(id, { adapt: adapter, owner: requireId(owner, 'package owner') });
    }

    function registerAuthority({ scope, prefix, producerId, priority = 0 }) {
        active();
        if (!scopes.has(scope) || !adapters.has(producerId) || !Number.isSafeInteger(priority) || rules.length >= 256) {
            throw new Error('Invalid path authority');
        }
        const path = pointer(prefix);
        if (rules.some(rule => rule.scope === scope && rule.prefix === path && rule.producerId === producerId)) {
            throw new Error('Duplicate path authority');
        }
        rules.push(Object.freeze({ scope, prefix: path, depth: segments(path).length, producerId, priority }));
        rules.sort(orderRules);
    }

    function remember(record) {
        if (records.size >= 128) {
            const retired = [...records].find(([, existing]) => existing.status !== 'pending');
            if (!retired) throw new Error('Too many pending generations');
            records.delete(retired[0]);
        }
        records.set(record.generationId, record);
    }

    function beginGeneration({ identity: raw, generationId = globalThis.crypto.randomUUID(),
        mode = 'story', prompt, enableMvu = false } = {}, retry = null) {
        active();
        requireId(generationId, 'generationId');
        if (generationId.length > 200 || !modes.has(mode) || (mode === 'retry') !== Boolean(retry)) {
            throw new Error('Invalid generation mode or ID');
        }
        const identity = identityOf(raw);
        if (records.has(generationId) ||
            writer.readLedger(runtime, identity)?.acceptedIds.includes(generationId)) throw new Error('Duplicate generation ID');
        const branchRevision = runtime.revision(identity);
        const simulationRevision = runtime.simulationRevision(identity);
        const sharedRevisions = Object.fromEntries(shared
            .filter(scope => scope !== 'character' || identity.characterId)
            .map(scope => [scope, runtime.scopeRevision(identity, scope)]));
        if (isStory({ mode }) && !isSelected(identity)) throw new Error('Generation target swipe is inactive');
        const captured = { identity, branchRevision, simulationRevision, sharedRevisions };
        const staged = prompt?.stagedTriggerState;
        if (prompt && (!prompt.identity || !sameBranch(identity, prompt.identity) ||
            prompt.branchRevision !== branchRevision || prompt.simulationRevision !== simulationRevision ||
            Object.keys(sharedRevisions).some(scope => prompt.sharedRevisions?.[scope] !== sharedRevisions[scope]))) {
            throw new Error('Stale prompt context');
        }
        if (staged && (staged.chatId !== identity.chatId || staged.swipeId !== identity.swipeId ||
            staged.messageId !== identity.messageId || staged.branchRevision !== simulationRevision)) {
            throw new Error('Invalid staged lore trigger state');
        }
        const seed = fingerprint(JSON.stringify([branchKey(identity), simulationRevision, generationId]));
        const attempt = retry ? retry.attempt + 1 : 1;
        const info = freezeData({ generationId, mode, ...captured, seed, attempt,
            chatId: identity.chatId, branchId: identity.messageId, messageUid: identity.messageId, swipeId: identity.swipeId,
            retryOf: retry?.generationId ?? null });
        remember({ ...info, status: 'pending', enableMvu: enableMvu === true, proposals: [],
            rules: [...rules], keys: new Set(), commandCount: 0, envelope: null, staged: staged ? freezeData(copyJson(staged)) : null });
        note(generationId, 'BEGUN', { attempt, retryOf: info.retryOf });
        return info;
    }

    function fresh(record) {
        if (!record) return 'UNKNOWN_GENERATION';
        if (record.status !== 'pending') return record.reason ?? record.status.toUpperCase();
        if (!isStory(record)) return null;
        if (!isSelected(record.identity)) return 'STALE_SWIPE';
        try {
            writer.readLedger(runtime, record.identity);
            if (runtime.revision(record.identity) !== record.branchRevision ||
                runtime.simulationRevision(record.identity) !== record.simulationRevision) return 'STALE_REVISION';
        } catch { return 'STALE_BRANCH'; }
        return null;
    }

    function correlationCode(record, input) {
        if (!input.identity || !sameBranch(record.identity, input.identity)) return 'STALE_SWIPE';
        if (input.branchRevision !== record.branchRevision || input.simulationRevision !== record.simulationRevision) {
            return 'STALE_REVISION';
        }
        if (!record.envelope || input.textHash !== record.envelope.textHash) return 'STALE_TEXT';
        return null;
    }

    function cleared(record, status, reason) {
        record.status = status;
        record.reason = reason;
        record.proposals = [];
        record.keys.clear();
        record.envelope = null;
        record.staged = null;
    }

    function stage(record, input, observation, trustedInline = false) {
        const { generationId, producerId, idempotencyKey } = input;
        if (committing) return refuse(generationId, 'BUSY');
        const failure = fresh(record);
        if (failure) return refuse(generationId, failure, { producerId, attempt: record?.attempt ?? 0 });
        if (!isStory(record)) return refuse(generationId, 'MODE_EXCLUDED', { producerId });
        const adapter = adapters.get(producerId);
        if (!adapter || (inline.includes(producerId) && !trustedInline)) {
            return refuse(generationId, 'PRODUCER_DENIED', { producerId });
        }
        if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200) {
            return refuse(generationId, 'INVALID_KEY', { producerId });
        }
        if (record.keys.has(idempotencyKey)) return refuse(generationId, 'DUPLICATE_KEY', { producerId, idempotencyKey });
        if (record.proposals.length >= 64) return refuse(generationId, 'PROPOSAL_LIMIT', { producerId });
        let commands;
        try {
            const result = adapter.adapt(observation, Object.freeze({ identity: record.identity,
                generationId, seed: record.seed, enableMvu: record.enableMvu, simulationRevision: record.simulationRevision }));
            commands = Array.isArray(result) && !result.length ? [] : normalizeCommands(copyJson(result))
                .map(command => ({ ...command, scope: command.scope ?? 'swipe' }));
        } catch { return refuse(generationId, 'INVALID_OBSERVATION', { producerId, idempotencyKey }); }
        for (const { scope } of commands) {
            if (!shared.includes(scope)) continue;
            if (!Object.hasOwn(record.sharedRevisions, scope) ||
                input.sharedRevisions?.[scope] !== record.sharedRevisions[scope] ||
                runtime.scopeRevision(record.identity, scope) !== record.sharedRevisions[scope]) {
                return refuse(generationId, 'STALE_SCOPE', { producerId, scope, idempotencyKey });
            }
        }
        if (commands.length + record.commandCount > 255) return refuse(generationId, 'COMMAND_LIMIT', { producerId });
        record.keys.add(idempotencyKey);
        record.commandCount += commands.length;
        record.proposals.push({ producerId, idempotencyKey, commands, owner: adapter.owner });
        return Object.freeze({ ok: true, commandCount: commands.length });
    }

    function stageProposal(input) {
        active();
        const record = records.get(input.generationId);
        const failure = fresh(record) ?? correlationCode(record, input);
        if (failure) return refuse(input.generationId, failure, { producerId: input.producerId, attempt: record?.attempt ?? 0 });
        return stage(record, input, input.observation ?? input.commands);
    }

    function processOutput({ generationId, text }) {
        active();
        const record = records.get(generationId);
        const failure = fresh(record);
        if (failure) return refuse(generationId, failure, { attempt: record?.attempt ?? 0 });
        if (committing || record.processing) return refuse(generationId, 'BUSY');
        if (record.envelope) {
            if (fingerprint(text) === record.envelope.textHash) {
                return freezeData({ ok: true, envelope: record.envelope, textHash: record.envelope.textHash });
            }
            cleared(record, 'stale', 'STALE_TEXT');
            return refuse(generationId, 'STALE_TEXT', { attempt: record.attempt });
        }
        const envelope = parseEnvelope(text);
        record.envelope = envelope;
        if (isStory(record)) {
            record.processing = true;
            try {
                for (const producerId of inline) {
                    if (producerId === 'inline_mvu' && !record.enableMvu) {
                        if (envelope.updateVariable.length) note(generationId, 'MVU_DISABLED', { producerId });
                        continue;
                    }
                    stage(record, { generationId, producerId, sharedRevisions: record.sharedRevisions,
                        idempotencyKey: 'output:' + producerId }, envelope, true);
                }
            } finally { record.processing = false; }
        }
        return freezeData({ ok: true, envelope, textHash: envelope.textHash });
    }

    function arbitrate(record) {
        const candidates = [];
        const winners = [];
        const proposals = [...record.proposals].sort((a, b) =>
            compare(a.producerId, b.producerId) || compare(a.idempotencyKey, b.idempotencyKey));
        const authority = (scope, path) => record.rules.find(rule => rule.scope === scope && under(path, rule.prefix));
        function allowed(proposal, command, rank) {
            if (!rank || rank.producerId !== proposal.producerId ||
                (command.from !== undefined && authority(command.scope, command.from)?.producerId !== proposal.producerId)) {
                note(record.generationId, 'AUTHORITY_LOST', { producerId: proposal.producerId,
                    path: command.path, scope: command.scope, winner: rank?.producerId ?? null });
                return false;
            }
            try { writer.authorize(command, proposal.owner); }
            catch {
                note(record.generationId, 'WRITE_DENIED', { producerId: proposal.producerId, path: command.path, scope: command.scope });
                return false;
            }
            return true;
        }
        for (const [proposalIndex, proposal] of proposals.entries()) {
            for (const [commandIndex, command] of proposal.commands.entries()) {
                const rank = authority(command.scope, command.path);
                if (!allowed(proposal, command, rank)) continue;
                const paths = [command.path, ...(command.from !== undefined ? [command.from] : [])];
                // An ancestor assignment competes with any claimed descendant, even
                // when the other producer did not submit an operation this attempt.
                if (record.rules.some(rule => rule.scope === command.scope && rule.producerId !== proposal.producerId &&
                    paths.some(path => path !== rule.prefix && under(rule.prefix, path)) &&
                    authority(rule.scope, rule.prefix) === rule)) {
                    note(record.generationId, 'AUTHORITY_LOST', { producerId: proposal.producerId, path: command.path, scope: command.scope });
                    continue;
                }
                if (['add', 'remove', 'move', 'copy'].includes(command.op)) {
                    for (const path of [...paths]) {
                        const keys = segments(path);
                        if (/^(?:0|[1-9]\d*|-)$/.test(keys.at(-1))) paths.push(pointer(keys.slice(0, -1)));
                    }
                }
                candidates.push({ proposalIndex, commandIndex, proposal, command, rank, paths });
            }
        }
        candidates.sort((a, b) => orderRules(a.rank, b.rank) || a.proposalIndex - b.proposalIndex || a.commandIndex - b.commandIndex);
        for (const item of candidates) {
            const conflict = winners.find(other => other.proposal.producerId !== item.proposal.producerId &&
                other.command.scope === item.command.scope && other.paths.some(a => item.paths.some(b => overlaps(a, b))));
            if (conflict) note(record.generationId, 'AUTHORITY_LOST', { producerId: item.proposal.producerId,
                path: item.command.path, scope: item.command.scope, winner: conflict.proposal.producerId });
            else winners.push(item);
        }
        winners.sort((a, b) => compare(a.proposal.producerId, b.proposal.producerId) ||
            a.proposalIndex - b.proposalIndex || a.commandIndex - b.commandIndex);
        const receipts = proposals.map((proposal, index) => ({
            producerId: proposal.producerId, idempotencyKey: proposal.idempotencyKey,
            staged: proposal.commands.length, accepted: winners.filter(item => item.proposalIndex === index).length,
        }));
        return { commands: winners.map(item => item.command), receipts };
    }

    function acceptGeneration(generationId, { textHash, currentText } = {}) {
        active();
        const record = records.get(generationId);
        if (committing || record?.processing) return refuse(generationId, 'BUSY');
        const failure = fresh(record);
        if (failure) return refuse(generationId, failure);
        if (!isStory(record)) {
            cleared(record, 'excluded', 'MODE_EXCLUDED');
            return refuse(generationId, 'MODE_EXCLUDED');
        }
        if (record.envelope && currentText !== undefined && fingerprint(currentText) !== record.envelope.textHash) {
            cleared(record, 'stale', 'STALE_TEXT');
            return refuse(generationId, 'STALE_TEXT', { attempt: record.attempt });
        }
        if (!record.envelope || textHash !== record.envelope.textHash) return refuse(generationId, 'STALE_TEXT');
        committing = true;
        try {
            const { commands, receipts } = arbitrate(record);
            const scopes = [...new Set(commands.map(command => command.scope).filter(scope => shared.includes(scope)))];
            for (const scope of scopes) {
                if (runtime.scopeRevision(record.identity, scope) !== record.sharedRevisions[scope]) {
                    cleared(record, 'stale', 'STALE_SCOPE');
                    return refuse(generationId, 'STALE_SCOPE', { scope, attempt: record.attempt });
                }
            }
            const previous = writer.readLedger(runtime, record.identity);
            const accepted = {
                generationId, mode: record.mode, branchRevision: record.branchRevision + 1,
                simulationRevision: record.simulationRevision + 1, textHash, seed: record.seed,
                target: record.identity, captured: { branchRevision: record.branchRevision,
                    simulationRevision: record.simulationRevision, sharedRevisions: record.sharedRevisions },
                attempt: record.attempt, retryOf: record.retryOf, receipts,
                triggerState: record.staged ?? previous?.triggerState ?? null,
                acceptedIds: [...previous?.acceptedIds ?? [], generationId].slice(-64),
            };
            const result = writer.commit(runtime, record, commands, accepted);
            if (!result.ok) {
                if (result.code !== 'BUSY') cleared(record, 'failed', result.code);
                return refuse(generationId, result.code, { attempt: record.attempt });
            }
            cleared(record, 'accepted', 'ALREADY_ACCEPTED');
            note(generationId, 'ACCEPTED', { attempt: record.attempt, revision: result.revision, sequence: result.sequence });
            return freezeData({ ...result, generationId, simulationRevision: accepted.simulationRevision, receipts });
        } finally { committing = false; }
    }

    function abortGeneration(generationId) {
        active();
        const record = records.get(generationId);
        if (committing || record?.processing) return refuse(generationId, 'BUSY');
        if (!record || record.status !== 'pending') return refuse(generationId, record?.reason ?? 'UNKNOWN_GENERATION');
        cleared(record, 'aborted', 'ABORTED');
        note(generationId, 'ABORTED', { attempt: record.attempt });
        return Object.freeze({ ok: true });
    }

    function retryProposal(generationId, options = {}) {
        const record = records.get(generationId);
        if (!record || !isStory(record) || record.status === 'accepted' ||
            (record.status === 'pending' && !fresh(record))) throw new Error('Generation is not eligible for retry');
        return beginGeneration({ identity: record.identity, enableMvu: record.enableMvu, ...options, mode: 'retry' }, record);
    }

    function invalidate(type, identity) {
        if (!identity) return;
        for (const record of records.values()) {
            if (record.status !== 'pending' || !isStory(record)) continue;
            const id = record.identity;
            let reason;
            if (type === 'CHAT_LOADED' && id.chatId !== identity.chatId) reason = 'STALE_CHAT';
            if (id.chatId === identity.chatId && id.messageId === identity.messageId) {
                if (['MESSAGE_SWIPED', 'MESSAGE_RECEIVED'].includes(type) && id.swipeId !== identity.swipeId) reason = 'STALE_SWIPE';
                if (id.swipeId === identity.swipeId && type === 'MESSAGE_EDITED') reason = 'STALE_TEXT';
                if (id.swipeId === identity.swipeId && type === 'MESSAGE_DELETED') reason = 'STALE_BRANCH';
            }
            if (!reason) continue;
            cleared(record, 'stale', reason);
            note(record.generationId, reason, { attempt: record.attempt });
        }
    }

    return Object.freeze({
        invalidate,
        api: Object.freeze({ registerAdapter, listAdapters: () => Object.freeze([...adapters.keys()].sort()),
            registerAuthority, beginGeneration: options => beginGeneration(options), stageProposal, acceptGeneration,
            abortGeneration, processOutput, submitProposal: input => stageProposal({ producerId: 'clerk', ...input }),
            retryProposal, getTrace: id => Object.freeze(trace.filter(entry => id === undefined || entry.generationId === id)),
            clearTrace: () => { active(); trace.length = 0; },
        }),
    });
}
