import { canonicalJSON, freezeData, validateManifest } from './manifest.js';

export async function packageDigest({ manifest, data }) {
    const header = JSON.parse(canonicalJSON(manifest));
    delete header.digest;
    const bytes = new TextEncoder().encode(canonicalJSON({ manifest: header, data }));
    const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return 'sha256:' + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export async function importPackage(text) {
    if (typeof text !== 'string' || text.length > 4 * 1024 * 1024) throw new Error('Invalid package size');
    const bundle = JSON.parse(text);
    if (!bundle || Object.keys(bundle).length !== 2 || !Object.hasOwn(bundle, 'manifest') || !Object.hasOwn(bundle, 'data')) {
        throw new Error('Invalid package envelope');
    }
    const manifest = validateManifest(bundle.manifest);
    if (await packageDigest(bundle) !== manifest.digest) throw new Error('Package digest mismatch');
    return freezeData({ manifest, data: bundle.data });
}
