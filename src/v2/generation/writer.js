import { normalizeCommands, segments } from '../schema/paths.js';

const owner = 'lpe-core-generation';
const ledger = '/lpe-generation';
const ledgerKey = ledger.slice(1);

function touchesLedger(path) {
    const parts = segments(path);
    return !parts.length || parts[0] === ledgerKey;
}

// The kernel's existing writer owns validation, rollback, persistence and replay.
// This private owner routes an accepted batch back to its actual schema owners.
export function createGenerationWriter(registry, permitted) {
    registry.register(owner, { version: 1, paths: {
        [ledger]: { scope: 'swipe', type: 'json', hidden: true, internal: true },
    } });
    let writing = false;

    function delegate(candidate, scope, path) {
        if (candidate !== owner || !writing) return candidate;
        return registry.describe(path, scope)?.owner;
    }

    return Object.freeze({
        registry: {
            ...registry,
            checkWrite(candidate, scope, path) {
                registry.checkWrite(delegate(candidate, scope, path), scope, path);
            },
            validate(candidate, scope, path, value, warnings) {
                return registry.validate(delegate(candidate, scope, path), scope, path, value, warnings);
            },
        },
        reservedOwner: owner,
        canPersist(candidate, scope) {
            return (candidate === owner && writing) || permitted(candidate, 'persist.' + scope);
        },
        rejectLedgerAccess(commands) {
            try {
                return normalizeCommands(commands).some(command =>
                    (command.op === 'test' && touchesLedger(command.path)) ||
                    (command.from !== undefined && touchesLedger(command.from)));
            } catch { return false; }
        },
        readLedger(runtime, identity) {
            return runtime.read(identity, 'swipe', ledger);
        },
        readPublic(runtime, identity, scope, path = '') {
            const keys = segments(path);
            if (keys[0] === ledgerKey) return undefined;
            const value = runtime.read(identity, scope, path);
            if (keys.length || !value || !Object.hasOwn(value, ledgerKey)) return value;
            return Object.freeze(Object.fromEntries(Object.entries(value).filter(([key]) => key !== ledgerKey)));
        },
        authorize(command, declaredOwner) {
            const { scope, path, from, op } = command;
            if (scope === 'ephemeral' || touchesLedger(path)) throw new Error('Reserved generation scope or path');
            const policy = registry.describe(path, scope);
            const packageId = policy?.owner;
            if (!packageId || packageId === owner || (declaredOwner && declaredOwner !== packageId) ||
                !permitted(packageId, 'state.write') ||
                (['character', 'global'].includes(scope) && !permitted(packageId, 'persist.' + scope))) {
                throw new Error('Missing generation path ownership or grant');
            }
            registry.checkWrite(packageId, scope, path);
            if (from !== undefined) {
                if (touchesLedger(from)) throw new Error('Reserved generation source path');
                registry.checkWrite(packageId, scope, from);
            }
        },
        commit(runtime, record, commands, acceptance) {
            if (writing) return { ok: false, code: 'BUSY' };
            writing = true;
            try {
                return runtime.propose({
                    identity: record.identity,
                    owner,
                    key: 'generation:' + record.generationId,
                    expectedRevision: record.branchRevision,
                    expectedScopeRevisions: record.sharedRevisions,
                    commands: [...commands, { scope: 'swipe', op: 'set', path: ledger, value: acceptance }],
                });
            } finally {
                writing = false;
            }
        },
    });
}
