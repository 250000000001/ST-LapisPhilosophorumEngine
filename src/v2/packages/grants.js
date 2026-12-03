import { freezeData, validateManifest } from './manifest.js';

// Grants identify an installed digest. Updating the package requires a fresh grant.
export function createGrants() {
    const entries = new Map();
    return Object.freeze({
        grant(input, capability) {
            const manifest = validateManifest(input);
            if (!manifest.capabilities.includes(capability)) throw new Error('Undeclared capability');
            if (entries.get(manifest.id)?.digest !== manifest.digest) {
                entries.set(manifest.id, { digest: manifest.digest, capabilities: new Set() });
            }
            entries.get(manifest.id).capabilities.add(capability);
        },
        revoke(id, capability) {
            if (capability === undefined) return entries.delete(id);
            const entry = entries.get(id);
            if (!entry) return false;
            const removed = entry.capabilities.delete(capability);
            if (!entry.capabilities.size) entries.delete(id);
            return removed;
        },
        has(id, capability, digest) {
            const entry = entries.get(id);
            return Boolean(entry && (digest === undefined || digest === entry.digest) && entry.capabilities.has(capability));
        },
        snapshot() {
            return freezeData(Object.fromEntries([...entries.keys()].sort().map(id => {
                const { digest, capabilities } = entries.get(id);
                return [id, { digest, capabilities: [...capabilities].sort() }];
            })));
        },
    });
}
