import { canonical } from './journal.js';
import { branchKey, identityOf, requireId } from './revisions.js';
import { bucketKey } from './scopes.js';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const counter = value => Number.isSafeInteger(value) && value >= 0;
export const ROLLBACK_WINDOW = 32;
export const IDEMPOTENCY_WINDOW = 64;

export function validateOwners(owners) {
    if (!Array.isArray(owners) || owners.some(id => typeof id !== 'string' || !id.trim()) ||
        new Set(owners).size !== owners.length) throw new Error('Invalid schema owner ledger');
}

function checkBucket(bucket) {
    if (!record(bucket) || !record(bucket.state) || !counter(bucket.revision) || !bucket.revision) {
        throw new Error('Invalid checkpoint state');
    }
    validateOwners(bucket.owners);
}

// Branches are stored in creation order, so an ancestry edge must refer to a
// revision of an already restored branch. This also excludes ancestry cycles.
export function restoreCheckpoint(store, saved) {
    if (![1, 2].includes(saved.version) || !counter(saved.sequence) || !Array.isArray(saved.branches) ||
        !Array.isArray(saved.buckets)) throw new Error('Invalid checkpoint header');
    const legacy = saved.version === 1;
    let total = 0;
    for (const branch of saved.branches) {
        const id = identityOf(branch.identity);
        const key = branchKey(id);
        const keys = new Set(branch.keys);
        if (store.branches.has(key) || !counter(branch.revision) || typeof branch.deleted !== 'boolean' ||
            !Array.isArray(branch.keys) || branch.keys.length !== Math.min(branch.revision, legacy ? Infinity : IDEMPOTENCY_WINDOW) || keys.size !== branch.keys.length ||
            !Array.isArray(branch.history) || (!legacy && (!counter(branch.simulationRevision) || branch.simulationRevision > branch.revision))) {
            throw new Error('Invalid checkpoint branch');
        }
        keys.forEach(value => requireId(value, 'checkpoint key'));
        const history = new Map();
        let last = -1;
        for (const [revision, bucket] of branch.history) {
            if (!counter(revision) || revision <= last || revision > branch.revision ||
                (legacy && revision !== history.size)) throw new Error('Invalid checkpoint history');
            last = revision;
            checkBucket(bucket);
            history.set(revision, bucket);
        }
        const floor = Math.max(0, branch.revision - ROLLBACK_WINDOW + 1);
        for (let revision = floor; revision <= branch.revision; revision++) {
            if (!history.has(revision)) throw new Error('Incomplete checkpoint rollback window');
        }
        if (branch.parent !== null) {
            const ancestorId = identityOf(branch.parent.identity);
            const parent = store.branches.get(branchKey(ancestorId));
            if (ancestorId.chatId !== id.chatId || parent?.identity.characterId !== ancestorId.characterId ||
                !parent?.history.has(branch.parent.revision)) throw new Error('Invalid checkpoint ancestry');
        }
        const triggers = new Map();
        for (const [revision, trigger] of branch.triggers ?? []) {
            if (!history.has(revision) || triggers.has(revision) || !record(trigger)) {
                throw new Error('Invalid checkpoint trigger state');
            }
            triggers.set(revision, trigger);
        }
        store.branches.set(key, { ...branch, identity: id, keys, history, triggers,
            simulationRevision: legacy ? branch.revision : branch.simulationRevision });
        total += branch.revision + 1;
    }
    if (total !== saved.sequence) throw new Error('Checkpoint sequence mismatch');
    const validBuckets = new Set();
    for (const { identity } of store.branches.values()) {
        for (const scope of ['global', 'chat', 'swipe']) validBuckets.add(bucketKey(identity, scope));
        if (identity.characterId) validBuckets.add(bucketKey(identity, 'character'));
    }
    for (const [key, bucket] of saved.buckets) {
        if (!validBuckets.has(key) || store.buckets.has(key)) throw new Error('Invalid checkpoint scope');
        checkBucket(bucket);
        store.buckets.set(key, bucket);
    }
    for (const branch of store.branches.values()) {
        const bucket = store.buckets.get(bucketKey(branch.identity, 'swipe'));
        if (!bucket || JSON.stringify(bucket) !== JSON.stringify(branch.history.get(branch.revision))) {
            throw new Error('Checkpoint head mismatch');
        }
    }
}

export function checkpointOf(sequence, branches, buckets) {
    const anchors = new Map();
    for (const { parent } of branches.values()) {
        if (!parent) continue;
        const key = branchKey(parent.identity);
        if (!anchors.has(key)) anchors.set(key, new Set());
        anchors.get(key).add(parent.revision);
    }
    return canonical({
        version: 2, sequence,
        branches: Array.from(branches.values(), branch => {
            const pinned = anchors.get(branchKey(branch.identity));
            const retained = revision => revision > branch.revision - ROLLBACK_WINDOW || pinned?.has(revision);
            return { ...branch, keys: [...branch.keys].slice(-IDEMPOTENCY_WINDOW),
                history: [...branch.history].filter(([revision]) => retained(revision)),
                triggers: [...branch.triggers].filter(([revision]) => retained(revision)) };
        }),
        buckets: [...buckets].filter(([key]) => JSON.parse(key)[0] !== 'ephemeral'),
    });
}

export function retainCheckpoint(checkpoints, snapshot, limit = 8) {
    checkpoints.set(snapshot.sequence, snapshot);
    if (checkpoints.size > limit) checkpoints.delete(checkpoints.keys().next().value);
    return snapshot;
}
