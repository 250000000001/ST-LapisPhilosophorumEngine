import { copyJson } from './paths.js';

const types = ['number', 'integer', 'string', 'boolean', 'object', 'record', 'array', 'null', 'json'];

export function checkRule(rule) {
    if (!types.includes(rule.type)) throw new Error('Unsupported schema type');
    for (const k of ['min', 'max']) {
        if (rule[k] !== undefined && (!Number.isFinite(rule[k]) || !['integer', 'number'].includes(rule.type))) throw new Error('Invalid numeric bound');
        if (rule[k] !== undefined && rule.type === 'integer' && !Number.isSafeInteger(rule[k])) throw new Error('Invalid integer bound');
    }
    if (rule.min > rule.max) throw new Error('Reversed schema bounds');
    if (rule.enum !== undefined && (rule.type !== 'string' || !Array.isArray(rule.enum) || !rule.enum.length ||
        rule.enum.some(s => typeof s !== 'string') || new Set(rule.enum.map(s => s.trim().toLowerCase())).size !== rule.enum.length)) throw new Error('Invalid enum');
}

export function coerce(value, rule, path, warnings = []) {
    const warn = code => warnings.push({ code, path });
    let result = copyJson(value);
    if (rule.type === 'number' || rule.type === 'integer') {
        if (typeof result === 'string' && result.trim()) {
            result = Number(result);
            warn('numeric-string');
        }
        if (!Number.isFinite(result)) throw new Error('Expected finite number at ' + path);
        if (rule.type === 'integer' && !Number.isSafeInteger(result)) throw new Error('Expected safe integer at ' + path);
        const clamped = Math.max(rule.min ?? -Infinity, Math.min(rule.max ?? Infinity, result));
        if (clamped !== result) warn('clamped');
        return clamped;
    }
    if (rule.type === 'boolean' && typeof result === 'string' && /^(true|false)$/i.test(result.trim())) {
        warn('boolean-string');
        return result.trim().toLowerCase() === 'true';
    }
    if (rule.type === 'json') return result;
    if (rule.type === 'array' && Array.isArray(result)) return result;
    if (['object', 'record'].includes(rule.type) && result && typeof result === 'object' && !Array.isArray(result)) return result;
    if (rule.type === 'null' && result === null) return null;
    if (!['boolean', 'string'].includes(rule.type) || typeof result !== rule.type) throw new Error('Type mismatch at ' + path);
    if (rule.enum) {
        const canonical = rule.enum.find(v => v.trim().toLowerCase() === result.trim().toLowerCase());
        if (canonical === undefined) throw new Error('Unknown enum at ' + path);
        if (canonical !== result) warn('enum-normalized');
        return canonical;
    }
    return result;
}
