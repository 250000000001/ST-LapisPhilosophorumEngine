import { freezeData } from './manifest.js';
import { ENGINE_VERSION, resolvePackages } from './resolver.js';

export function createLockfile(manifests, grants, engineVersion = ENGINE_VERSION) {
    const packages = resolvePackages(manifests, engineVersion).map(m => ({
        id: m.id, version: m.version, digest: m.digest,
        grants: m.capabilities.filter(cap => grants?.has(m.id, cap, m.digest)).sort(),
    }));
    return freezeData({ format: 1, engineVersion, packages });
}
