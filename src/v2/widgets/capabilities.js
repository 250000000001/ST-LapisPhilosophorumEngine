import { pointer } from '../schema/paths.js';
import { freezeData } from '../packages/manifest.js';

export const CAPABILITY_POLICY_VERSION = 1;
export const SANDBOX_ATTR = 'allow-scripts';
export const FORBIDDEN_SANDBOX_TOKENS = Object.freeze([
    'allow-same-origin',
    'allow-forms',
    'allow-popups',
    'allow-top-navigation',
    'allow-top-navigation-by-user-activation',
    'allow-modals',
    'allow-downloads',
    'allow-pointer-lock',
    'allow-presentation',
]);

export const WIDGET_SURFACES = Object.freeze(['inline', 'drawer', 'modal', 'fullscreen']);
export const WIDGET_CAPABILITIES = Object.freeze([
    'state.read',
    'state.propose',
    'prefs.read',
    'prefs.write',
    'media.resolve',
    'ui.surface',
    'host.stageInput',
    'host.submitInput',
    'export.clipboard',
    'export.download',
]);

export const DEFAULT_RPC_LIMITS = Object.freeze({
    maxPayloadBytes: 65536,
    maxPayloadDepth: 14,
    maxPayloadNodes: 2048,
    maxRpcsPerSec: 40,
    maxResizesPerSec: 25,
    toastCooldownMs: 1500,
    submitCooldownMs: 300,
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const WIDGET_CAP_SET = new Set(WIDGET_CAPABILITIES);
const SURFACE_SET = new Set(WIDGET_SURFACES);
const MANIFEST_TO_WIDGET_CAP = new Map([
    ['host.stage-input', 'host.stageInput'],
    ['host.submit-input', 'host.submitInput'],
]);
const WIDGET_TO_MANIFEST_CAP = new Map([
    ['host.stageInput', 'host.stage-input'],
    ['host.submitInput', 'host.submit-input'],
]);

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function toManifestCapability(capability) {
    return WIDGET_TO_MANIFEST_CAP.get(capability) ?? capability;
}

export function normalizeWidgetCapability(capability) {
    if (typeof capability !== 'string') throw new TypeError('Invalid widget capability');
    const normalized = MANIFEST_TO_WIDGET_CAP.get(capability) ?? capability;
    if (!WIDGET_CAP_SET.has(normalized)) {
        throw new TypeError('Unknown widget capability: ' + capability);
    }
    return normalized;
}

export function validateSandboxAttribute(value) {
    if (typeof value !== 'string' || value.trim() !== SANDBOX_ATTR) {
        throw new Error('Widget iframe sandbox must strictly equal "allow-scripts"');
    }
    return SANDBOX_ATTR;
}

function parseIpv4Part(part) {
    if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16);
    if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8);
    if (/^(0|[1-9]\d*)$/.test(part)) return Number(part);
    return NaN;
}

function parseIpv4Octets(hostname) {
    const parts = hostname.split('.');
    if (parts.length < 1 || parts.length > 4 || parts.some(p => !p.length)) return null;
    const nums = parts.map(parseIpv4Part);
    if (nums.some(n => !Number.isInteger(n) || n < 0)) return null;

    let value;
    if (nums.length === 1) {
        if (nums[0] > 0xffffffff) return null;
        value = nums[0];
    } else if (nums.length === 2) {
        if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
        value = ((nums[0] << 24) | nums[1]) >>> 0;
    } else if (nums.length === 3) {
        if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
        value = ((nums[0] << 24) | (nums[1] << 16) | nums[2]) >>> 0;
    } else {
        if (nums.some(n => n > 0xff)) return null;
        value = ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
    }
    return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function isPrivateIpv4Octets([a, b, c]) {
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
}

function parseIpv6Groups(rawHost) {
    if (rawHost.includes('%')) return null;
    const parts = rawHost.split('::');
    if (parts.length > 2) return null;
    const expandHalf = half => {
        if (!half) return [];
        const tokens = half.split(':');
        const out = [];
        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (tok.includes('.')) {
                if (i !== tokens.length - 1) return null;
                const octets = parseIpv4Octets(tok);
                if (!octets) return null;
                out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
            } else {
                if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
                out.push(Number.parseInt(tok, 16));
            }
        }
        return out;
    };
    const left = expandHalf(parts[0]);
    if (!left) return null;
    if (parts.length === 1) return left.length === 8 ? left : null;
    const right = expandHalf(parts[1]);
    if (!right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array(missing).fill(0), ...right];
}

