import { normalizeCommands, get, segments, pointer, applyPatch } from '../schema/paths.js';
import { identityOf, branchKey, requireId, revisionError, checkRevision } from './revisions.js';
import { bucketKey, scopes, isShared } from './scopes.js';
import { canonical, createJournal } from './journal.js';
import { checkpointOf, retainCheckpoint, restoreCheckpoint, validateOwners, IDEMPOTENCY_WINDOW } from './checkpoints.js';

const clone = value => structuredClone(value);
const absent = () => { throw revisionError('UNKNOWN_BRANCH'); };

function emptyStore(offset = 0) {
    return { branches: new Map(), buckets: new Map(), journal: createJournal(offset) };
}

function branchFor(store, raw) {
    const identity = identityOf(raw);
    const branch = store.branches.get(branchKey(identity)) ?? absent();
    if (identity.characterId !== branch.identity.characterId) throw new Error('Immutable character identity');
    return branch;
}

// The same reducer consumes live events and persisted post-images. Replay never invokes
// owner hooks, migration functions, formulas, RNG or host storage callbacks.
function reduceEvent(store, event, ephemeral) {
    if (event.sequence !== store.journal.sequence + 1) throw new Error('Out-of-order journal event');
    if (!Number.isSafeInteger(event.revision) || event.revision < 0) throw new Error('Invalid journal revision');
    validateOwners(event.owners);
    if (!event.states || typeof event.states !== 'object' || Array.isArray(event.states)) throw new Error('Invalid state envelope');
    for (const [scope, state] of Object.entries(event.states)) {
        if (!scopes.includes(scope) || scope === 'ephemeral' || !state || Array.isArray(state) || typeof state !== 'object') {
            throw new Error('Invalid durable scope projection');
        }
    }
    const id = identityOf(event.identity);
    const bid = branchKey(id);
    let branch;
    let triggerState = null;
    if (event.type === 'open') {
        if (store.branches.has(bid) || event.revision !== 0) throw new Error('Duplicate branch');
        if (!event.states.swipe || Object.keys(event.states).length !== 1) throw new Error('Invalid initial state');
        if (event.parent !== null) {
            if (!event.parent || !Number.isSafeInteger(event.parent.revision)) throw new Error('Invalid ancestor');
            const parent = branchFor(store, event.parent.identity);
            if (id.chatId !== parent.identity.chatId || !parent.history.has(event.parent.revision)) {
                throw new Error('Invalid ancestor');
            }
            triggerState = parent.triggers.get(event.parent.revision) ?? null;
        }
        branch = { identity: id, parent: event.parent, revision: 0, simulationRevision: 0,
            deleted: false, keys: new Set(), history: new Map(), triggers: new Map() };
        store.branches.set(bid, branch);
    } else {
        branch = branchFor(store, id);
        checkRevision(branch, event.revision - 1, event.key);
        if (!['commit', 'rollback', 'tombstone', 'trigger'].includes(event.type)) throw new Error('Invalid event type');
        if (event.type === 'rollback' && (!branch.history.has(event.toRevision) ||
            !event.states.swipe || Object.keys(event.states).length !== 1)) throw new Error('Invalid rollback event');
        if (event.type === 'tombstone' && Object.keys(event.states).length) throw new Error('Invalid tombstone state');
        if (event.type === 'commit') requireId(event.owner, 'event owner');
        if (event.type === 'trigger' && (Object.keys(event.states).length || !event.triggerState ||
            event.triggerState.branchRevision !== branch.simulationRevision || event.triggerState.chatId !== id.chatId ||
            event.triggerState.swipeId !== id.swipeId || event.triggerState.messageId !== id.messageId)) throw new Error('Invalid lore trigger event');
        triggerState = event.type === 'trigger' ? event.triggerState :
            branch.triggers.get(event.type === 'rollback' ? event.toRevision : branch.revision) ?? null;
        if (event.type === 'rollback' || (event.type === 'commit' && Object.keys(event.states).length)) {
            branch.simulationRevision++;
        }
        branch.revision = event.revision;
        branch.keys.add(event.key);
        if (branch.keys.size > IDEMPOTENCY_WINDOW) branch.keys.delete(branch.keys.values().next().value);
        branch.deleted = event.type === 'tombstone';
    }
    for (const [scope, state] of Object.entries(event.states)) {
        const key = bucketKey(id, scope);
        store.buckets.set(key, { revision: (store.buckets.get(key)?.revision ?? 0) + 1, state, owners: event.owners });
    }
    if (ephemeral !== undefined) {
        const key = bucketKey(id, 'ephemeral');
        store.buckets.set(key, { state: ephemeral, revision: branch.revision, owners: event.owners });
    }
    branch.history.set(branch.revision, store.buckets.get(bucketKey(id, 'swipe')));
    if (triggerState) branch.triggers.set(branch.revision, triggerState);
    store.journal.append(event);
    return branch;
}

