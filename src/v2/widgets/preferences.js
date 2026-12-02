import { copyJson, segments } from '../schema/paths.js';
import { freezeData } from '../packages/manifest.js';

export const PREF_SCOPES = Object.freeze(['ephemeral', 'draft', 'packageGlobal']);
export const DEFAULT_PREF_QUOTA_BYTES = 65536;

const PREF_SCOPE_SET = new Set(PREF_SCOPES);
const encoder = new TextEncoder();

function requireId(value, label) {
    if (typeof value !== 'string' || !value.trim() || value.length > 512) {
        throw new TypeError('Invalid ' + label);
    }
    return value.trim();
}

function byteSize(value) {
    return encoder.encode(JSON.stringify(value)).length;
}

function bucketInfo({ scope = 'draft', packageId, sessionId, chatId, swipeId } = {}) {
    if (!PREF_SCOPE_SET.has(scope)) throw new TypeError('Unknown preference scope: ' + scope);
    const pkg = requireId(packageId, 'packageId');
    if (scope === 'ephemeral') {
        return { scope, key: JSON.stringify([pkg, requireId(sessionId, 'sessionId')]) };
    }
    if (scope === 'draft') {
        return {
            scope,
            key: JSON.stringify([pkg, requireId(chatId, 'chatId'), requireId(swipeId, 'swipeId')]),
        };
    }
    return { scope, key: pkg };
}

function readNested(root, keys) {
    let cur = root;
    for (const key of keys) {
        if (!cur || typeof cur !== 'object' || Array.isArray(cur) || !Object.hasOwn(cur, key)) return undefined;
        cur = cur[key];
    }
    return cur;
}

function writeNested(root, keys, value) {
    if (!keys.length) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new TypeError('Root preference write requires a plain JSON object');
        }
        return copyJson(value);
    }
    const clone = copyJson(root);
    let cur = clone;
    for (let i = 0; i < keys.length - 1; i++) {
        const k = keys[i];
        if (!Object.hasOwn(cur, k) || !cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) {
            Object.defineProperty(cur, k, { value: {}, enumerable: true, configurable: true, writable: true });
        }
        cur = cur[k];
    }
    const leaf = keys.at(-1);
    Object.defineProperty(cur, leaf, { value: copyJson(value), enumerable: true, configurable: true, writable: true });
    return clone;
}

function deleteNested(root, keys) {
    if (!keys.length) return {};
    const clone = copyJson(root);
    let cur = clone;
    for (let i = 0; i < keys.length - 1; i++) {
        const k = keys[i];
        if (!Object.hasOwn(cur, k) || !cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) {
            return clone;
        }
        cur = cur[k];
    }
    delete cur[keys.at(-1)];
    return clone;
}