export function isPrivateOrLoopbackHost(rawHostname) {
    if (typeof rawHostname !== 'string') return true;
    let host = rawHostname.trim().toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    host = host.replace(/\.+$/, '');
    if (!host) return true;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
        host.endsWith('.internal') || host.endsWith('.arpa')) {
        return true;
    }

    if (host.includes(':')) {
        const groups = parseIpv6Groups(host);
        if (!groups) return true;
        const allZero = groups.every(g => g === 0);
        const isLoopback = groups.slice(0, 7).every(g => g === 0) && groups[7] === 1;
        if (allZero || isLoopback) return true;
        if ((groups[0] & 0xfe00) === 0xfc00) return true;
        if ((groups[0] & 0xffc0) === 0xfe80) return true;
        if ((groups[0] & 0xff00) === 0xff00) return true;
        const isMappedIpv4 = groups.slice(0, 5).every(g => g === 0) && (groups[5] === 0xffff || groups[5] === 0);
        if (isMappedIpv4) {
            return isPrivateIpv4Octets([
                (groups[6] >>> 8) & 0xff,
                groups[6] & 0xff,
                (groups[7] >>> 8) & 0xff,
                groups[7] & 0xff,
            ]);
        }
        return false;
    }

    const ipv4 = parseIpv4Octets(host);
    if (ipv4) return isPrivateIpv4Octets(ipv4);

    return !host.includes('.');
}

export function normalizeAllowedHttpsOrigin(origin) {
    if (typeof origin !== 'string' || !origin.trim() || /[\x00-\x1f\x7f\s]/.test(origin.trim())) {
        throw new TypeError('Invalid media/font origin');
    }
    let parsed;
    try {
        parsed = new URL(origin.trim());
    } catch {
        throw new TypeError('Invalid media/font origin URL: ' + origin);
    }
    if (parsed.protocol !== 'https:') throw new Error('Only HTTPS origins may be allowlisted');
    if (parsed.username || parsed.password) throw new Error('Origin must not include credentials');
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
        throw new Error('Allowed origin must be an origin without path, query, or hash');
    }
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
        throw new Error('Private or loopback origin is forbidden: ' + parsed.hostname);
    }
    return parsed.origin;
}

export function createCapabilityPolicy({
    packageId,
    mountId,
    chatId,
    branchRevision = 0,
    capabilities = [],
    readPaths = [''],
    proposePaths = [],
    mediaOrigins = [],
    fontOrigins = [],
    surfaces = ['inline'],
} = {}) {
    if (typeof packageId !== 'string' || !packageId.trim()) throw new TypeError('Invalid packageId');
    if (typeof mountId !== 'string' || !mountId.trim()) throw new TypeError('Invalid mountId');
    if (typeof chatId !== 'string' || !chatId.trim()) throw new TypeError('Invalid chatId');
    if (!Number.isSafeInteger(branchRevision) || branchRevision < 0) {
        throw new RangeError('Invalid branchRevision');
    }
    if (!Array.isArray(capabilities)) throw new TypeError('Expected capabilities array');
    if (!Array.isArray(readPaths)) throw new TypeError('Expected readPaths array');
    if (!Array.isArray(proposePaths)) throw new TypeError('Expected proposePaths array');
    if (!Array.isArray(mediaOrigins)) throw new TypeError('Expected mediaOrigins array');
    if (!Array.isArray(fontOrigins)) throw new TypeError('Expected fontOrigins array');
    if (!Array.isArray(surfaces) || !surfaces.length) throw new TypeError('Expected non-empty surfaces array');

    const normalizedCaps = [...new Set(capabilities.map(normalizeWidgetCapability))];
    const normalizedReadPaths = [...new Set(readPaths.map(p => pointer(p)))];
    const normalizedProposePaths = [...new Set(proposePaths.map(p => pointer(p)))];
    const normalizedMediaOrigins = [...new Set(mediaOrigins.map(normalizeAllowedHttpsOrigin))];
    const normalizedFontOrigins = [...new Set(fontOrigins.map(normalizeAllowedHttpsOrigin))];
    const normalizedSurfaces = [...new Set(surfaces.map(surface => {
        if (!SURFACE_SET.has(surface)) throw new TypeError('Unknown widget surface: ' + surface);
        return surface;
    }))];

    return freezeData({
        version: CAPABILITY_POLICY_VERSION,
        sandbox: SANDBOX_ATTR,
        packageId: packageId.trim(),
        mountId: mountId.trim(),
        chatId: chatId.trim(),
        branchRevision,
        capabilities: normalizedCaps,
        readPaths: normalizedReadPaths,
        proposePaths: normalizedProposePaths,
        mediaOrigins: normalizedMediaOrigins,
        fontOrigins: normalizedFontOrigins,
        surfaces: normalizedSurfaces,
    });
}

