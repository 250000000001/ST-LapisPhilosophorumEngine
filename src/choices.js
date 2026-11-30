/**
 * Pure parsing and action helpers for Magnum Opus "Three Choices".
 *
 * The preset asks the model to end a narrative turn with:
 *
 *   <lpe_choices>
 *   <choice>Short imperative action.</choice>
 *   <choice>Short imperative action.</choice>
 *   <choice>Short imperative action.</choice>
 *   </lpe_choices>
 *
 * These helpers never touch the DOM so they can be unit-tested under Node.
 */

import { normalizeBraille, decodeXmlEntities } from './schema.js';

export const MAX_CHOICES = 3;
export const MAX_CHOICE_CHARS = 240;

const CHOICE_BLOCK_RE = /<lpe_choices\b[^>]*>([\s\S]*?)<\/lpe_choices\s*>/gi;
const CHOICE_ITEM_RE = /<choice\b[^>]*>([\s\S]*?)<\/choice\s*>/gi;
const INLINE_TAG_RE = /<[^>\r\n]{0,200}>/g;

/** Clean one choice body: decode entities, drop markup, collapse whitespace, cap length. */
export function normalizeChoiceText(raw) {
    let out = decodeXmlEntities(normalizeBraille(String(raw ?? '')));
    out = out.replace(INLINE_TAG_RE, '');
    out = out.replace(/\s+/g, ' ').trim();
    if (out.length > MAX_CHOICE_CHARS) out = out.slice(0, MAX_CHOICE_CHARS).trimEnd();
    return out;
}

function parseChoiceBody(body) {
    const items = [];
    let match;
    CHOICE_ITEM_RE.lastIndex = 0;
    while ((match = CHOICE_ITEM_RE.exec(body)) !== null) {
        const text = normalizeChoiceText(match[1]);
        if (text) items.push(text);
    }
    if (items.length) return items;

    // Tolerate a model that writes a plain numbered/bulleted list inside the block.
    for (const rawLine of normalizeBraille(body).split(/\r?\n/)) {
        const text = normalizeChoiceText(rawLine.replace(/^\s*(?:[-*•]|\d{1,2}[.)])\s*/, ''));
        if (text) items.push(text);
    }
    return items;
}

/**
 * Extract choice items and return the text with every choice block removed.
 *
 * @param {string} text
 * @returns {{ choices: string[], hasBlock: boolean, cleaned: string }}
 */
export function extractChoices(text) {
    if (typeof text !== 'string' || !text) {
        return { choices: [], hasBlock: false, cleaned: typeof text === 'string' ? text : '' };
    }
    const choices = [];
    let hasBlock = false;
    const cleaned = normalizeBraille(text).replace(CHOICE_BLOCK_RE, (_whole, body) => {
        hasBlock = true;
        for (const item of parseChoiceBody(body)) {
            if (choices.length >= MAX_CHOICES) break;
            choices.push(item);
        }
        return '';
    });
    return {
        choices,
        hasBlock,
        cleaned: cleaned.replace(/[ \t]+\r?\n/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd(),
    };
}

/** Remove choice markup from assistant content before display or outgoing prompt history. */
export function stripChoicesFromMessage(text) {
    return extractChoices(text).cleaned;
}

/**
 * Resolve a typed choice command such as `/lpe-choice 2` or `choose:3`.
 * `fill` stages the text in the composer; `send` also triggers the send action.
 *
 * @param {string} input
 * @param {string[]} choices
 * @returns {{ ok: boolean, index: number, action: 'fill'|'send', text: string, error?: string }}
 */
export function parseChoiceCommand(input, choices = []) {
    const raw = String(input ?? '').trim();
    if (!raw) return { ok: false, index: -1, action: 'fill', text: '', error: 'empty-command' };

    const match = raw.match(/^(?:[/!]?\s*(?:lpe[\s_-]*)?(choice|choose|pick|choose[\s_-]*send|send[\s_-]*choice))(?:\s*[:#=-]?\s*)([1-9])\b/i);
    if (!match) return { ok: false, index: -1, action: 'fill', text: '', error: 'unrecognized-command' };

    const verb = match[1].toLowerCase().replace(/[\s_-]+/g, '');
    const action = /send/.test(verb) || verb === 'choose' ? 'send' : 'fill';
    const index = Number(match[2]) - 1;
    return resolveChoiceAction(index, choices, action);
}

/**
 * Validate a zero-based choice index and return the text/action to apply.
 *
 * @param {number} index
 * @param {string[]} choices
 * @param {'fill'|'send'} [action='fill']
 */
export function resolveChoiceAction(index, choices = [], action = 'fill') {
    const list = Array.isArray(choices) ? choices : [];
    if (!Number.isInteger(index) || index < 0 || index >= Math.min(list.length, MAX_CHOICES)) {
        return { ok: false, index: -1, action: 'fill', text: '', error: 'choice-out-of-range' };
    }
    const text = normalizeChoiceText(list[index]);
    if (!text) return { ok: false, index: -1, action: 'fill', text: '', error: 'empty-choice' };
    return { ok: true, index, action: action === 'send' ? 'send' : 'fill', text };
}

/** Append staged text to an existing draft without erasing user work. */
export function mergeChoiceIntoDraft(draft, choice, { append = true } = {}) {
    const current = String(draft ?? '').trim();
    const next = String(choice ?? '').trim();
    if (!next) return current;
    if (!current) return next;
    if (!append) return next;
    return `${current.replace(/\s+$/, '')}\n${next}`;
}

export function escapeChoiceHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Render accessible choice buttons. Clicking fills the composer; Shift/Ctrl/Cmd-click
 * (or the small send control) triggers send directly. Pure string output for tests.
 */
export function renderChoicesHtml(choices, { messageId = null, mode = 'fill' } = {}) {
    const list = (Array.isArray(choices) ? choices : [])
        .map((c) => normalizeChoiceText(c))
        .filter(Boolean)
        .slice(0, MAX_CHOICES);
    if (!list.length) return '';

    const mesAttr = Number.isFinite(messageId) ? String(messageId) : '';
    const buttons = list.map((choice, i) => {
        const label = escapeChoiceHtml(choice);
        return `<div class="lpe-choice-row">`
            + `<button type="button" class="lpe-choice-btn" data-lpe-choice-index="${i}" data-lpe-choice="${i + 1}" data-lpe-choice-action="${mode === 'send' ? 'send' : 'fill'}" aria-label="Choice ${i + 1}: ${label}" title="Fill the composer with choice ${i + 1} (Shift-click to send)">`
            + `<span class="lpe-choice-num" aria-hidden="true">${i + 1}</span>`
            + `<span class="lpe-choice-text">${label}</span>`
            + `</button>`
            + `<button type="button" class="lpe-choice-send" data-lpe-choice-index="${i}" data-lpe-choice-action="send" aria-label="Send choice ${i + 1}" title="Send choice ${i + 1}">`
            + `<span aria-hidden="true">➤</span>`
            + `</button>`
            + `</div>`;
    }).join('');

    return `<div class="lpe-choice-bar" role="group" aria-label="Three Choices" data-lpe-choices="1" data-lpe-choice-mesid="${mesAttr}">`
        + `<div class="lpe-choice-heading"><span>Choices</span></div>`
        + buttons
        + `</div>`;
}
