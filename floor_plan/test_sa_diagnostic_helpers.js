const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { prepareDeliveredGeometryTargets, deliveredWallClearance } = require("./sa_optimized.js");

const scratch = [{ w: 2, h: 3 }];
const modules = [{ id: "a", get curve() { scratch[0] = { w: 2, h: 3 }; return scratch; } },
    { id: "b", get curve() { scratch[0] = { w: 4, h: 5 }; return scratch; } }, { id: "c" }];
assert.equal(prepareDeliveredGeometryTargets(modules, { canvasW: 10, canvasH: 10 })[2].area, 74);
const config = { canvasW: 10, canvasH: 10 };
const observed = { id: "a", get area() { config.canvasW = 20; return 26; } };
assert.equal(prepareDeliveredGeometryTargets([observed, { id: "c" }], config)[1].area, 74);
const ordered = { id: "a", area: 2, get sideMin() { this.area = 26; return 0; } };
assert.equal(prepareDeliveredGeometryTargets([ordered, { id: "c" }], { canvasW: 10, canvasH: 10 })[1].area, 74);

for (const origin of [0, 2 ** 45, 2 ** 54]) {
    const first = { x: origin, y: origin, w: 1, h: 1 };
    const second = { ...first, w: 1.05078125, h: 1.05078125 };
    for (const axis of ["east", "south", "edge"]) {
        assert.equal(deliveredWallClearance([first, second], first, axis), axis === "edge" && origin === 0 ? 0 : 0.05078125);
    }
    assert.equal(deliveredWallClearance([first, second], first, "north"), origin);
    assert.equal(deliveredWallClearance([first, second], first, "west"), origin);
}
assert.equal(deliveredWallClearance([], { x: 0, y: 0, w: 1, h: 1 }, "unknown"), undefined);
console.log("RESULTS: 19 passed, 0 failed");
finishTest();