export function isPathUnderPrefix(targetPath, allowedPrefix) {
    const target = pointer(targetPath);
    const prefix = pointer(allowedPrefix);
    if (prefix === '') return true;
    return target === prefix || target.startsWith(prefix + '/');
}

export function checkCapability(policy, capability, { path, surface, hasHostGrant } = {}) {
    if (!policy || !Array.isArray(policy.capabilities)) {
        return Object.freeze({ ok: false, code: 'CAPABILITY_DENIED', message: 'Missing capability policy' });
    }
    let normalized;
    try {
        normalized = normalizeWidgetCapability(capability);
    } catch (error) {
        return Object.freeze({ ok: false, code: 'CAPABILITY_DENIED', message: error.message });
    }

    if (!policy.capabilities.includes(normalized)) {
        return Object.freeze({ ok: false, code: 'CAPABILITY_DENIED', message: 'Policy denies capability: ' + normalized });
    }
    if (typeof hasHostGrant === 'function') {
        const manifestCap = toManifestCapability(normalized);
        if (!hasHostGrant(policy.packageId, normalized) && !hasHostGrant(policy.packageId, manifestCap)) {
            return Object.freeze({ ok: false, code: 'CAPABILITY_DENIED', message: 'Host grant missing: ' + normalized });
        }
    }
    if (normalized === 'state.read' && path !== undefined) {
        let target;
        try { target = pointer(path); } catch (error) {
            return Object.freeze({ ok: false, code: 'PATH_DENIED', message: error.message });
        }
        if (!policy.readPaths.some(prefix => isPathUnderPrefix(target, prefix))) {
            return Object.freeze({ ok: false, code: 'PATH_DENIED', message: 'Read path denied: ' + target });
        }
    }
    if (normalized === 'state.propose' && path !== undefined) {
        let target;
        try { target = pointer(path); } catch (error) {
            return Object.freeze({ ok: false, code: 'PATH_DENIED', message: error.message });
        }
        if (!policy.proposePaths.length || !policy.proposePaths.some(prefix => isPathUnderPrefix(target, prefix))) {
            return Object.freeze({ ok: false, code: 'PATH_DENIED', message: 'Propose path denied: ' + target });
        }
    }
    if (normalized === 'ui.surface' && surface !== undefined) {
        if (!Array.isArray(policy.surfaces) || !policy.surfaces.includes(surface)) {
            return Object.freeze({ ok: false, code: 'SURFACE_DENIED', message: 'Surface denied: ' + surface });
        }
    }
    return Object.freeze({ ok: true });
}

export function buildWidgetCsp(policy = {}, { hasHostGrant } = {}) {
    const caps = Array.isArray(policy.capabilities) ? policy.capabilities : [];
    const mediaGranted = caps.includes('media.resolve') &&
        (!hasHostGrant || hasHostGrant(policy.packageId, 'media.resolve'));

    // Remote URLs are fetched by the host broker. Direct requests would bypass
    // its credential, redirect, size and integrity checks.
    const imgSrc = mediaGranted ? 'data:' : "'none'";

    return [
        "default-src 'none'",
        "script-src 'unsafe-inline' blob:",
        "style-src 'unsafe-inline'",
        `img-src ${imgSrc}`,
        "font-src 'none'",
        "media-src 'none'",
        "worker-src 'none'",
        "child-src 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "connect-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
    ].join('; ') + ';';
}

export function buildWidgetCspMeta(policy = {}, options = {}) {
    return `<meta http-equiv="Content-Security-Policy" content="${buildWidgetCsp(policy, options)}">`;
}

