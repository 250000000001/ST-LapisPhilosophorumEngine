import { get, pointer } from './paths.js';

const operations = new Map([
    ['sum', values => values.reduce((a, b) => a + b)],
    ['difference', values => values.reduce((a, b) => a - b)],
    ['product', values => values.reduce((a, b) => a * b)],
    ['ratio', values => values.reduce((a, b) => a / b)],
    ['min', values => Math.min(...values)],
    ['max', values => Math.max(...values)],
]);

export function compileFormulas(formulas) {
    if (!Array.isArray(formulas) || formulas.length > 256) throw new Error('Formula count exceeds limit');
    const byPath = new Map();
    for (const f of formulas) {
        const path = pointer(f.path);
        if (byPath.has(path) || !operations.has(f.op) || !Array.isArray(f.deps) || !f.deps.length || f.deps.length > 32) throw new Error('Invalid formula');
        const precision = f.precision ?? 6;
        if (!Number.isInteger(precision) || precision < 0 || precision > 12) throw new Error('Invalid formula precision');
        byPath.set(path, { ...f, path, precision, deps: f.deps.map(pointer) });
    }
    const sorted = [];
    const visited = new Set();
    const pending = new Set();
    function visit(path) {
        if (!byPath.has(path) || visited.has(path)) return;
        if (pending.has(path)) throw new Error('Formula dependency cycle at ' + path);
        pending.add(path);
        const formula = byPath.get(path);
        [...formula.deps].sort().forEach(visit);
        pending.delete(path);
        visited.add(path);
        sorted.push(formula);
    }
    [...byPath.keys()].sort().forEach(visit);
    return sorted;
}

export function evaluateFormula(formula, state) {
    const values = formula.deps.map(path => get(state, path));
    if (!values.every(Number.isFinite)) throw new Error('Missing numeric dependency for ' + formula.path);
    const result = operations.get(formula.op)(values);
    if (!Number.isFinite(result)) throw new Error('Nonfinite formula result at ' + formula.path);
    return Number(result.toFixed(formula.precision));
}
