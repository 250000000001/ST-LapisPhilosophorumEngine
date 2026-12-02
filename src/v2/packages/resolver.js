import { satisfies, validateManifest } from './manifest.js';

export const ENGINE_VERSION = '2.0.0-beta.1';

export function resolvePackages(input, engineVersion = ENGINE_VERSION) {
    if (!Array.isArray(input) || input.length > 256) throw new Error('Package limit exceeded');
    const packages = input.map(validateManifest).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const providers = new Map();
    for (const m of packages) {
        if (!satisfies(engineVersion, m.engine)) throw new Error('Incompatible engine: ' + m.id);
        for (const feature of [m.id, ...m.provides]) {
            if (providers.has(feature)) throw new Error('Conflicting provider: ' + feature);
            providers.set(feature, m);
        }
    }
    const loaded = new Set(), visiting = new Set(), order = [];
    function visit(m) {
        if (loaded.has(m)) return;
        if (visiting.has(m)) throw new Error('Dependency cycle: ' + m.id);
        visiting.add(m);
        for (const feature of m.conflicts) {
            if (providers.has(feature)) throw new Error('Package conflict: ' + feature);
        }
        for (const id of Object.keys(m.requires).sort()) {
            const dependency = providers.get(id);
            if (!dependency || !satisfies(dependency.version, m.requires[id])) throw new Error('Unsatisfied dependency: ' + id);
            visit(dependency);
        }
        visiting.delete(m);
        loaded.add(m);
        order.push(m);
    }
    packages.forEach(visit);
    return Object.freeze(order);
}