function containsPrivate(value) {
    return value && typeof value === 'object' &&
        Object.entries(value).some(([name, child]) => name.startsWith('_') || containsPrivate(child));
}

function mergeDefaults(draft, additions) {
    for (const [key, value] of Object.entries(additions)) {
        if (!Object.hasOwn(draft, key)) Object.defineProperty(draft, key, {
            value: clone(value), enumerable: true, configurable: true, writable: true,
        });
        else if (value && typeof value === 'object' && !Array.isArray(value) &&
            draft[key] && typeof draft[key] === 'object' && !Array.isArray(draft[key])) mergeDefaults(draft[key], value);
    }
}

function arrayIndex(segment) {
    return segment === '-' || /^(0|[1-9]\d*)$/.test(segment);
}

function checkMutation(registry, owner, scope, draft, path, shifts, inserts) {
    registry.checkWrite(owner, scope, path);
    const parts = segments(path);
    const index = parts.pop();
    const container = get(draft, pointer(parts));
    const array = Array.isArray(container);
    // Replacing a container also replaces all protected descendants. An array shift
    // changes the address of each item at or after the insertion/removal point.
    if (!inserts || !array) {
        if (containsPrivate(get(draft, path))) throw new Error('Protected descendant');
    }
    if (shifts && array && arrayIndex(index) && index !== '-') {
        for (let i = Number(index); i < container.length; i++) {
            registry.checkWrite(owner, scope, pointer([...parts, String(i)]));
            if (containsPrivate(container[i])) throw new Error('Protected array descendant');
        }
    }
}

function execute(registry, owner, scope, draft, command, warnings) {
    let { op, path, value, from } = command;
    if (op === 'test') return applyPatch(draft, command);
    if (op === 'copy' || op === 'move') {
        value = get(draft, from);
        if (value === undefined) throw new Error('Source does not exist');
        value = clone(value);
        if (op === 'move') {
            if (path.startsWith(from + '/')) throw new Error('Cannot move into descendant');
            checkMutation(registry, owner, scope, draft, from, true, false);
            applyPatch(draft, { op: 'remove', path: from });
        }
        op = 'add';
    }
    checkMutation(registry, owner, scope, draft, path, ['add', 'remove'].includes(op), op === 'add');
    if (op === 'remove') return applyPatch(draft, { op, path });
    if (op === 'delta') {
        const previous = get(draft, path);
        if (typeof previous !== 'number' || !Number.isFinite(Number(value)) ||
            !['number', 'string'].includes(typeof value) || String(value).trim() === '') throw new Error('Invalid numeric delta');
        value = previous + Number(value);
        op = 'replace';
    }
    const parts = segments(path);
    if (parts.at(-1) === '-' && Array.isArray(get(draft, pointer(parts.slice(0, -1))))) {
        const length = get(draft, pointer(parts.slice(0, -1))).length;
        path = pointer([...parts.slice(0, -1), String(length)]);
        registry.checkWrite(owner, scope, path);
    }
    if (containsPrivate(value)) throw new Error('Protected descendant');
    value = registry.validate(owner, scope, path, value, warnings);
    return applyPatch(draft, { op, path, value });
}

