const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const context = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\nmodule.exports = { sharedWall, rebasedSharedWall, saAccurateEdgeGap, saAccurateOverlap };", context);
const { sharedWall, rebasedSharedWall, saAccurateEdgeGap, saAccurateOverlap } = context.module.exports;
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function rect(id, x, y, w, h) { return { id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 }; }
function transpose(room) { return rect(room.id, room.y, room.x, room.h, room.w); }
function requiredConnect(a, b, cwl) {
    const rule = { type: "connect", target: [b.id], cwl, required: true };
    return sa.isRuleSatisfied(rule, a, { [a.id]: a, [b.id]: b }, { w: Math.max(a.x + a.w, b.x + b.w), h: Math.max(a.y + a.h, b.y + b.h) });
}

/** @type {Array<[ReturnType<typeof rect>, ReturnType<typeof rect>, number]>} */
const literalCases = [
    [rect("A", 0, 2 ** 54, 10, 3), rect("B", 10, 2 ** 54, 10, 3), 3],
    [rect("A", 0, 2 ** 54, 10, 7), rect("B", 10, 2 ** 54 + 4, 10, 8), 3],
    [rect("A", 0, 2 ** 53, 10, .75), rect("B", 10, 2 ** 53, 10, .75), .75],
    [rect("A", 2 ** 54, 0, 3, 10), rect("B", 2 ** 54 + 4, 0, 4, 10), 0],
];
for (const [a, b, length] of literalCases) {
    for (const [first, second] of [[a, b], [transpose(a), transpose(b)]]) {
        equal(sharedWall(first, second), length, "the wall is measured from original origins and extents");
        equal(sharedWall(second, first), length, "physical seam measurement is symmetric");
        equal(requiredConnect(first, second, length + .2), false, "rounded endpoints cannot satisfy an excessive required door width");
        if (length) equal(requiredConnect(first, second, length), true, "a representable short wall remains available");
    }
}
const a = rect("A", 0, 1, 10, 8);
for (const b of [rect("B", 10, 0, 10, 4), rect("B", 10, -1e16, 10, 1e16 + 4)]) {
    equal([sharedWall(a, b), rebasedSharedWall(a, b)], [3, 3], "a remote endpoint cannot manufacture inferred overlap");
    const rule = { type: "connect", target: ["B"], required: true, cwlByTarget: new Map([["B", 3.9]]) };
    equal(sa.isRuleSatisfied(rule, a, { A: a, B: b }, { w: 20, h: 9 }), false, "inferred frontage relaxes only actual lost precision");
}
const translated = [rect("A", 0, 1000.3, 10, 3.9), rect("B", 10, 1000.3, 10, 3.9)];
equal(sharedWall(...translated), (1000.3 + 3.9) - 1000.3, "ordinary authored contact retains its established arithmetic");
equal(rebasedSharedWall(...translated), 3.9, "derived frontage retains its measured ordinary translation correction");
equal(requiredConnect(translated[0], translated[1], 4), false, "the ordinary authored versus inferred threshold distinction remains intact");
const self = rect(undefined, 0, 0, .05, 1);
equal(sharedWall(self, self), 0, "an anonymous rectangle cannot be its own neighbor");
equal(sharedWall(rect(7, 0, 0, .05, 1), rect("7", 0, 0, .05, 1)), 0, "numeric aliases identify the same local room");
equal(saAccurateEdgeGap(2 ** 1023, 2 ** 1023, 1.5 * 2 ** 1023), 2 ** 1022,
    "a finite endpoint difference survives an overflowing intermediate endpoint");

