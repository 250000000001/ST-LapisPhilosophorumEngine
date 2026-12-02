import { branchKey } from './revisions.js';

export const scopes = Object.freeze(['ephemeral', 'swipe', 'chat', 'character', 'global']);
export const isShared = scope => ['chat', 'character', 'global'].includes(scope);

export function bucketKey(identity, scope) {
    switch (scope) {
        case 'ephemeral':
        case 'swipe': return JSON.stringify([scope, branchKey(identity)]);
        case 'chat': return JSON.stringify([scope, identity.chatId]);
        case 'character':
            if (!identity.characterId) throw new Error('Missing characterId');
            return JSON.stringify([scope, identity.characterId]);
        case 'global': return JSON.stringify([scope]);
        default: throw new Error('Unknown state scope');
    }
}