export function inspectPayload(value, limits = DEFAULT_RPC_LIMITS) {
    const maxDepth = limits.maxPayloadDepth ?? DEFAULT_RPC_LIMITS.maxPayloadDepth;
    const maxNodes = limits.maxPayloadNodes ?? DEFAULT_RPC_LIMITS.maxPayloadNodes;
    const maxBytes = limits.maxPayloadBytes ?? DEFAULT_RPC_LIMITS.maxPayloadBytes;
    const state = { nodes: 0 };

    function walk(node, depth) {
        if (depth > maxDepth) return { ok: false, code: 'PAYLOAD_TOO_DEEP', message: 'Payload exceeds depth cap' };
        state.nodes++;
        if (state.nodes > maxNodes) return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Payload exceeds node cap' };

        if (node === null || typeof node === 'string' || typeof node === 'boolean') return { ok: true };
        if (typeof node === 'number') {
            return Number.isFinite(node)
                ? { ok: true }
                : { ok: false, code: 'INVALID_PAYLOAD', message: 'Non-finite number in payload' };
        }
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) {
                const sub = walk(node[i], depth + 1);
                if (!sub.ok) return sub;
            }
            return { ok: true };
        }
        if (!isPlainRecord(node)) {
            return { ok: false, code: 'INVALID_PAYLOAD', message: 'Unsupported object prototype in payload' };
        }
        for (const key of Object.getOwnPropertyNames(node)) {
            if (FORBIDDEN_KEYS.has(key)) {
                return { ok: false, code: 'FORBIDDEN_KEY', message: 'Forbidden key in payload: ' + key };
            }
            const sub = walk(node[key], depth + 1);
            if (!sub.ok) return sub;
        }
        return { ok: true };
    }

    const walked = walk(value, 0);
    if (!walked.ok) return walked;
    let json;
    try {
        json = JSON.stringify(value ?? null);
    } catch {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Unserializable payload' };
    }
    const bytes = new TextEncoder().encode(json).length;
    if (bytes > maxBytes) {
        return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Payload exceeds byte cap' };
    }
    return { ok: true, bytes };
}

export function validateRpcEnvelope(envelope, limits = DEFAULT_RPC_LIMITS) {
    if (!isPlainRecord(envelope)) {
        return { ok: false, code: 'INVALID_ENVELOPE', message: 'Expected plain RPC envelope object' };
    }
    for (const key of Object.getOwnPropertyNames(envelope)) {
        if (FORBIDDEN_KEYS.has(key)) {
            return { ok: false, code: 'FORBIDDEN_KEY', message: 'Forbidden envelope key: ' + key };
        }
    }
    if (typeof envelope.channel !== 'string' || !envelope.channel.trim() || envelope.channel.length > 64) {
        return { ok: false, code: 'INVALID_ENVELOPE', message: 'Invalid RPC channel' };
    }
    if (typeof envelope.token !== 'string' || !envelope.token.trim() || envelope.token.length > 256) {
        return { ok: false, code: 'INVALID_ENVELOPE', message: 'Invalid RPC token' };
    }
    if (typeof envelope.method !== 'string' || !envelope.method.trim() || envelope.method.length > 64) {
        return { ok: false, code: 'INVALID_ENVELOPE', message: 'Invalid RPC method' };
    }
    if (envelope.id !== undefined && envelope.id !== null) {
        if (!['string', 'number'].includes(typeof envelope.id) || String(envelope.id).length > 64) {
            return { ok: false, code: 'INVALID_ENVELOPE', message: 'Invalid RPC request id' };
        }
    }
    if (envelope.payload !== undefined) {
        const checked = inspectPayload(envelope.payload, limits);
        if (!checked.ok) return checked;
    }
    return { ok: true };
}

export function createRateLimiter(limits = DEFAULT_RPC_LIMITS, now = Date.now) {
    const merged = { ...DEFAULT_RPC_LIMITS, ...limits };
    const rpcTimestamps = [];
    const resizeTimestamps = [];
    let lastToastAt = -Infinity;
    let lastSubmitAt = -Infinity;

    function trimWindow(bucket, ts) {
        while (bucket.length && ts - bucket[0] >= 1000) bucket.shift();
    }

    return {
        allow(method) {
            const ts = now();
            if (method === 'resize' || method === 'ui.resize') {
                trimWindow(resizeTimestamps, ts);
                if (resizeTimestamps.length >= merged.maxResizesPerSec) {
                    return { ok: false, code: 'RATE_LIMITED', message: 'Resize rate limit exceeded' };
                }
                resizeTimestamps.push(ts);
                return { ok: true };
            }
            trimWindow(rpcTimestamps, ts);
            if (rpcTimestamps.length >= merged.maxRpcsPerSec) {
                return { ok: false, code: 'RATE_LIMITED', message: 'RPC rate limit exceeded' };
            }
            if (method === 'toast' || method === 'ui.toast') {
                if (ts - lastToastAt < merged.toastCooldownMs) {
                    return { ok: false, code: 'RATE_LIMITED', message: 'Toast cooldown active' };
                }
                lastToastAt = ts;
            }
            if (method === 'submitInput' || method === 'host.submitInput') {
                if (ts - lastSubmitAt < merged.submitCooldownMs) {
                    return { ok: false, code: 'RATE_LIMITED', message: 'Submit cooldown active' };
                }
                lastSubmitAt = ts;
            }
            rpcTimestamps.push(ts);
            return { ok: true };
        },
        resetSubmitCooldown() {
            lastSubmitAt = -Infinity;
        },
    };
}
