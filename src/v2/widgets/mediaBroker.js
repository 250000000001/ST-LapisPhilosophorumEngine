import { freezeData } from '../packages/manifest.js';
import { isPrivateOrLoopbackHost, normalizeAllowedHttpsOrigin } from './capabilities.js';

export const ALLOWED_DATA_IMAGE_MIMES = Object.freeze([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/avif',
]);
export const DEFAULT_MAX_MEDIA_BYTES = 2 * 1024 * 1024;
export const SANITIZED_IMAGE_ATTRS = Object.freeze({
    referrerpolicy: 'no-referrer',
    loading: 'lazy',
    decoding: 'async',
});

const ALLOWED_DATA_MIME_SET = new Set(ALLOWED_DATA_IMAGE_MIMES);
const HEX_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const SRI_DIGEST_RE = /^sha256-[A-Za-z0-9+/]{43}=?$/;

export function validateDigestFormat(digest) {
    if (typeof digest !== 'string') return false;
    return HEX_DIGEST_RE.test(digest) || SRI_DIGEST_RE.test(digest);
}

function decodeBase64(b64) {
    if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
        return null;
    }
    try {
        const bin = globalThis.atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
    } catch {
        return null;
    }
}

function encodeBase64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return globalThis.btoa(bin);
}

export async function verifyBytesDigest(bytes, expectedDigest) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array bytes');
    if (!validateDigestFormat(expectedDigest)) throw new TypeError('Invalid SHA-256 digest format');
    const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const hashBytes = new Uint8Array(hashBuffer);
    if (expectedDigest.startsWith('sha256:')) {
        const hex = 'sha256:' + Array.from(hashBytes, b => b.toString(16).padStart(2, '0')).join('');
        return hex === expectedDigest;
    }
    const sri = 'sha256-' + encodeBase64(hashBytes);
    return sri.replace(/=+$/, '') === expectedDigest.replace(/=+$/, '');
}

function fail(code, message) {
    return freezeData({ ok: false, code, message });
}