export function createRuntime({ registry, onCommit, persist, allowPersistence, sharedBuckets } = {}) {
    let store = emptyStore();
    let writing = false;
    const checkpoints = new Map();

    function exclusive(fn) {
        if (writing) throw revisionError('BUSY');
        writing = true;
        try { return fn(); } finally { writing = false; }
    }

    function publish(payload, ephemeral) {
        const event = canonical({ ...payload, owners: registry.owners(), sequence: store.journal.sequence + 1 });
        const shared = sharedBuckets && new Map(sharedBuckets);
        if (shared) {
            for (const scope of ['character', 'global']) {
                if (!Object.hasOwn(event.states, scope)) continue;
                const key = bucketKey(event.identity, scope);
                shared.set(key, { revision: (shared.get(key)?.revision ?? 0) + 1,
                    state: event.states[scope], owners: event.owners });
            }
        }
        const saved = persist?.(event, shared);
        if (saved?.then) throw new Error('Persistence adapter must be synchronous');
        reduceEvent(store, event, ephemeral);
        if (shared) for (const [key, bucket] of shared) sharedBuckets.set(key, bucket);
        if (event.type !== 'open') {
            try { onCommit?.(event); } catch { /* Subscribers cannot undo a published commit. */ }
        }
        return event;
    }

    function open(raw, ancestor) {
        return exclusive(() => {
            const identity = identityOf(raw);
            if (store.branches.has(branchKey(identity))) return branchFor(store, identity).identity;
            let parent = null;
            let state;
            if (ancestor) {
                const prior = branchFor(store, ancestor.identity ?? ancestor);
                const revision = ancestor.revision ?? prior.revision;
                if (prior.identity.chatId !== identity.chatId || !prior.history.has(revision)) throw new Error('Invalid ancestor');
                parent = { identity: prior.identity, revision };
                state = effective('swipe', prior.history.get(revision));
            } else {
                state = registry.seed('swipe');
            }
            publish({ type: 'open', identity, revision: 0, parent, states: { swipe: state } });
            return identity;
        });
    }

    function effective(scope, bucket) {
        if (!bucket) return registry.seed(scope);
        const added = registry.owners().filter(owner => !bucket.owners.includes(owner));
        if (!added.length) return bucket.state;
        const draft = clone(bucket.state);
        for (const owner of added) mergeDefaults(draft, registry.seedOwner(scope, owner));
        return registry.derive(scope, draft);
    }

    function bucketOf(identity, scope) {
        const buckets = sharedBuckets && ['character', 'global'].includes(scope) ? sharedBuckets : store.buckets;
        return buckets.get(bucketKey(identity, scope));
    }

    function stateOf(identity, scope) {
        return effective(scope, bucketOf(identity, scope));
    }

    function read(raw, scope, path = '') {
        const branch = branchFor(store, raw);
        if (branch.deleted) throw revisionError('TOMBSTONED');
        if (scope !== 'resolved') {
            const value = get(stateOf(branch.identity, scope), path);
            return value === undefined ? undefined : canonical(value);
        }
        const resolved = {};
        for (const candidate of scopes) {
            if (candidate === 'character' && !branch.identity.characterId) continue;
            mergeDefaults(resolved, stateOf(branch.identity, candidate));
        }
        const value = get(resolved, path);
        return value === undefined ? undefined : canonical(value);
    }

    function scopeRevision(raw, scope) {
        const branch = branchFor(store, raw);
        if (!isShared(scope)) {
            bucketKey(branch.identity, scope);
            return branch.revision;
        }
        return bucketOf(branch.identity, scope)?.revision ?? 0;
    }

    function transaction(proposal, prepare) {
        let revision;
        try {
            return exclusive(() => {
                const branch = branchFor(store, proposal.identity);
                revision = branch.revision;
                checkRevision(branch, proposal.expectedRevision, proposal.key);
                const warnings = [];
                const { type, states, ephemeral, ...details } = prepare(branch, warnings);
                const event = publish({ type, states, ...details, identity: branch.identity,
                    revision: revision + 1, key: proposal.key }, ephemeral === undefined ? undefined : canonical(ephemeral));
                return canonical({ ok: true, revision: event.revision, sequence: event.sequence, warnings });
            });
        } catch (error) {
            return Object.freeze({ ok: false, code: error.code ?? 'INVALID_PROPOSAL', message: error.message, revision });
        }
    }

    function propose(proposal) {
        return transaction(proposal, (branch, warnings) => {
            const owner = requireId(proposal.owner, 'owner');
            const commands = normalizeCommands(proposal.commands);
            if (!commands.length) throw new Error('Empty transaction');
            const drafts = new Map();
            for (const command of commands) {
                const scope = command.scope ?? proposal.scope ?? 'swipe';
                if (!drafts.has(scope)) {
                    if (['character', 'global'].includes(scope) &&
                        allowPersistence?.({ scope, owner, identity: branch.identity }) !== true) throw revisionError('PERSISTENCE_DENIED');
                    if (isShared(scope) && (proposal.expectedScopeRevisions?.[scope] ?? proposal.expectedScopeRevision) !==
                        scopeRevision(branch.identity, scope)) throw revisionError('STALE_SCOPE');
                    drafts.set(scope, clone(stateOf(branch.identity, scope)));
                }
                execute(registry, owner, scope, drafts.get(scope), command, warnings);
            }
            for (const [scope, draft] of drafts) registry.derive(scope, draft);
            const ephemeral = drafts.get('ephemeral');
            drafts.delete('ephemeral');
            return { type: 'commit', owner, states: Object.fromEntries(drafts), ephemeral };
        });
    }

    function rollback(identity, options) {
        return transaction({ ...options, identity }, branch => {
            if (!branch.history.has(options.toRevision)) throw new Error('Unknown rollback target');
            return { type: 'rollback', toRevision: options.toRevision, states: { swipe: effective('swipe', branch.history.get(options.toRevision)) } };
        });
    }

    function commitTriggerState(identity, simulationRevision, state) {
        const branch = branchFor(store, identity);
        return transaction({ identity, expectedRevision: branch.revision, key: 'lore:' + simulationRevision }, () => {
            if (branch.simulationRevision !== simulationRevision || state?.branchRevision !== simulationRevision ||
                state.chatId !== branch.identity.chatId || state.swipeId !== branch.identity.swipeId ||
                state.messageId !== branch.identity.messageId) {
                throw revisionError('STALE_SIMULATION');
            }
            return { type: 'trigger', states: {}, triggerState: state };
        });
    }

    function tombstone(identity, options) {
        return transaction({ ...options, identity }, () => ({ type: 'tombstone', states: {} }));
    }

    function checkpoint() {
        return retainCheckpoint(checkpoints, checkpointOf(store.journal.sequence, store.branches, store.buckets));
    }

    function compact(snapshot = checkpoint()) {
        return exclusive(() => {
            if (snapshot.sequence !== store.journal.sequence) throw new Error('Cannot compact an outdated checkpoint');
            const next = emptyStore(snapshot.sequence);
            restoreCheckpoint(next, snapshot);
            for (const [key, bucket] of store.buckets) {
                if (JSON.parse(key)[0] === 'ephemeral') next.buckets.set(key, bucket);
            }
            store = next;
            return snapshot;
        });
    }

    function replay(events, snapshot) {
        return exclusive(() => {
            if (store.journal.sequence) throw new Error('Replay requires an empty runtime');
            const saved = snapshot && canonical(snapshot);
            const next = emptyStore(saved?.sequence);
            if (saved) restoreCheckpoint(next, saved);
            for (const event of events) reduceEvent(next, canonical(event));
            store = next;
            return next.journal.sequence;
        });
    }

    return Object.freeze({ open, read, propose, rollback, tombstone, checkpoint, compact, replay, scopeRevision,
        commitTriggerState,
        simulationRevision: identity => branchFor(store, identity).simulationRevision,
        triggerState: identity => {
            const branch = branchFor(store, identity);
            return branch.triggers.get(branch.revision) ?? null;
        },
        revision: identity => branchFor(store, identity).revision,
        ancestry: identity => branchFor(store, identity).parent,
        exportJournal: () => store.journal.entries(),
        checkpoints: () => Object.freeze([...checkpoints.values()]),
    });
}
