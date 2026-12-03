export function requireId(value, label) {
    if (typeof value !== 'string' || !value.trim() || value.length > 512) {
        throw new Error('Invalid ' + label);
    }
    return value;
}

export function identityOf(raw) {
    const identity = {};
    for (const name of ['chatId', 'messageId', 'swipeId']) identity[name] = requireId(raw?.[name], name);
    if (raw.characterId !== undefined) identity.characterId = requireId(raw.characterId, 'characterId');
    return Object.freeze(identity);
}

export const branchKey = ({ chatId, messageId, swipeId }) => JSON.stringify([chatId, messageId, swipeId]);

export function revisionError(code) {
    return Object.assign(new Error(code), { code });
}

export function checkRevision(branch, expectedRevision, key) {
    requireId(key, 'idempotency key');
    if (branch.keys.has(key)) throw revisionError('DUPLICATE_KEY');
    if (branch.deleted) throw revisionError('TOMBSTONED');
    if (branch.revision !== expectedRevision) throw revisionError('STALE_REVISION');
}
