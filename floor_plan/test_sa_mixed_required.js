const finishTest = require("./scripts/test-completion.cjs");
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const sa = require('./sa_optimized.js');
const context = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(require.resolve('./sa_optimized.js'), 'utf8')
    + '\nmodule.exports = {requiredPairObligations};', context);
const { requiredPairObligations } = context.module.exports;
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
const A = { id: 'A', x: 1, y: 1, w: 10, h: 10, centerX: 6, centerY: 6 };
const B = { id: 'B', x: 11, y: 1, w: 10, h: 10, centerX: 16, centerY: 6 };
const connect = { type: 'connect', target: ['B'], required: true };
function group(type, options = {}) { return { type, target: ['B'], required: true, subjectAny: true, subjectGroupId: 'mixed', ...options }; }
for (const reverse of [false, true]) {
    for (const alternative of ['close', 'at', 'connect']) {
        const rules = [group('far'), group(alternative, alternative === 'at' ? { dir: ['west'] } : {})];
        if (reverse) rules.reverse();
        const modules = { A: { id: 'A', rules: [connect, ...rules] }, B: { id: 'B' } };
        const failures = sa.checkRequiredSatisfied([A, B], modules);
        equal(failures.length, alternative === 'at' ? 1 : 0, 'mixed hard predicates retain their whole OR regardless of first member');
        const report = sa.calculateRuleScores([A, B], modules, { w: 21, h: 11 });
        const entry = report.rules.find(rule => rule.id.startsWith("group"));
        equal(entry.satisfied, alternative !== 'at', 'a mixed group is not silently conflict-exempted');
    }
    for (const options of [{ target: ['missing'] }, { target: ['A'], any: true }, { target: [], any: true }]) {
        const rules = [group('far'), group('close', options)];
        if (reverse) rules.reverse();
        const modules = { A: { id: 'A', rules: [connect, ...rules] }, B: { id: 'B' } };
        const entry = sa.calculateRuleScores([A, B], modules, { w: 21, h: 11 }).rules.find(rule => rule.id.startsWith("group"));
        equal(entry.satisfied, null, 'an impossible alternate does not erase the existing unavoidable connect/far conflict policy');
    }
}

// Exhaust all pairs of small heterogeneous alternatives against a set oracle.
// A branch contributes only its own predicate's pairs, or the empty set for
// another viable predicate. A dead branch contributes no alternative at all.
const choices = [];
for (const type of ['connect', 'far', 'close', 'at']) {
    for (const any of [false, true]) {
        for (const target of [[], ['B'], ['C'], ['A'], ['missing'], ['B', 'C'], ['B', 'missing']]) {
            choices.push({ id: 'A', rule: { type, any, target } });
        }
    }
}
const eligible = id => ['A', 'B', 'C'].includes(id);
function branch(member) {
    const rule = member.rule;
    if (rule.type === 'at') return { pairs: new Set(), viable: true };
    const pairs = new Set();
    let viable = true;
    for (const target of rule.target) {
        if (target === member.id || !eligible(target)) { if (!rule.any) { viable = false; break; } }
        else pairs.add([member.id, target].sort().join('/'));
    }
    return { pairs, viable: viable && (!rule.any || pairs.size > 0) };
}
for (const first of choices) for (const second of choices) {
    const members = [first, second];
    for (const type of ['connect', 'far']) {
        let expected = null, compatible = false, viable = false;
        for (const member of members) {
            const sample = branch(member);
            if (!sample.viable) continue;
            viable = true;
            const typed = member.rule.type === type;
            const mandatory = typed && (!member.rule.any || sample.pairs.size === 1) ? sample.pairs : new Set();
            expected = expected === null ? new Set(mandatory) : new Set([...expected].filter(pair => mandatory.has(pair)));
            if (type === 'far') compatible ||= !typed || (member.rule.any
                ? [...sample.pairs].some(pair => pair !== 'A/B') : !sample.pairs.has('A/B'));
        }
        const actual = requiredPairObligations({ members }, eligible, type === 'far' ? new Set(['1:AB']) : null, new Map(), type);
        const pairs = Array.from(actual.mandatory.values(), witnesses => [witnesses[0].id, witnesses[0].target].sort().join('/')).sort();
        equal([pairs, actual.viable, actual.compatible], [[...(expected ?? [])].sort(), viable, compatible], 'typed compulsory pairs match the independent small-domain oracle');
    }
}
console.log(`RESULTS: ${passed} passed, 0 failed`);
finishTest();