export function validateMediaSource(src, {
    packageRoot = '',
    allowedOrigins = [],
    maxBytes = DEFAULT_MAX_MEDIA_BYTES,
    allowDataImages = true,
} = {}) {
    if (typeof src !== 'string') return fail('INVALID_SOURCE', 'Expected string media source');
    const trimmed = src.trim();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
        return fail('INVALID_SOURCE', 'Media source contains empty or control characters');
    }
    if (trimmed.startsWith('//')) return fail('FORBIDDEN_PROTOCOL_RELATIVE', 'Protocol-relative media URLs are forbidden');
    if (trimmed.includes('\\')) return fail('PATH_TRAVERSAL', 'Backslashes are forbidden in media references');

    const normalizedOrigins = new Set();
    for (const origin of allowedOrigins) {
        normalizedOrigins.add(normalizeAllowedHttpsOrigin(origin));
    }

    const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmed);
    if (schemeMatch) {
        const scheme = schemeMatch[1].toLowerCase();
        if (scheme === 'data') {
            if (!allowDataImages) return fail('DATA_IMAGES_DISABLED', 'Data image URLs are disabled');
            const dataMatch = /^data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(trimmed);
            if (!dataMatch) {
                return fail('UNSUPPORTED_DATA_URL', 'Only base64-encoded raster image data URLs are permitted');
            }
            const mime = dataMatch[1].toLowerCase();
            if (!ALLOWED_DATA_MIME_SET.has(mime)) {
                return fail('UNSUPPORTED_DATA_MIME', 'Forbidden data image MIME type: ' + mime);
            }
            if (dataMatch[2].length > Math.ceil(maxBytes / 3) * 4) {
                return fail('BYTES_EXCEEDED', 'Embedded media exceeds byte cap');
            }
            const bytes = decodeBase64(dataMatch[2]);
            if (!bytes) return fail('INVALID_DATA_URL', 'Malformed base64 image payload');
            if (bytes.length > maxBytes) {
                return fail('BYTES_EXCEEDED', 'Embedded media exceeds byte cap');
            }
            return freezeData({
                ok: true,
                kind: 'data',
                src: trimmed,
                mime,
                bytes: bytes.length,
                attrs: SANITIZED_IMAGE_ATTRS,
            });
        }

        if (scheme !== 'https') {
            return fail('FORBIDDEN_SCHEME', 'Forbidden media URL scheme: ' + scheme);
        }

        const afterScheme = trimmed.slice(8);
        const authority = afterScheme.split(/[/?#]/, 1)[0];
        if (authority.includes('@')) {
            return fail('CREDENTIALED_URL', 'Credentialed URLs are forbidden');
        }
        let parsed;
        try {
            parsed = new URL(trimmed);
        } catch {
            return fail('INVALID_URL', 'Malformed HTTPS media URL');
        }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
            return fail('CREDENTIALED_URL', 'Credentialed or non-HTTPS URLs are forbidden');
        }
        if (isPrivateOrLoopbackHost(parsed.hostname)) {
            return fail('PRIVATE_NETWORK_DENIED', 'Loopback and private network media URLs are forbidden');
        }
        if (parsed.pathname.split('/').some(seg => seg === '..' || /^%2e%2e$/i.test(seg))) {
            return fail('PATH_TRAVERSAL', 'Path traversal in media URL is forbidden');
        }
        if (!normalizedOrigins.has(parsed.origin)) {
            return fail('ORIGIN_DENIED', 'Media origin not allowlisted: ' + parsed.origin);
        }
        return freezeData({
            ok: true,
            kind: 'https',
            src: parsed.href,
            origin: parsed.origin,
            path: parsed.pathname,
            attrs: SANITIZED_IMAGE_ATTRS,
        });
    }

    if (trimmed.startsWith('/') || trimmed.startsWith('~') || /[?#]/.test(trimmed) || /%2e|%2f|%5c/i.test(trimmed)) {
        return fail('PATH_TRAVERSAL', 'Unsafe local media path');
    }
    const rawSegments = trimmed.split('/');
    while (rawSegments[0] === '.') rawSegments.shift();
    if (!rawSegments.length || rawSegments.some(seg => !seg || seg === '.' || seg === '..')) {
        return fail('PATH_TRAVERSAL', 'Path traversal or empty segment in local media path');
    }
    const cleanRel = rawSegments.join('/');
    const rootClean = String(packageRoot || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const resolvedSrc = rootClean ? `${rootClean}/${cleanRel}` : cleanRel;

    return freezeData({
        ok: true,
        kind: 'local',
        src: resolvedSrc,
        path: cleanRel,
        attrs: SANITIZED_IMAGE_ATTRS,
    });
}

function rasterMime(bytes) {
    const starts = (...signature) => signature.every((byte, i) => bytes[i] === byte);
    const has = (offset, text) => [...text].every((ch, i) => bytes[offset + i] === ch.charCodeAt(0));
    if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return 'image/png';
    if (starts(255, 216, 255)) return 'image/jpeg';
    if (has(0, 'GIF87a') || has(0, 'GIF89a')) return 'image/gif';
    if (has(0, 'RIFF') && has(8, 'WEBP')) return 'image/webp';
    if (has(4, 'ftyp') && (has(8, 'avif') || has(8, 'avis'))) return 'image/avif';
    return null;
}

function mediaError(code, message) {
    return Object.assign(new Error(message), { code });
}

async function readRasterBytes(response, cap) {
    const declared = response.headers.get('content-length');
    if (declared !== null && Number(declared) > cap) {
        await response.body?.cancel();
        throw mediaError('BYTES_EXCEEDED', 'Media exceeds byte cap');
    }
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!ALLOWED_DATA_MIME_SET.has(mime) || !response.body?.getReader) {
        await response.body?.cancel();
        throw mediaError('INVALID_RASTER', 'Expected a streamed raster response');
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > cap) {
                await reader.cancel();
                throw mediaError('BYTES_EXCEEDED', 'Media exceeds byte cap');
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return { mime, bytes };
}

export function createMediaBroker({
    allowedOriginsByPackage = {},
    packageRoots = {},
    assetDigests = {},
    defaultMaxBytes = DEFAULT_MAX_MEDIA_BYTES,
    fetchImpl = globalThis.fetch,
    localBaseUrl,
    maxRedirects = 3,
} = {}) {
    if (!Number.isSafeInteger(defaultMaxBytes) || defaultMaxBytes < 1 ||
        !Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 5) throw new RangeError('Invalid media limits');
    function buildCandidates({ runtimeOverride, configuredSrc, packageLocalFallback, placeholder }) {
        return [
            { stage: 'runtimeOverride', raw: runtimeOverride },
            { stage: 'configuredSrc', raw: configuredSrc },
            { stage: 'packageLocalFallback', raw: packageLocalFallback },
            { stage: 'placeholder', raw: placeholder },
        ].filter(item => typeof item.raw === 'string' && item.raw.trim() !== '');
    }

    function resolveBase(request = {}) {
        const {
            packageId = '',
            allowedOrigins,
            expectedDigest,
            maxBytes = defaultMaxBytes,
            allowDataImages = true,
        } = request;
        if (expectedDigest !== undefined && !validateDigestFormat(expectedDigest)) {
            return {
                done: true,
                result: freezeData({ ok: false, code: 'INVALID_DIGEST', message: 'Invalid expected SHA-256 digest', diagnostics: [] }),
            };
        }
        const configuredOrigins = packageId ? allowedOriginsByPackage[packageId] : undefined;
        const origins = configuredOrigins && allowedOrigins
            ? allowedOrigins.filter(origin => configuredOrigins.includes(origin))
            : allowedOrigins ?? configuredOrigins ?? [];
        const packageRoot = packageId ? packageRoots[packageId] ?? '' : '';
        const candidates = buildCandidates(request);
        const diagnostics = [];

        return { done: false, packageId, expectedDigest, origins, packageRoot, maxBytes: Number.isSafeInteger(maxBytes) && maxBytes > 0 ? Math.min(defaultMaxBytes, maxBytes) : defaultMaxBytes, allowDataImages, candidates, diagnostics };
    }

    function lookupRegisteredDigest(packageId, validated) {
        return assetDigests[`${packageId}:${validated.src}`] ??
            assetDigests[validated.src] ??
            (validated.path ? assetDigests[`${packageId}:${validated.path}`] ?? assetDigests[validated.path] : undefined);
    }

    function resolve(request = {}) {
        const ctx = resolveBase(request);
        if (ctx.done) return ctx.result;

        for (const candidate of ctx.candidates) {
            const validated = validateMediaSource(candidate.raw, {
                packageRoot: ctx.packageRoot,
                allowedOrigins: ctx.origins,
                maxBytes: ctx.maxBytes,
                allowDataImages: ctx.allowDataImages,
            });
            if (!validated.ok) {
                ctx.diagnostics.push({ stage: candidate.stage, code: validated.code, message: validated.message });
                continue;
            }
            const registeredDigest = lookupRegisteredDigest(ctx.packageId, validated);
            if (ctx.expectedDigest && registeredDigest && registeredDigest !== ctx.expectedDigest) {
                ctx.diagnostics.push({ stage: candidate.stage, code: 'DIGEST_MISMATCH', message: 'Asset digest mismatch' });
                continue;
            }
            return freezeData({
                ok: true,
                stage: candidate.stage,
                kind: validated.kind,
                src: validated.src,
                attrs: validated.attrs,
                ...(validated.mime ? { mime: validated.mime } : {}),
                ...(validated.bytes !== undefined ? { bytes: validated.bytes } : {}),
                ...(registeredDigest || ctx.expectedDigest ? { digest: registeredDigest ?? ctx.expectedDigest } : {}),
                maxBytes: ctx.maxBytes,
                diagnostics: ctx.diagnostics,
            });
        }

        const last = ctx.diagnostics.at(-1);
        return freezeData({
            ok: false,
            code: last?.code ?? 'MEDIA_NOT_FOUND',
            message: last?.message ?? 'No valid media candidate resolved',
            diagnostics: ctx.diagnostics,
        });
    }

    async function fetchRaster(validated, ctx) {
        let url = validated.src;
        if (validated.kind === 'local') {
            if (!localBaseUrl || !ctx.packageRoot) throw mediaError('MEDIA_UNAVAILABLE', 'Package root is unavailable');
            url = new URL(url, localBaseUrl).href;
        }
        const local = validated.kind === 'local';
        for (let redirects = 0; ; redirects++) {
            const response = await fetchImpl(url, { credentials: 'omit', redirect: 'manual',
                referrerPolicy: 'no-referrer', signal: ctx.signal });
            if (response.redirected || response.type === 'opaqueredirect') {
                await response.body?.cancel();
                throw mediaError('REDIRECT_DENIED', 'Media redirect target cannot be validated');
            }
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                await response.body?.cancel();
                const location = response.headers.get('location');
                if (local || !location || redirects >= maxRedirects) {
                    throw mediaError('REDIRECT_DENIED', 'Media redirect denied or limit reached');
                }
                const next = validateMediaSource(new URL(location, url).href, { allowedOrigins: ctx.origins });
                if (!next.ok || next.kind !== 'https') throw mediaError(next.code ?? 'REDIRECT_DENIED', 'Media redirect target denied');
                url = next.src;
                continue;
            }
            if (!response.ok) {
                await response.body?.cancel();
                throw mediaError('MEDIA_UNAVAILABLE', 'Raster request failed');
            }
            return readRasterBytes(response, ctx.maxBytes);
        }
    }

    async function resolveMediaBytes(request = {}) {
        const ctx = resolveBase(request);
        if (ctx.done) return ctx.result;
        ctx.signal = AbortSignal.timeout(10000);
        for (const candidate of ctx.candidates) {
            try {
                const validated = validateMediaSource(candidate.raw, {
                    packageRoot: ctx.packageRoot, allowedOrigins: ctx.origins,
                    maxBytes: ctx.maxBytes, allowDataImages: ctx.allowDataImages,
                });
                if (!validated.ok) throw mediaError(validated.code, validated.message);
                const registered = lookupRegisteredDigest(ctx.packageId, validated);
                if (registered && ctx.expectedDigest && registered !== ctx.expectedDigest) {
                    throw mediaError('DIGEST_MISMATCH', 'Requested digest differs from configured pin');
                }
                const digest = registered ?? ctx.expectedDigest;
                const { bytes, mime } = validated.kind === 'data'
                    ? { bytes: decodeBase64(validated.src.split(',')[1]), mime: validated.mime }
                    : await fetchRaster(validated, ctx);
                if (rasterMime(bytes) !== mime) throw mediaError('INVALID_RASTER', 'Raster bytes do not match their declared MIME type');
                if (digest && !(await verifyBytesDigest(bytes, digest))) {
                    throw mediaError('DIGEST_MISMATCH', 'Raster bytes do not match the SHA-256 pin');
                }
                return freezeData({
                    ok: true, stage: candidate.stage, kind: 'data', mime, bytes: bytes.length,
                    src: 'data:' + mime + ';base64,' + encodeBase64(bytes),
                    ...(digest ? { digest } : {}), attrs: SANITIZED_IMAGE_ATTRS, diagnostics: ctx.diagnostics,
                });
            } catch (error) {
                ctx.diagnostics.push({ stage: candidate.stage, code: error.code ?? 'MEDIA_UNAVAILABLE',
                    message: error.code ? error.message : 'Raster request failed' });
            }
        }
        const last = ctx.diagnostics.at(-1);
        return freezeData({ ok: false, code: last?.code ?? 'MEDIA_NOT_FOUND',
            message: last?.message ?? 'No valid media candidate resolved', diagnostics: ctx.diagnostics });
    }

    return freezeData({ resolve, resolveAsync: resolveMediaBytes, resolveMediaBytes });
}
