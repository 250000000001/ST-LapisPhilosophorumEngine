import { freezeData } from '../packages/manifest.js';
import { stripLeakedStateBlocks } from '../../stateLeak.js';

export { stripLeakedStateBlocks };

const tags = new Set(['think', 'thinking', 'internal_states', 'lpe_tail', 'vexa_tail',
    'lpe_receipt', 'vexa_receipt', 'state:vent', 'updatevariable', 'jsonpatch', 'update',
    'analysis', 'lpe_choices', 'vexa_choices', 'state:world', 'state:locations', 'state:entity_state',
    'state:onscreen', 'state:offscreen_agendas', 'state:entitymem', 'state:thoughts', 'state:dam',
    'state:pair', 'state:tracks', 'state:arc', 'state:chekhov', 'state:inv', 'state:story_notes',
    'state:notebook', 'state:custom_trackers', 'state:health', 'state_bar', 'action_info']);
const maxReplyChars = 2097152;
const markup = /<(\/?)([a-z_][a-z0-9_:-]*)(?=[\s/>]|$)(?:[^<>]*?>|[^<>]*)/iy;
const partial = /^<\/?([a-z_][a-z0-9_:-]*)?$/i;
const marker = /<!--[\s\u2800]*GFX_(START|END)[\s\u2800]*-->/iy;

// Exact code-unit fingerprint for edit correlation. It is not a signature.
export function fingerprint(text) {
    if (typeof text !== 'string' || text.length > maxReplyChars) throw new RangeError('Invalid reply size');
    let hash = 0xcbf29ce484222325n;
    for (let i = 0; i < text.length; i++) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n);
    }
    return 'fnv64:' + hash.toString(16).padStart(16, '0') + ':' + text.length;
}

function receiptLines(text) {
    return text.split(/\r?\n/).flatMap(line => {
        const match = /^\s*([a-z_][a-z0-9_]*)\s*:\s*(.*?)\s*$/i.exec(line);
        return match ? [{ name: match[1].toLowerCase(), value: match[2] }] : [];
    }).slice(0, 32);
}

function decodeJson(text) {
    try { return JSON.parse(text); } catch { return null; }
}

export function parseEnvelope(text) {
    const textHash = fingerprint(text);
    const stack = [];
    const parts = [];
    const reasoning = [];
    const updateVariable = [];
    let inlineSnapshot = null;
    let lpeTail = null;
    let hasGfxEnd = false;
    let incomplete = false;
    let start = 0;
    let quoted = false;
    let escaped = false;

    function capture(frame, end, closed) {
        const raw = text.slice(frame.start, end).trim();
        const { name, parent } = frame;
        if (!parent && (name === 'think' || name === 'thinking')) reasoning.push(raw);
        if (!closed || frame.damaged) return;
        if (!parent && name === 'internal_states' && inlineSnapshot === null) inlineSnapshot = { raw };
        if (!parent && (name === 'lpe_tail' || name === 'vexa_tail') && lpeTail === null) {
            lpeTail = { receipt: frame.receipt ?? [], vent: frame.vent ?? null, legacyAliasUsed: name === 'vexa_tail' || Boolean(frame.legacy) };
        }
        if (parent && ['lpe_tail', 'vexa_tail'].includes(parent.name)) {
            if (name === 'lpe_receipt' || name === 'vexa_receipt') {
                parent.receipt = [...parent.receipt ?? [], ...receiptLines(raw)].slice(0, 32);
                parent.legacy ||= name === 'vexa_receipt';
            }
            if (name === 'state:vent') parent.vent = raw;
        }
        if (parent?.name === 'updatevariable' && !parent.parent) {
            if (name === 'analysis') parent.analysis = raw;
            if (name === 'jsonpatch' || name === 'update') {
                parent.patches ??= [];
                parent.patches.push({ raw, commands: decodeJson(raw) });
            }
        }
        if (!parent && (name === 'updatevariable' || name === 'update') && updateVariable.length < 32) {
            updateVariable.push({ analysis: frame.analysis ?? null,
                patches: frame.patches ?? [{ raw, commands: decodeJson(raw) }] });
        }
    }

    for (let i = 0; i < text.length; i++) {
        const current = stack.at(-1);
        const char = text[i];
        if (current?.json) {
            if (quoted) {
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === '"') quoted = false;
                continue;
            }
            if (char === '"') { quoted = true; continue; }
        }
        if (char !== '<') continue;
        marker.lastIndex = i;
        const comment = marker.exec(text);
        if (comment) {
            if (!current) {
                parts.push(text.slice(start, i));
                start = marker.lastIndex;
                if (comment[1].toUpperCase() === 'END') hasGfxEnd = true;
            }
            i = marker.lastIndex - 1;
            continue;
        }
        markup.lastIndex = i;
        const match = markup.exec(text);
        const name = match?.[2].toLowerCase();
        if (!match || !tags.has(name)) {
            if (text.length - i <= 32) {
                const fragment = text.slice(i);
                const suffix = partial.exec(fragment);
                if ((suffix?.[1] && [...tags].some(tag => tag.startsWith(suffix[1].toLowerCase()))) ||
                    /^<!--[\s\u2800]*(?:G(?:F(?:X(?:_[A-Z]*)?)?)?)?[\s\u2800]*-{0,2}$/i.test(fragment)) {
                    if (!current) parts.push(text.slice(start, i));
                    start = text.length;
                    incomplete = true;
                    break;
                }
            }
            continue;
        }
        if (!current) parts.push(text.slice(start, i));
        const end = markup.lastIndex;
        if (!match[0].endsWith('>')) {
            incomplete = true;
            if (!current) start = text.length;
            break;
        }
        if (match[1]) {
            const index = stack.findLastIndex(frame => frame.name === name);
            if (index >= 0) {
                const frame = stack[index];
                if (index !== stack.length - 1) frame.damaged = true;
                stack.length = index;
                capture(frame, i, true);
            }
        } else if (!match[0].endsWith('/>')) {
            if (stack.length >= 32) throw new RangeError('Protocol nesting exceeds limit');
            const json = ['jsonpatch', 'update'].includes(name) && /^\s*[[{]/.test(text.slice(end, end + 128));
            stack.push({ name, parent: current, start: end, json });
        }
        if (!stack.length) start = end;
        i = end - 1;
    }
    if (stack.length) {
        incomplete = true;
        capture(stack[0], text.length, false);
    } else {
        parts.push(text.slice(start));
    }
    if (lpeTail) lpeTail.hasGfxEnd = hasGfxEnd;
    return freezeData({ visibleText: stripLeakedStateBlocks(parts.join('')).replace(/\n{3,}/g, '\n\n').trimEnd(),
        reasoning, inlineSnapshot, lpeTail, updateVariable, textHash, hasGfxEnd, incomplete });
}

export function stripInternalBlocksFromHistory(messages) {
    if (!Array.isArray(messages)) throw new TypeError('Expected prompt history');
    return messages.map(message => {
        if (message?.role !== 'assistant') return message;
        if (typeof message.content === 'string') {
            return { ...message, content: parseEnvelope(message.content).visibleText };
        }
        if (!Array.isArray(message.content)) return message;
        // One parse spans adjacent text parts. Keep non-text parts without exposing raw fragments.
        const text = message.content.filter(part => part?.type === 'text').map(part => part.text ?? '').join('');
        const content = message.content.filter(part => part?.type !== 'text');
        const clean = parseEnvelope(text).visibleText;
        if (clean) content.unshift({ type: 'text', text: clean });
        return { ...message, content };
    });
}