export function createWidgetPreferences({ quotaBytes = DEFAULT_PREF_QUOTA_BYTES, initial = null, onPersist } = {}) {
    if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 64) {
        throw new RangeError('Invalid preference quotaBytes');
    }
    const buckets = {
        ephemeral: new Map(),
        draft: new Map(),
        packageGlobal: new Map(),
    };

    if (initial && typeof initial === 'object') {
        for (const [k, v] of Object.entries(initial.drafts ?? {})) {
            const clean = copyJson(v);
            if (clean && typeof clean === 'object' && !Array.isArray(clean) && byteSize(clean) <= quotaBytes) {
                buckets.draft.set(k, clean);
            }
        }
        for (const [k, v] of Object.entries(initial.packageGlobal ?? {})) {
            const clean = copyJson(v);
            if (clean && typeof clean === 'object' && !Array.isArray(clean) && byteSize(clean) <= quotaBytes) {
                buckets.packageGlobal.set(k, clean);
            }
        }
    }

    function snapshot() {
        const drafts = {};
        for (const [k, v] of buckets.draft.entries()) drafts[k] = copyJson(v);
        const packageGlobal = {};
        for (const [k, v] of buckets.packageGlobal.entries()) packageGlobal[k] = copyJson(v);
        return freezeData({ drafts, packageGlobal });
    }

    function persistIfDurable(scope) {
        if (scope === 'ephemeral' || typeof onPersist !== 'function') return;
        onPersist(snapshot());
    }

    function commitBucket(scope, key, nextBucket) {
        const map = buckets[scope];
        const hadPrev = map.has(key);
        const prev = map.get(key);
        if (nextBucket && Object.keys(nextBucket).length > 0) {
            const bytes = byteSize(nextBucket);
            if (bytes > quotaBytes) {
                return freezeData({
                    ok: false,
                    code: 'QUOTA_EXCEEDED',
                    message: `Preference bucket exceeds ${quotaBytes} byte quota`,
                    bytes,
                });
            }
            map.set(key, nextBucket);
        } else {
            map.delete(key);
        }
        try {
            persistIfDurable(scope);
        } catch (error) {
            if (hadPrev) map.set(key, prev);
            else map.delete(key);
            return freezeData({ ok: false, code: 'PERSIST_FAILED', message: error.message });
        }
        return freezeData({ ok: true, bytes: nextBucket ? byteSize(nextBucket) : 0 });
    }

    function get(ctx, path = '', fallback = undefined) {
        const { scope, key } = bucketInfo(ctx);
        const keys = path === '' || path === undefined ? [] : segments(path);
        const bucket = buckets[scope].get(key);
        if (!bucket) return fallback === undefined ? undefined : freezeData(copyJson(fallback));
        const value = keys.length ? readNested(bucket, keys) : bucket;
        if (value === undefined) return fallback === undefined ? undefined : freezeData(copyJson(fallback));
        return freezeData(copyJson(value));
    }

    function set(ctx, path, value) {
        const { scope, key } = bucketInfo(ctx);
        const keys = path === '' || path === undefined ? [] : segments(path);
        const prev = buckets[scope].get(key) ?? {};
        const next = writeNested(prev, keys, value);
        return commitBucket(scope, key, next);
    }

    function remove(ctx, path = '') {
        const { scope, key } = bucketInfo(ctx);
        const keys = path === '' || path === undefined ? [] : segments(path);
        if (!buckets[scope].has(key)) return freezeData({ ok: true, bytes: 0 });
        const next = deleteNested(buckets[scope].get(key), keys);
        return commitBucket(scope, key, next);
    }

    function getBucket(ctx) {
        return get(ctx, '', {});
    }

    function clearSession(sessionId) {
        const sid = requireId(sessionId, 'sessionId');
        let cleared = 0;
        for (const bucketKey of [...buckets.ephemeral.keys()]) {
            const [, bucketSid] = JSON.parse(bucketKey);
            if (bucketSid === sid) {
                buckets.ephemeral.delete(bucketKey);
                cleared++;
            }
        }
        return cleared;
    }

    function clearDraft({ packageId, chatId, swipeId } = {}) {
        const { key } = bucketInfo({ scope: 'draft', packageId, chatId, swipeId });
        const deleted = buckets.draft.delete(key);
        if (deleted) persistIfDurable('draft');
        return deleted;
    }

    function clearPackage(packageId) {
        const pkg = requireId(packageId, 'packageId');
        let removed = 0;
        for (const k of [...buckets.ephemeral.keys()]) {
            if (JSON.parse(k)[0] === pkg) { buckets.ephemeral.delete(k); removed++; }
        }
        let durableChanged = false;
        for (const k of [...buckets.draft.keys()]) {
            if (JSON.parse(k)[0] === pkg) { buckets.draft.delete(k); removed++; durableChanged = true; }
        }
        if (buckets.packageGlobal.delete(pkg)) {
            removed++;
            durableChanged = true;
        }
        if (durableChanged) persistIfDurable('packageGlobal');
        return removed;
    }

    function usage(ctx) {
        const { scope, key } = bucketInfo(ctx);
        const bucket = buckets[scope].get(key);
        return freezeData({
            bytes: bucket ? byteSize(bucket) : 0,
            quotaBytes,
        });
    }

    return freezeData({
        get,
        set,
        remove,
        getBucket,
        clearSession,
        clearDraft,
        clearPackage,
        snapshot,
        usage,
    });
}
