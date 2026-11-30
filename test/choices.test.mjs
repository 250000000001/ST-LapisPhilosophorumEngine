import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
    extractChoices,
    stripChoicesFromMessage,
    parseChoiceCommand,
    resolveChoiceAction,
    mergeChoiceIntoDraft,
    renderChoicesHtml,
    normalizeChoiceText,
} from '../src/choices.js';
import { transformPromptMessages } from '../src/promptInjector.js';

const presetDir = path.resolve(import.meta.dirname, '../Presets');
const archive = path.join(presetDir, 'archive/Magnum_Opus_v1.1_Pre_LPE_Upgrade.json');
const block = `<lpe_choices>
<choice>Ask the ferryman what he saw at the pier.</choice>
<choice>Search the sealed crate before the tide rises.</choice>
<choice>Follow the watchman into the fog.</choice>
</lpe_choices>`;

test('extractChoices parses a clean three-choice block and removes it from prose', () => {
    const text = `The bell rang.\n\n${block}\n`;
    const parsed = extractChoices(text);
    assert.equal(parsed.hasBlock, true);
    assert.deepEqual(parsed.choices, [
        'Ask the ferryman what he saw at the pier.',
        'Search the sealed crate before the tide rises.',
        'Follow the watchman into the fog.',
    ]);
    assert.equal(parsed.cleaned.trim(), 'The bell rang.');
    assert.equal(stripChoicesFromMessage(text).includes('<choice>'), false);
});

test('extractChoices tolerates entities, markup, lists, and overlong blocks', () => {
    const rich = `<lpe_choices>
    <choice>  Read &quot;the <b>seal</b>&quot;   closely.  </choice>
    <choice>Pull the bell rope.</choice>
    <choice>Ask the innkeeper about the room.</choice>
    <choice>This fourth choice must be ignored.</choice>
    </lpe_choices>`;
    const parsed = extractChoices(rich);
    assert.deepEqual(parsed.choices, [
        'Read "the seal" closely.',
        'Pull the bell rope.',
        'Ask the innkeeper about the room.',
    ]);
    const list = extractChoices(`<lpe_choices>\n2. Pull the bell rope.\n* Ask the innkeeper.\n- Follow the watch.\n</lpe_choices>`);
    assert.deepEqual(list.choices, ['Pull the bell rope.', 'Ask the innkeeper.', 'Follow the watch.']);
    assert.equal(extractChoices('No block here.').hasBlock, false);
    assert.equal(normalizeChoiceText('a'.repeat(400)).length, 240);
});

test('choice commands resolve fill and send actions with range errors', () => {
    const choices = ['One', 'Two', 'Three'];
    assert.deepEqual(parseChoiceCommand('/lpe-choice 2', choices), {
        ok: true, index: 1, action: 'fill', text: 'Two',
    });
    assert.equal(parseChoiceCommand('/lpe-choose 3', choices).action, 'send');
    assert.equal(parseChoiceCommand('choose:1', choices).action, 'send');
    assert.equal(parseChoiceCommand('choice 9', choices).ok, false);
    assert.equal(parseChoiceCommand('hello', choices).error, 'unrecognized-command');
    assert.equal(resolveChoiceAction(-1, choices).error, 'choice-out-of-range');
    assert.equal(resolveChoiceAction(0, []).error, 'choice-out-of-range');
});

test('choice draft merging preserves an existing draft and can replace it', () => {
    assert.equal(mergeChoiceIntoDraft('', 'Ask about the crate.'), 'Ask about the crate.');
    assert.equal(mergeChoiceIntoDraft('I draw my blade.', 'Ask about the crate.'), 'I draw my blade.\nAsk about the crate.');
    assert.equal(mergeChoiceIntoDraft('I draw my blade.', 'Ask about the crate.', { append: false }), 'Ask about the crate.');
});

test('rendered buttons are accessible, escaped, and expose fill plus send actions', () => {
    const html = renderChoicesHtml(['Ask him about "the crate" & wait.', 'Wait.'], { messageId: 7 });
    assert.match(html, /role="group" aria-label="Three Choices"/);
    assert.match(html, /data-lpe-choice-mesid="7"/);
    assert.match(html, /data-lpe-choice-index="0"/);
    assert.match(html, /data-lpe-choice-action="fill"/);
    assert.match(html, /data-lpe-choice-action="send"/);
    assert.match(html, /Ask him about &quot;the crate&quot; &amp; wait\./);
    assert.match(html, /aria-label="Choice 1:/);
    assert.equal(renderChoicesHtml([]), '');
});

test('outgoing prompt history strips choice tags from assistant messages only', () => {
    const assistant = `Story beat.\n${block}`;
    const messages = [
        { role: 'system', content: `Mandate mentions <lpe_choices> once.` },
        { role: 'user', content: 'I listen.' },
        { role: 'assistant', content: assistant },
    ];
    transformPromptMessages(messages, { enabled: true, presetName: 'Magnum Opus' });
    assert.equal(messages[2].content.trim(), 'Story beat.');
    assert.match(messages[0].content, /<lpe_choices>/);
});

test('preset generation emits the toggleable Three Choices block and stripper regexes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lpe-choices-'));
    try {
        const output = path.join(tmp, 'generated.json');
        execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../scripts/build-preset.mjs'), archive, output]);
        const preset = JSON.parse(fs.readFileSync(output, 'utf8'));
        const choices = preset.prompts.find((p) => p.name === 'Three Choices');
        assert.ok(choices, 'Three Choices prompt exists');
        assert.equal(choices.enabled, true);
        assert.match(choices.content, /<three_choices>/);
        assert.match(choices.content, /<lpe_choices>/);
        assert.match(choices.content, /immediately before <lpe_tail>/);
        assert.ok(preset.prompt_order[0].order.some((r) => r.identifier === choices.identifier && r.enabled));
        assert.ok(preset.extensions.regex_scripts.some((r) => r.scriptName === 'LPE - Hide three choices' && r.markdownOnly && r.promptOnly));
        assert.ok(preset.extensions.regex_scripts.some((r) => r.scriptName === 'LPE - Recover incomplete three choices'));
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
