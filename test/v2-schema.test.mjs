import test from 'node:test';
import assert from 'node:assert/strict';
import { segments, pointer, get, normalizeCommands, applyPatch } from '../src/v2/schema/paths.js';
import { createRegistry } from '../src/v2/schema/registry.js';

const field = (type, extra = {}) => ({ type, scope: 'swipe', ...extra });

test('CJK, empty keys, dots and RFC pointer escapes remain distinct', () => {
    const keys = ['a.b', '角色/1~0', '', '🌤️'];
    assert.deepEqual(segments(pointer(keys)), keys);
    assert.equal(pointer('角色.生命'), '/角色/生命');
    assert.equal(pointer('/~01'), '/~01');
    for (const bad of ['/~2', '/a~', '/__proto__/x', '/constructor']) assert.throws(() => pointer(bad));
});

test('JSON Patch, MVU and grouped path deltas share one ordered command stream', () => {
    const data = { 数值: 5, 城市: ['東京'] };
    const commands = normalizeCommands([
        { op: 'delta', path: '数值', value: '2' },
        { op: 'insert', path: '/城市/-', value: '香港' },
        { op: 'copy', from: '/城市/0', path: '/市' },
        { op: 'move', from: '/城市/0', path: '/城市/1' },
        { set: { '城市.0': '上海' }, delta: { 数值: -1 }, unset: ['/市'] },
        { op: 'test', path: '', value: { 城市: ['上海', '東京'], 数值: 6 } },
    ]);
    commands.forEach(op => applyPatch(data, op));
    assert.deepEqual(data, { 数值: 6, 城市: ['上海', '東京'] });
    for (const path of ['/城市/01', '/城市/length', '/城市/3']) {
        assert.throws(() => applyPatch(data, { op: 'add', path, value: 1 }));
    }
    assert.throws(() => normalizeCommands({ op: 'add', path: '/x', value: Infinity }));
    assert.throws(() => applyPatch(data, { op: 'replace', path: '/absent', value: 1 }));
});

test('coercion and wildcard item templates also validate whole-container writes', () => {
    const registry = createRegistry();
    registry.register('demo', { version: 1, paths: {
        '/记录': field('record'),
        '/记录/*': field('number', { min: 0, max: 4 }),
        '/地点': field('array'),
        '/地点/*': field('string', { enum: ['East', 'West'] }),
        '/开关': field('boolean', { default: false }),
    } });
    const warnings = [];
    assert.deepEqual(registry.validate('demo', 'swipe', '/记录', { 阿明: '9' }, warnings), { 阿明: 4 });
    assert.equal(registry.validate('demo', 'swipe', '/地点/-', ' west ', warnings), 'West');
    assert.equal(registry.validate('demo', 'swipe', '/开关', ' true ', warnings), true);
    assert.deepEqual(warnings.map(w => w.code), ['numeric-string', 'clamped', 'enum-normalized', 'boolean-string']);
    assert.throws(() => registry.validate('demo', 'swipe', '/记录/雪', []));
    assert.throws(() => registry.validate('demo', 'swipe', '/地点', ['unknown']));
    assert.deepEqual(registry.seed('swipe'), { 记录: {}, 地点: [], 开关: false });
});

test('protected ancestor and descendant writes and scope/owner violations are rejected', () => {
    const registry = createRegistry();
    registry.register('demo', { version: 1, paths: {
        '/actor': field('object'), '/actor/name': field('string', { readOnly: true }),
        '/secret': field('object'), '/secret/token': field('string', { protected: true }),
        '/bag': field('record'), '/bag/*': field('object'),
    } });
    for (const path of ['/actor', '/actor/name', '/actor/name/nested', '/secret', '/secret/token', '/bag/x/_cache']) {
        assert.throws(() => registry.checkWrite('demo', 'swipe', path));
    }
    assert.throws(() => registry.validate('demo', 'swipe', '/bag', { x: { _hidden: true } }));
    assert.throws(() => registry.checkWrite('other', 'swipe', '/bag'));
    assert.throws(() => registry.checkWrite('demo', 'global', '/bag'));
    assert.throws(() => registry.register('other', { version: 1, paths: { '/bag/gold': field('number') } }));
    assert.equal(registry.describe('/bag/gold').owner, 'demo');
});

test('derived values are bounded, read-only and recomputed in dependency order', () => {
    const registry = createRegistry();
    registry.register('demo', { version: 1, paths: {
        '/甲': field('number', { default: 1 }), '/乙': field('number', { default: 3 }),
        '/total': field('number'), '/ratio': field('number'),
    }, formulas: [
        { path: '/total', op: 'sum', deps: ['/ratio', '/乙'] },
        { path: '/ratio', op: 'ratio', deps: ['/甲', '/乙'], precision: 2 },
    ] });
    const state = registry.seed('swipe');
    assert.equal(state.total, 3.33);
    state.甲 = 2;
    registry.derive('swipe', state);
    assert.equal(state.total, 3.67);
    assert.throws(() => registry.checkWrite('demo', 'swipe', '/ratio'));
});

test('cyclic formula registration fails atomically and migrations work on detached input', () => {
    const registry = createRegistry();
    const paths = { '/a': field('number'), '/b': field('number') };
    assert.throws(() => registry.register('demo', { version: 2, paths, formulas: [
        { path: '/a', deps: ['/b'], op: 'sum' }, { path: '/b', deps: ['/a'], op: 'sum' },
    ] }), /cycle/);
    assert.equal(registry.describe('/a'), undefined);
    registry.register('demo', { version: 2, paths, migrations: { 1: old => ({ a: old.value }) } });
    const old = { value: 3 };
    assert.deepEqual(registry.migrate('demo', 1, old), { a: 3 });
    assert.deepEqual(old, { value: 3 });
    assert.equal(get(old, '/toString'), undefined);
});

test('v1 direct assignments normalize to owned leaf writes with Unicode keys', () => {
    assert.deepEqual(normalizeCommands({ world: { '天气/值': '雨' }, inv: { status: '正常' } }), [
        { op: 'set', path: '/world/天气~1值', value: '雨' },
        { op: 'set', path: '/inv/status', value: '正常' },
    ]);
    assert.throws(() => normalizeCommands({ tracks: { add_history: ['event'] } }));
});

test('record entry defaults and lazy owner baselines are detached and namespace-specific', () => {
    const registry = createRegistry();
    registry.register('demo', { version: 1, paths: {
        '/scene/records': field('record'),
        '/scene/records/*': field('object'),
        '/scene/records/*/count': field('integer', { default: 1 }),
    } });
    registry.register('sibling', { version: 1, paths: { '/scene/title': field('string', { default: 'Start' }) } });
    assert.deepEqual(registry.owners(), ['demo', 'sibling']);
    assert.deepEqual(registry.seedOwner('swipe', 'demo'), { scene: { records: {} } });
    assert.deepEqual(registry.seedOwner('swipe', 'sibling'), { scene: { title: 'Start' } });
    assert.deepEqual(registry.validate('demo', 'swipe', '/scene/records/r', {}), { count: 1 });
    assert.throws(() => registry.checkWrite('sibling', 'swipe', '/scene/*'));
});