function nextUp(value) {
    const bits = new DataView(new ArrayBuffer(8));
    bits.setFloat64(0, value);
    bits.setBigUint64(0, bits.getBigUint64(0) + 1n);
    return bits.getFloat64(0);
}
function inferredConnect(first, second, width) {
    const rule = { type: "connect", target: [second.id], required: true, cwlByTarget: new Map([[second.id, width]]) };
    return sa.isRuleSatisfied(rule, first, { [first.id]: first, [second.id]: second }, { w: 1e17, h: 1e17 });
}
const large = 2 ** 47;
for (const sample of [
    { first: rect("A", large, 0, nextUp(.125 - .1), 3), second: rect("B", large + .125, 0, 1, 3), wall: 3 },
    { first: rect("A", large, 0, .125 - .1, 3), second: rect("B", large + .125, 0, 1, 3), wall: 0 },
    { first: rect("A", 0, nextUp(.1 - .09375), 10, large + .09375), second: rect("B", 10, large, 10, 1), wall: .1 },
    { first: rect("A", 0, .1 - .09375, 10, large + .09375), second: rect("B", 10, large, 10, 1), wall: 0 },
]) {
    for (const [one, two] of [[sample.first, sample.second], [sample.second, sample.first]]) {
        for (const [first, second] of [[one, two], [transpose(one), transpose(two)]]) {
            equal(sharedWall(first, second), sample.wall, "strict tolerance compares original endpoints before rounding the reported wall");
            equal(requiredConnect(first, second, .1), sample.wall > 0, "a qualifying sub-ULP contact remains usable by a physical door");
        }
    }
}
for (const height of [3.9, 1e16]) {
    const first = rect("A", 0, 1000.3, 10, 3.9), second = rect("B", 10, 1000.3, 10, height);
    for (const [one, two] of [[first, second], [second, first], [transpose(first), transpose(second)], [transpose(second), transpose(first)]]) {
        equal(sharedWall(one, two), (1000.3 + 3.9) - 1000.3, "a nonlimiting endpoint cannot change ordinary authored width arithmetic");
        equal(requiredConnect(one, two, 4), false, "extending the other interval cannot satisfy an authored width");
        equal(inferredConnect(one, two, 4), true, "a real lost overlap still permits the exact inferred threshold");
        equal(inferredConnect(one, two, nextUp(4)), false, "inferred correction grants no excess tolerance");
    }
}
for (const y of [0, .2]) {
    const first = rect("A", 0, y, 10, .16), second = rect("B", 10, y, 10, .16);
    equal(inferredConnect(first, second, .26), true, "small inferred threshold retains the existing exact control");
    equal(inferredConnect(first, second, nextUp(.26)), false, "small inferred threshold rejects the next wider door");
}
const tinyOrigin = rect("A", 0, 2 ** -160, 10, 1), inset = rect("B", 10, 3 * 2 ** -54, 10, 2);
equal(saAccurateEdgeGap(tinyOrigin.y, tinyOrigin.h, inset.y), .9999999999999999, "correct rounding retains a residual beyond an ordinary compensation tie");
equal(saAccurateOverlap(tinyOrigin.y, tinyOrigin.h, inset.y, inset.h), .9999999999999999, "inferred original intersection rounds only once");
equal(inferredConnect(tinyOrigin, inset, 1.0999999999999999), true, "the correctly measured inferred seam reaches its exact threshold");
for (const width of [1, 1e16]) {
    const first = rect("A", 1, 0, nextUp(.125 - .1), 3), second = rect("B", 1.125, 0, width, 3);
    for (const [one, two] of [[first, second], [second, first], [transpose(first), transpose(second)], [transpose(second), transpose(first)]]) {
        equal(sharedWall(one, two), 0, "an unrelated far edge cannot switch the ordinary near-edge contact predicate");
    }
}
const scale = .1 / (4 * Number.EPSILON), step = 1 / 64;
for (const shift of [0, -2, 2]) {
    for (const extension of ["neither", "A", "B"]) {
        const first = rect("A", 0, 1.0078125 + shift, 10, scale - step + (extension === "A" ? step : 0));
        const second = rect("B", 10, .9921875 + shift, 10, scale + (extension === "B" ? step : 0));
        for (const [one, two] of [[first, second], [second, first], [transpose(first), transpose(second)], [transpose(second), transpose(first)]]) {
            equal(sharedWall(one, two), scale - step, "equal original ends use one invariant intersection regardless of their representation");
            equal(requiredConnect(one, two, scale + .1), false, "an extended nonlimiting interval cannot inflate the authored door seam");
        }
    }
}

const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, "test_fixtures/sa_physical_axes.json"), "utf8"));
for (const sample of fixtures.cases) {
    equal(saAccurateEdgeGap(sample.a, sample.aw, sample.b), sample.gap, "large-axis gap matches the independent exact oracle");
    equal(saAccurateOverlap(sample.a, sample.aw, sample.b, sample.bw), sample.overlap, "large-axis intersection matches the independent exact oracle");
    const first = rect("A", 0, sample.a, 10, sample.aw), second = rect("B", 10, sample.b, 10, sample.bw);
    equal(sharedWall(first, second), sample.overlap > .1 ? sample.overlap : 0, "the accurate overlap retains the existing positive-contact tolerance");
}
console.log(`RESULTS: ${passed} passed, 0 failed`);
finishTest();
