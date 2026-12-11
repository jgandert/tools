const finishTest = require("./scripts/test-completion.cjs");
const { parseDSL } = require("./parser.js");

let passed = 0, failed = 0;
const failures = [];

function assert(cond, msg) {
    if (cond) {
        passed++;
    } else {
        failed++;
        failures.push(msg);
        console.log(`  FAIL: ${msg}`);
    }
}

// =============================================================================
// basic DSL
// =============================================================================
console.log("\n=== basic DSL ===");
{
    const dsl = `
canvas 500x500
ratio_max 3:1
area_min 100
side_min 10
cwl 100
cwc 2

group = [B, C]

room A area=200 ratio_max=2:1 cwc=1
room B area=10x20
room C area_min=50 side_min=5

A close B
A connect any [B, C] weight=1.5 cwl=50
B at north east weight=2
C enclosed
A not at edge
A not at north
`;
    const r = parseDSL(dsl);

    assert(r.errors.length === 0, `basic: no errors (got: ${JSON.stringify(r.errors)})`);

    assert(r.config.canvasW === 500, "basic: canvasW=500");
    assert(r.config.canvasH === 500, "basic: canvasH=500");
    assert(r.config.ratioMax === 3, "basic: ratioMax=3");
    assert(r.config.areaMin === 100, "basic: areaMin=100");
    assert(r.config.sideMin === 10, "basic: sideMin=10");
    assert(r.config.cwl === 100, "basic: cwl=100");
    assert(r.config.cwc === 2, "basic: cwc=2");

    const A = r.modules.find(m => m.id === "A");
    const B = r.modules.find(m => m.id === "B");
    const C = r.modules.find(m => m.id === "C");

    assert(A !== undefined, "basic: room A exists");
    assert(A?.area === 200, "basic: A.area=200");
    assert(A?.ratioMax === 2, "basic: A.ratioMax=2 (per-room param)");
    assert(A?.cwc === 1, "basic: A.cwc=1");

    assert(B !== undefined, "basic: room B exists");
    assert(B?.w === 10, "basic: B.w=10");
    assert(B?.h === 20, "basic: B.h=20");
    assert(B?.area === 200, "basic: B.area=200");
    assert(B?.ratioMax === 3, "basic: B inherits global ratioMax=3");

    assert(C !== undefined, "basic: room C exists");
    assert(C?.areaMin === 50, "basic: C.areaMin=50");
    assert(C?.sideMin === 5, "basic: C.sideMin=5 (per-room overrides global 10)");
    assert(C?.ratioMax === 3, "basic: C inherits global ratioMax=3");

    const Ar = A?.rules ?? [];
    assert(Ar[0]?.type === "close", "basic: A.rules[0] type=close");
    assert(Ar[0]?.target === "B", "basic: A.rules[0] target=B");

    assert(Ar[1]?.type === "connect", "basic: A.rules[1] type=connect");
    assert(Ar[1]?.any === true, "basic: A.rules[1] any=true");
    assert(JSON.stringify(Ar[1]?.target) === JSON.stringify(["B", "C"]), "basic: A.rules[1] target=[B,C]");
    assert(Ar[1]?.weight === 1.5, "basic: A.rules[1] weight=1.5");
    assert(Ar[1]?.cwl === 50, "basic: A.rules[1] cwl=50");

    assert(Ar[2]?.type === "not_at", "basic: A.rules[2] type=not_at");
    assert(Ar[2]?.dir === "edge", "basic: A.rules[2] dir=edge");

    assert(Ar[3]?.type === "not_at", "basic: A.rules[3] type=not_at");
    assert(Ar[3]?.dir === "north", "basic: A.rules[3] dir=north");

    const Br = B?.rules ?? [];
    assert(Br[0]?.type === "at", "basic: B.rules[0] type=at");
    assert(JSON.stringify(Br[0]?.dir) === JSON.stringify(["north", "east"]), "basic: B.rules[0] dir=[north,east]");
    assert(Br[0]?.weight === 2, "basic: B.rules[0] weight=2");

    const Cr = C?.rules ?? [];
    assert(Cr[0]?.type === "enclosed", "basic: C.rules[0] type=enclosed");
    assert(Cr[0]?.weight === 1, "basic: C.rules[0] weight=1 (default)");
}

// =============================================================================
// inside block
// =============================================================================
console.log("\n=== inside block ===");
{
    const dsl = `
canvas 800 600

room living area=200000
room kitchen area=100000
room suite area=150000

living connect kitchen

inside suite {
  room bed area=80000
  room bath area=30000
  room dressing area=20000
  bed connect bath
  dressing enclosed
}
`;
    const r = parseDSL(dsl);

    assert(r.errors.length === 0, `inside: no errors (got: ${JSON.stringify(r.errors)})`);
    assert(r.warnings.length === 0, `inside: no warnings (got: ${JSON.stringify(r.warnings)})`);

    const suite = r.modules.find(m => m.id === "suite");
    assert(suite?.inside !== undefined, "inside: suite.inside exists");

    const inner = suite?.inside?.modules ?? [];
    assert(inner.length === 3, `inside: suite has 3 inner rooms (got ${inner.length})`);
    assert(inner.some(m => m.id === "bed"), "inside: bed is inner room");
    assert(inner.some(m => m.id === "bath"), "inside: bath is inner room");
    assert(inner.some(m => m.id === "dressing"), "inside: dressing is inner room");

    const bed = inner.find(m => m.id === "bed");
    assert(bed?.rules[0]?.type === "connect", "inside: bed.rules[0] type=connect");
    assert(bed?.rules[0]?.target === "bath", "inside: bed connects bath");

    const dressing = inner.find(m => m.id === "dressing");
    assert(dressing?.rules[0]?.type === "enclosed", "inside: dressing.rules[0] type=enclosed");

    const living = r.modules.find(m => m.id === "living");
    assert(living?.rules[0]?.type === "connect", "inside: living.rules[0] type=connect");
    assert(living?.rules[0]?.target === "kitchen", "inside: living connects kitchen");
}

// =============================================================================
// canvas inside block → error
// =============================================================================
console.log("\n=== canvas inside block (expect error) ===");
{
    const dsl = `
canvas 500 500
room A area=100
inside A {
  canvas 200 200
  room x area=50
}
`;
    const r = parseDSL(dsl);

    assert(r.errors.length >= 1, `canvas-inside: at least one error (got: ${JSON.stringify(r.errors)})`);
    assert(r.errors.some(e => /canvas/i.test(e) && /inside/i.test(e)),
        `canvas-inside: error mentions 'canvas' and 'inside' (got: ${JSON.stringify(r.errors)})`);
}

// =============================================================================
// nested inside (recursive)
// =============================================================================
console.log("\n=== nested inside (recursive) ===");
{
    const dsl = `
canvas 500 500
room outer area=200000

inside outer {
  room inner1 area=80000
  room inner2 area=80000
  inner1 connect inner2

  inside inner1 {
    room deep_a area=40000
    room deep_b area=30000
    deep_a close deep_b
  }
}
`;
    const r = parseDSL(dsl);

    assert(r.errors.length === 0, `nested: no errors (got: ${JSON.stringify(r.errors)})`);

    const outer = r.modules.find(m => m.id === "outer");
    assert(outer?.inside !== undefined, "nested: outer.inside exists");

    const l1 = outer?.inside?.modules ?? [];
    assert(l1.length === 2, `nested: outer has 2 inner rooms (got ${l1.length})`);
    assert(l1.some(m => m.id === "inner1"), "nested: inner1 exists");
    assert(l1.some(m => m.id === "inner2"), "nested: inner2 exists");

    const inner1 = l1.find(m => m.id === "inner1");
    assert(inner1?.inside !== undefined, "nested: inner1.inside exists");

    const l2 = inner1?.inside?.modules ?? [];
    assert(l2.length === 2, `nested: inner1 has 2 deep rooms (got ${l2.length})`);
    assert(l2.some(m => m.id === "deep_a"), "nested: deep_a exists");
    assert(l2.some(m => m.id === "deep_b"), "nested: deep_b exists");

    const deep_a = l2.find(m => m.id === "deep_a");
    assert(deep_a?.rules[0]?.type === "close", "nested: deep_a.rules[0] type=close");
    assert(deep_a?.rules[0]?.target === "deep_b", "nested: deep_a connects deep_b");
}

// =============================================================================
// undeclared room in inside → error
// =============================================================================
console.log("\n=== undeclared room in inside (expect error) ===");
{
    const dsl = `
canvas 500 500
room A area=100
inside B {
  room x area=50
}
`;
    const r = parseDSL(dsl);

    assert(r.errors.length >= 1, `undeclared-inside: at least one error (got: ${JSON.stringify(r.errors)})`);
    assert(r.errors.some(e => e.includes("'B'") || (e.includes("B") && e.includes("not declared"))),
        `undeclared-inside: error mentions room 'B' (got: ${JSON.stringify(r.errors)})`);
}

// =============================================================================
// cross-boundary connect (expect no error, crossBoundary=true)
// =============================================================================
console.log("\n=== cross-boundary connect ===");
{
    const dsl = `
canvas 500 500
room living area=200000
room suite area=150000

inside suite {
  room bed area=80000
  room bath area=30000
  bed connect living required
  bath close living required
}
`;
    const r = parseDSL(dsl);
    const suiteInside = r.modules.find(m => m.id === "suite")?.inside;
    const bedRule = suiteInside?.modules?.find(m => m.id === "bed")?.rules[0];
    const bathRule = suiteInside?.modules?.find(m => m.id === "bath")?.rules[0];

    assert(r.errors.length === 0, `cross-boundary: no errors (got: ${JSON.stringify(r.errors)})`);
    assert(bedRule?.type === "connect", "cross-boundary: bed rule type=connect");
    assert(bedRule?.crossBoundary === true, "cross-boundary: bed rule crossBoundary=true");
    assert(bedRule?.required === true, "cross-boundary: connect required=true preserved");
    assert(bathRule?.crossBoundary === true, "cross-boundary: bath close crossBoundary=true");
    assert(bathRule?.required === false, "cross-boundary: close required stripped to false");
    assert(r.warnings.filter(w => w.includes("not supported on cross-boundary")).length === 1,
        "cross-boundary: the requested close downgrade is diagnosed once");
}

// =============================================================================
// all but syntax
// =============================================================================
console.log("\n=== all but syntax ===");
{
    const dsl = `
canvas 500 500
room A area=100
room B area=100
room C area=100
room D area=100

excl = [C, D]

A close [all but A]
B far [all but A, B]
C connect [all but excl] weight=1.5
[all but A] far D
any [all but A, B] close C
`;
    const r = parseDSL(dsl);

    assert(r.errors.length === 0, `allbut: no errors (got: ${JSON.stringify(r.errors)})`);

    const A = r.modules.find(m => m.id === "A");
    const B = r.modules.find(m => m.id === "B");
    const C = r.modules.find(m => m.id === "C");
    const D = r.modules.find(m => m.id === "D");

    // A close [all but A] → target [B,C,D]
    assert(A?.rules[0]?.type === "close", "allbut: A.rules[0] type=close");
    assert(JSON.stringify(A?.rules[0]?.target) === JSON.stringify(["B", "C", "D"]),
        `allbut: A.rules[0] target=[B,C,D] (got: ${JSON.stringify(A?.rules[0]?.target)})`);

    // B far [all but A, B] → target [C,D]
    assert(B?.rules[0]?.type === "far", "allbut: B.rules[0] type=far");
    assert(JSON.stringify(B?.rules[0]?.target) === JSON.stringify(["C", "D"]),
        `allbut: B.rules[0] target=[C,D] (got: ${JSON.stringify(B?.rules[0]?.target)})`);

    // C connect [all but excl=[C,D]] weight=1.5 → target [A,B]
    assert(C?.rules[0]?.type === "connect", "allbut: C.rules[0] type=connect");
    assert(JSON.stringify(C?.rules[0]?.target) === JSON.stringify(["A", "B"]),
        `allbut: C.rules[0] target=[A,B] (got: ${JSON.stringify(C?.rules[0]?.target)})`);
    assert(C?.rules[0]?.weight === 1.5, "allbut: C.rules[0] weight=1.5");

    // [all but A] far D → B, C, D each get far D
    assert(B?.rules[1]?.type === "far", "allbut: B.rules[1] type=far");
    assert(B?.rules[1]?.target === "D", "allbut: B.rules[1] target=D");
    assert(C?.rules[1]?.type === "far", "allbut: C.rules[1] type=far");
    assert(C?.rules[1]?.target === "D", "allbut: C.rules[1] target=D");
    assert(D?.rules[0]?.type === "far", "allbut: D.rules[0] type=far (D far itself)");
    assert(D?.rules[0]?.target === "D", "allbut: D.rules[0] target=D");

    // any [all but A, B] close C → C and D each get close C, subjectAny=true
    assert(C?.rules[2]?.type === "close", "allbut: C.rules[2] type=close");
    assert(C?.rules[2]?.target === "C", "allbut: C.rules[2] target=C");
    assert(C?.rules[2]?.subjectAny === true, "allbut: C.rules[2] subjectAny=true");
    assert(D?.rules[1]?.type === "close", "allbut: D.rules[1] type=close");
    assert(D?.rules[1]?.target === "C", "allbut: D.rules[1] target=C");
    assert(D?.rules[1]?.subjectAny === true, "allbut: D.rules[1] subjectAny=true");
}

// =============================================================================
// all but undeclared exclusion → error
// =============================================================================
console.log("\n=== all but undeclared exclusion (expect error) ===");
{
    const dsl = `
canvas 500 500
room A area=100
A close [all but Z]
`;
    const r = parseDSL(dsl);

    assert(r.errors.length >= 1, `allbut-err: at least one error (got: ${JSON.stringify(r.errors)})`);
    assert(r.errors.some(e => e.includes("'Z'") || e.includes("Z")),
        `allbut-err: error mentions 'Z' (got: ${JSON.stringify(r.errors)})`);
}

// =============================================================================
// group expansion inside inside block
// Outer scope declares wing = [bed, bath]; inner rule uses wing as a subject.
// Expected: rule expands to both bed and bath, no undeclared-room error.
// =============================================================================
console.log("\n=== group expansion inside inside block ===");
{
    const dsl = `
canvas 500 500
room outer area=200000
wing = [bed, bath]

inside outer {
  room bed area=80000
  room bath area=30000
  room closet area=10000
  wing connect closet
  closet connect wing
}
`;
    const r = parseDSL(dsl);
    const inner = r.modules.find(m => m.id === "outer")?.inside?.modules ?? [];
    const bed = inner.find(m => m.id === "bed");
    const bath = inner.find(m => m.id === "bath");
    const closet = inner.find(m => m.id === "closet");

    // wing as subject: bed and bath should each get a connect-closet rule
    assert(r.errors.length === 0, `group-inside: no errors (got: ${JSON.stringify(r.errors)})`);
    assert(bed?.rules.some(rule => rule.type === "connect" && rule.target === "closet"),
        "group-inside: bed gets connect-closet rule (wing as subject expands)");
    assert(bath?.rules.some(rule => rule.type === "connect" && rule.target === "closet"),
        "group-inside: bath gets connect-closet rule (wing as subject expands)");

    // wing as target: closet should connect to both bed and bath
    assert(closet?.rules.some(rule => rule.type === "connect" &&
            (Array.isArray(rule.target) ? rule.target.includes("bed") && rule.target.includes("bath") : false)),
        "group-inside: closet connect wing expands to [bed,bath] target");
}

// =============================================================================
// Numeric settings, room parameters and rule overrides
// =============================================================================
console.log("\n=== numeric declarations ===");
{
    for (const statement of [
        "canvas 300", "canvas 3x", "canvas x4", "canvas 2x3x4", "canvas -5 10", "canvas 0x4",
        "canvas 3x4cm", "canvas 3 4 flexble", "canvas 3x4 flexible extra", "canvas 3x4 flexible flexible",
        "canvas 1e308x10", "canvas 1e-300 1e-300",
        "ratio_max 3:0", "ratio_max 1:2:3", "ratio_max 1e300:1e-300", "ratio_max 1e-320",
        "side_min", "side_min -1", "side_min 5 required", "side_min 5 flexible extra", "side_max 0",
        "side_max Infinity", "area_min", "area_min 4.5mm", "cwl -1", "cwl -1e-999", "cwc 1.5", "cwc -2",
        "cwc 1.9999999999999999", "seed 9007199254740993", "seed 2.0000000000000001", "seed 42junk",
        "seed 1.25", "seed 1e-999", "seed", "k 0", "k .", "iter -1", "iter 1e309", "initial_t NaN",
        "initial_t Infinity", "initial_t -1", "min_t 0", "cooling_rate 0", "cooling_rate 1", "cooling_rate 1.1",
    ]) {
        const parsed = parseDSL(statement);
        assert(parsed.errors.some(error => error.startsWith("Line 1:") && error.includes(statement.split(" ")[0]))
            && Object.keys(parsed.config).length === 0,
            `numeric: ${statement} reports its source and leaves the setting unset`);
    }

    for (const setting of ["ratio_max", "area_min", "side_max", "cwl", "cwc", "seed", "k", "iter",
        "initial_t", "min_t", "cooling_rate"]) {
        const parsed = parseDSL(setting + " 1 extra");
        assert(parsed.errors.length > 0 && Object.keys(parsed.config).length === 0,
            `numeric: trailing tokens cannot be discarded by ${setting}`);
    }

    const valid = parseDSL([
        "canvas +1.5e1 .5 flexible", "ratio_max +1:2.5", "side_min .75 flexible", "area_min 0",
        "side_max 1e2", "cwl 9", "cwc 2", "seed -7", "k .125", "iter 2.5e-1",
        "initial_t 1e4", "min_t .01", "cooling_rate .9", "room A area=+1.5e1x.5 cwc=0",
        "room B area_min=0 side_min=0 ratio=1:4", "A connect B cwl=0 w=+.25",
    ].join("\n"));
    const cfg = valid.config;
    assert(valid.errors.length === 0 && cfg.canvasW === 15 && cfg.canvasH === .5 && cfg.canvasFlexible
        && cfg.ratioMax === 2.5 && cfg.sideMin === .75 && cfg.sideMinFlexible && cfg.areaMin === 0
        && cfg.sideMax === 100 && cfg.cwl === 9 && cfg.cwc === 2, "numeric: valid geometry retains decimal precision and zero bounds");
    assert(cfg.seed === -7 && cfg.k === .125 && cfg.iter === .25 && cfg.initial_t === 10000
        && cfg.min_t === .01 && cfg.cooling_rate === .9, "numeric: signed seeds, fractional effort and positive temperatures are accepted");
    assert(valid.modules[0].area === 7.5 && valid.modules[0].w === 15 && valid.modules[0].h === .5
        && valid.modules[0].cwc === 0 && valid.modules[0].rules[0].cwl === 0
        && valid.modules[0].rules[0].weight === .25 && valid.modules[1].ratio === .25
        && valid.modules[1].areaMin === 0 && valid.modules[1].sideMin === 0,
        "numeric: room dimensions, oriented ratios and zero room/rule overrides are preserved");
    const compact = parseDSL("canvas +1.5e1x.5 flexible");
    const spaced = parseDSL("canvas +1.5e1 .5 flexible");
    assert(compact.errors.length === 0 && JSON.stringify(compact.config) === JSON.stringify(spaced.config),
        "numeric: compact and spaced canvas spellings produce identical settings");
    const zeros = parseDSL("seed 0\ncwc 0.0e9\ncwl 0\nside_min 0\nroom A");
    assert(zeros.errors.length === 0 && zeros.config.seed === 0 && zeros.config.cwc === 0 && zeros.config.cwl === 0
        && zeros.config.sideMin === 0 && !Object.hasOwn(zeros.config, "k"), "numeric: zero settings survive and solver defaults stay absent");
    for (const [token, expected] of [["2.0", 2], ["1.2e1", 12], ["000120.00e-1", 12],
        ["-9007199254740994", -9007199254740994], [BigInt(Number.MAX_VALUE).toString(), Number.MAX_VALUE]]) {
        const precise = parseDSL("seed " + token);
        assert(precise.errors.length === 0 && precise.config.seed === expected,
            `numeric: exactly representable integral seed ${token} is preserved`);
    }

    for (const attr of ["area=", "area=Infinity", "area=1e309", "area=2x3x4", "area=1e308x10",
        "area=1e-300x1e-300", "area=-1x3", "ratio=2:1:0", "ratio=1e-300:1e300",
        "ratio=1e300:1e-300", "ratio_max=1e-320", "cwc=1.5", "cwc=-1", "cwc=9007199254740993", "area_min=-1",
        "side_min=3cm", "required", "extra"]) {
        const parsed = parseDSL("room A " + attr);
        assert(parsed.errors.some(error => error.includes(attr.split("=")[0]))
            && Object.keys(parsed.modules[0]).length === 2, `numeric: malformed room parameter '${attr}' cannot install a value`);
    }

    for (const value of ["", "-1", "4cm", "NaN", "Infinity", "1e309"]) {
        const parsed = parseDSL("room A\nroom B\nA connect B cwl=" + value);
        assert(parsed.errors.some(error => error.includes("'cwl'")) && !parsed.modules[0].rules.length,
            `numeric: invalid per-rule cwl '${value}' is diagnosed`);
    }

    const retained = parseDSL("canvas 6x8 flexible\ncanvas 9xjunk\nside_min 7 flexible\nside_min 8 bad\n"
        + "room A area=3x4 ratio_max=2\nroom A area=9xjunk ratio_max=3:4:5");
    assert(retained.errors.length === 4 && retained.config.canvasW === 6 && retained.config.canvasH === 8
        && retained.config.canvasFlexible && retained.config.sideMin === 7 && retained.config.sideMinFlexible
        && retained.modules[0].w === 3 && retained.modules[0].h === 4 && retained.modules[0].area === 12
        && retained.modules[0].ratioMax === 2, "numeric: an invalid replacement preserves the last valid setting or attribute");

    const scalar = parseDSL("room A area=5x10 ratio=2\nA enclosed required\nroom A area=900\nroom A cwc=1");
    const a = scalar.modules[0];
    assert(scalar.errors.length === 0 && scalar.modules.length === 1 && a.area === 900 && a.ratio === 2
        && a.cwc === 1 && a.rules[0].required && !Object.hasOwn(a, "w") && !Object.hasOwn(a, "h"),
        "numeric: scalar area replaces both fixed dimensions and preserves rules and unrelated attributes");
    const fixed = parseDSL("room A area=100\nA enclosed\nroom A area=2x3");
    assert(fixed.errors.length === 0 && fixed.modules[0].area === 6 && fixed.modules[0].w === 2
        && fixed.modules[0].h === 3 && fixed.modules[0].rules.length === 1, "numeric: fixed dimensions replace scalar area");
}

// =============================================================================
// comment brace depth tracking
// =============================================================================
console.log("\n=== comment brace depth tracking ===");
{
    const dsl = `
canvas 500 500
room A area=100
inside A {
  # check balance }
  // check balance2 {
  room x area=50
}
`;
    const r = parseDSL(dsl);
    assert(r.errors.length === 0, `comment-depth: no errors (got: ${JSON.stringify(r.errors)})`);
    const A = r.modules.find(m => m.id === "A");
    assert(A?.inside !== undefined, "comment-depth: A.inside exists");
    assert(A?.inside?.modules?.length === 1, "comment-depth: A has 1 module");
}

// =============================================================================
// braces positioning sensitivity in inside declarations
// =============================================================================
console.log("\n=== braces positioning sensitivity ===");
{
    const dsl = `
canvas 500 500
room suite area=150000

inside suite
{
  room bed area=80000
  room bath area=30000
  bed connect bath
}
`;
    const r = parseDSL(dsl);
    assert(r.errors.length === 0, `braces-positioning: no errors (got: ${JSON.stringify(r.errors)})`);
    const suite = r.modules.find(m => m.id === "suite");
    assert(suite?.inside !== undefined, "braces-positioning: suite.inside exists");
    assert(suite?.inside?.modules?.length === 2, "braces-positioning: suite has 2 modules");
}

// =============================================================================
// circular group references (no infinite recursion)
// =============================================================================
console.log("\n=== circular group references ===");
{
    const dsl = `
canvas 500 500
room A area=100
a = [b]
b = [a]
A close a
`;
    // Must terminate (no infinite loop).
    // resolveIds returns the literal group content without recursive expansion,
    // so 'b' (which is not a declared room) triggers a target-undeclared error
    // rather than an infinite loop.
    const r = parseDSL(dsl);
    assert(typeof r === "object" && r !== null, "circular-groups: parseDSL returns an object (no infinite loop)");
    assert(r.errors.length > 0 || r.modules !== undefined,
        "circular-groups: result has errors array or modules array");
}

// =============================================================================
// group arithmetic (+) and group references inside [ ]
// =============================================================================
console.log("\n=== group arithmetic ===");
{
    const dsl = `
canvas 500x500
room a area=100
room b area=100
room c area=100
room d area=100
g1 = [a, b]
g2 = [c]
combo = g1 + g2 + [d]
nested = [g1, d]
overlap = g1 + [a]
combo at edge required
nested enclosed
overlap at north
[g2, d] not at south
`;
    const r = parseDSL(dsl);
    assert(r.errors.length === 0, `group-arith: no errors (got: ${JSON.stringify(r.errors)})`);

    const rulesOf = (id, type) => r.modules.find(m => m.id === id)?.rules.filter(x => x.type === type) ?? [];

    for (const id of ["a", "b", "c", "d"]) {
        assert(rulesOf(id, "at").some(x => x.dir === "edge" && x.required),
            `group-arith: '${id}' gets at-edge from 'combo = g1 + g2 + [d]'`);
    }

    for (const id of ["a", "b", "d"]) {
        assert(rulesOf(id, "enclosed").length === 1,
            `group-arith: '${id}' gets enclosed from 'nested = [g1, d]'`);
    }
    assert(rulesOf("c", "enclosed").length === 0, "group-arith: 'c' not in nested");

    assert(rulesOf("a", "at").filter(x => x.dir === "north").length === 1,
        "group-arith: overlap 'g1 + [a]' dedupes — 'a' gets at-north once");

    for (const id of ["c", "d"]) {
        assert(rulesOf(id, "not_at").some(x => x.dir === "south"),
            `group-arith: '${id}' gets not-at-south from inline '[g2, d]'`);
    }
    assert(rulesOf("a", "not_at").length === 0, "group-arith: 'a' not in '[g2, d]'");
}

console.log("\n=== group arithmetic errors ===");
{
    const r1 = parseDSL("canvas 500x500\nroom a area=100\ng = [a] + + [a]");
    assert(r1.errors.some(e => e.includes("empty term")), "group-arith-err: empty term reported");

    const r2 = parseDSL("canvas 500x500\nroom a area=100\ng = [a + a]");
    assert(r2.errors.some(e => e.includes("cannot parse group term")),
        `group-arith-err: malformed term reported (got: ${JSON.stringify(r2.errors)})`);
}

// =============================================================================
// ratio_max normalization (ratio_max ≥ 1, orientation-agnostic; target ratio untouched)
// =============================================================================
console.log("\n=== ratio_max normalization ===");
{
    const inverted = parseDSL("canvas 100x100\nroom A area=100000 ratio_max=1:6");
    const normal = parseDSL("canvas 100x100\nroom A area=100000 ratio_max=6:1");
    const Ai = inverted.modules.find(m => m.id === "A");
    const An = normal.modules.find(m => m.id === "A");

    assert(Ai?.ratioMax === 6, `ratio_max: 1:6 normalizes to 6 (got ${Ai?.ratioMax})`);
    assert(An?.ratioMax === 6, `ratio_max: 6:1 stays 6 (got ${An?.ratioMax})`);
    assert(Ai?.ratioMax === An?.ratioMax, "ratio_max: 1:6 behaves identically to 6:1");

    const globalInverted = parseDSL("canvas 100x100\nratio_max 1:6\nroom B area=100000");
    assert(globalInverted.config.ratioMax === 6, `ratio_max: global 1:6 normalizes to 6 (got ${globalInverted.config.ratioMax})`);

    const targetRatio = parseDSL("canvas 100x100\nroom A area=100000 ratio=1:6");
    const Ar = targetRatio.modules.find(m => m.id === "A");
    assert(Math.abs((Ar?.ratio ?? 0) - (1 / 6)) < 1e-9, `ratio: target ratio=1:6 stays raw n/d=0.1667 (got ${Ar?.ratio})`);

    for (const bounds of [`1:${Number.MAX_VALUE}`, `${Number.MAX_VALUE}:1`, String(Number.MAX_VALUE)]) {
        const limit = parseDSL(`ratio_max ${bounds}\nroom A ratio_max=${bounds}`);
        assert(limit.errors.length === 0 && limit.config.ratioMax === Number.MAX_VALUE
            && limit.modules[0].ratioMax === Number.MAX_VALUE,
            `ratio_max: '${bounds}' normalizes to the largest finite value at both declaration levels`);
    }
}

// =============================================================================
// algo selection
// =============================================================================
console.log("\n=== algo selection ===");
{
    const absent = parseDSL("room A area=100");
    assert(absent.config.algo === undefined, "algo: absent stays unset");

    const sa = parseDSL("algo sa\nroom A area=100");
    assert(sa.config.algo === "sa", `algo: 'sa' parsed (got ${sa.config.algo})`);
    assert(sa.errors.length === 0, "algo: 'sa' has no errors");

    const grid = parseDSL("algo grid\nroom A area=100");
    assert(grid.config.algo === "grid", `algo: 'grid' parsed (got ${grid.config.algo})`);
    assert(grid.errors.length === 0, "algo: 'grid' has no errors");

    for (const invalid of ["algo", "algo anneal", "algo sa extra", "algo grid extra"]) {
        const parsed = parseDSL(`${invalid}\nroom A area=100`);
        assert(parsed.errors.some(e => e.includes("'algo' expects exactly 'sa' or 'grid'")),
            `algo: '${invalid}' is rejected (got: ${JSON.stringify(parsed.errors)})`);
        assert(parsed.config.algo === undefined, `algo: '${invalid}' stays unset`);
    }

    const nested = parseDSL("algo grid\nroom P area=100\ninside P {\nalgo sa\nroom C area=50\n}");
    assert(nested.errors.some(e => e.includes("'algo' is not allowed inside an 'inside' block")),
        `algo: inside override is rejected (got: ${JSON.stringify(nested.errors)})`);
    const parent = nested.modules.find(m => m.id === "P");
    assert(parent?.inside?.config?.algo === undefined, "algo: inside config stays unset");
}

// =============================================================================
// shapes / shape (grid optimizer)
// =============================================================================
console.log("\n=== shapes / shape ===");
{
    const rect = parseDSL("canvas 100x100\nshapes rect\nroom A area=100");
    assert(rect.config.shapes === "rect", `shapes: global 'rect' parsed (got ${rect.config.shapes})`);
    assert(rect.errors.length === 0, "shapes: global 'rect' has no errors");

    const free = parseDSL("canvas 100x100\nshapes free\nroom A area=100");
    assert(free.config.shapes === "free", `shapes: global 'free' parsed (got ${free.config.shapes})`);

    const required = parseDSL("canvas 100x100\nshape rect required\nroom A area=100");
    assert(required.config.shapes === "rect" && required.config.shapeRequired === true,
        "shape: global required rectangle parsed");
    assert(required.errors.length === 0, "shape: global required rectangle has no errors");

    const bad = parseDSL("canvas 100x100\nshapes round\nroom A area=100");
    assert(bad.errors.some(e => e.includes("shapes")), "shapes: invalid value is an error");

    const missing = parseDSL("canvas 100x100\nshapes\nroom A area=100");
    assert(missing.errors.some(e => e.includes("shapes")), "shapes: missing value is an error");

    const badGlobal = parseDSL("canvas 100x100\nshape rect\nroom A area=100");
    assert(badGlobal.errors.length > 0, "shape: incomplete global required form is an error");

    const namedShape = parseDSL("room shape area=100\nroom A area=100\nshape connect A");
    assert(namedShape.errors.length === 0, "shape: existing room name remains valid");

    const roomShape = parseDSL("canvas 100x100\nroom A area=100 shape=free\nroom B area=100 shape=rect\nroom C area=100 shape=rect:required");
    const A = roomShape.modules.find(m => m.id === "A");
    const B = roomShape.modules.find(m => m.id === "B");
    const C = roomShape.modules.find(m => m.id === "C");
    assert(A?.shape === "free", `shape: room param 'free' parsed (got ${A?.shape})`);
    assert(B?.shape === "rect", `shape: room param 'rect' parsed (got ${B?.shape})`);
    assert(C?.shape === "rect" && C?.shapeRequired === true,
        "shape: per-room required rectangle parsed");

    const badRoom = parseDSL("canvas 100x100\nroom A area=100 shape=blob");
    assert(badRoom.errors.some(e => e.includes("shape")), "shape: invalid room value is an error");

    const badRequiredRoom = parseDSL("canvas 100x100\nroom A area=100 shape=free:required");
    assert(badRequiredRoom.errors.some(e => e.includes("rect:required")),
        "shape: required free-form room is rejected");

    const typo = parseDSL("canvas 100x100\nroom A area=100 shap=rect");
    assert(typo.errors.some(e => e.includes("did you mean 'shape'")), "shape: typo suggestion offered");

    const inherited = parseDSL("canvas 100x100\nshapes free\nroom P area=100\ninside P {\nroom C area=10\n}");
    const P = inherited.modules.find(m => m.id === "P");
    assert(P?.inside?.config?.shapes === "free", `shapes: inherited into inside block (got ${P?.inside?.config?.shapes})`);

    const inheritedRequired = parseDSL("shape rect required\nroom P area=100\ninside P {\nroom C area=10\n}");
    const requiredParent = inheritedRequired.modules.find(m => m.id === "P");
    assert(requiredParent?.inside?.config?.shapeRequired === true,
        "shape: global required rectangle inherited into inside block");

    for (const mode of ["free", "rect"]) {
        const soft = parseDSL(`shape rect required\nshapes ${mode}\nroom A shape=rect:required\nroom A shape=${mode}`);
        assert(soft.errors.length === 0 && soft.config.shapes === mode && soft.config.shapeRequired === false
            && soft.modules[0].shape === mode && soft.modules[0].shapeRequired === false,
            `shape: a soft ${mode} redeclaration clears global and room required strength`);
        const hard = parseDSL(`shapes ${mode}\nshape rect required\nroom A shape=${mode}\nroom A shape=rect:required`);
        assert(hard.errors.length === 0 && hard.config.shapes === "rect" && hard.config.shapeRequired
            && hard.modules[0].shape === "rect" && hard.modules[0].shapeRequired,
            `shape: a hard redeclaration overrides global and room ${mode} preferences`);
    }
    const childPolicy = parseDSL("shape rect required\nroom A\nroom B\ninside A { shapes free\nroom inner }\ninside B { room inner }");
    assert(childPolicy.errors.length === 0 && childPolicy.config.shapeRequired
        && childPolicy.insideBlocks.A.config.shapes === "free" && childPolicy.insideBlocks.A.config.shapeRequired === false
        && childPolicy.insideBlocks.B.config.shapes === "rect" && childPolicy.insideBlocks.B.config.shapeRequired,
        "shape: only the child scope setting a soft mode clears its inherited required strength");
    for (const statement of ["shapes rect required", "shapes free extra", "shape rect required extra", "shape free required"]) {
        const parsed = parseDSL("shape rect required\n" + statement);
        assert(parsed.errors.some(error => error.startsWith("Line 2:") && error.includes("shape"))
            && parsed.config.shapes === "rect" && parsed.config.shapeRequired,
            `shape: invalid declaration '${statement}' preserves the last valid mode and strength`);
    }
    const namedGroup = parseDSL("room A\nroom B\nshape = [A,B]\nshape not at north\nshape rect required");
    assert(namedGroup.errors.length === 0 && namedGroup.config.shapeRequired
        && namedGroup.modules.every(room => room.rules[0].type === "not_at"),
        "shape: the global hard directive coexists with a group named shape used as a rule subject");
}

console.log("\n=== local declarations and bound overrides ===");
{
    const shadowed = parseDSL([
        "room suite", "room bath", "room outdoor", "bed = [outdoor]", "team = [outdoor]",
        "inside suite {", "room bath", "room bed", "room desk", "team = [desk]",
        "bed enclosed", "bath connect bed", "desk connect [bed]", "bath close team", "bed connect outdoor required", "}",
    ].join("\n"));
    const [bath, bed, desk] = shadowed.insideBlocks.suite.modules;
    assert(shadowed.errors.length === 0 && bath.rules[0].target === "bed" && !bath.rules[0].crossBoundary
        && bed.rules[0].type === "enclosed" && desk.rules[0].target === "bed" && !desk.rules[0].crossBoundary,
        "scope: local rooms shadow outer rooms and groups in bare/bracketed targets and subjects");
    assert(bath.rules[1].target === "desk" && !bath.rules[1].crossBoundary && bed.rules[1].target === "outdoor"
        && bed.rules[1].crossBoundary && bed.rules[1].required,
        "scope: a local group overrides an outer group and a real outer sibling remains a cross-boundary target");

    const roomFirst = parseDSL("room A\nroom B\nA = [B]\nA enclosed required");
    assert(roomFirst.errors.length === 1 && roomFirst.errors[0].startsWith("Line 3:") && roomFirst.errors[0].includes("'A'")
        && roomFirst.modules[0].rules[0]?.required && roomFirst.modules[1].rules.length === 0,
        "scope: a group cannot replace a local room and its rules");
    const groupFirst = parseDSL("room B\nA = [B]\nroom A\nA enclosed required");
    assert(groupFirst.errors.length === 1 && groupFirst.errors[0].startsWith("Line 3:") && groupFirst.errors[0].includes("'A'")
        && groupFirst.modules.length === 1 && groupFirst.modules[0].rules[0].required,
        "scope: a room cannot replace a local group");
    const reservedGroup = parseDSL("room A\ncanvas = [A]");
    assert(reservedGroup.errors.some(error => error.includes("canvas") && error.includes("group"))
        && !Object.hasOwn(reservedGroup.config, "canvasW"), "scope: assigning a global directive name cannot mutate config");
    const equalsRoom = parseDSL("room =\nroom A\n[=] connect A");
    assert(equalsRoom.errors.length === 0 && equalsRoom.modules[0].id === "="
        && equalsRoom.modules[0].rules[0]?.target === "A",
        "scope: a two-token declaration can name a room '=' and use it as a rule subject");
    const roomGroup = parseDSL("room = []\nroom A\nA close room");
    assert(roomGroup.errors.length === 0 && roomGroup.modules.length === 1 && roomGroup.modules[0].id === "A"
        && Array.isArray(roomGroup.modules[0].rules[0]?.target) && roomGroup.modules[0].rules[0].target.length === 0,
        "scope: an explicit empty right-hand side still defines a group named room");
    const preservedGroup = parseDSL("room A\nG = [A]\nG =\nG enclosed");
    assert(preservedGroup.errors.length === 1 && preservedGroup.errors[0].startsWith("Line 3:")
        && preservedGroup.modules[0].rules[0]?.type === "enclosed",
        "scope: a missing group right-hand side preserves the earlier binding");
    for (const name of ["w=4", "="]) {
        const assignment = parseDSL(`room A\nroom B\n${name} = [A,B]\n${name} enclosed`);
        assert(assignment.errors.length === 0 && assignment.modules.every(room => room.rules[0]?.type === "enclosed"),
            `scope: the assignment delimiter follows the whole group name '${name}'`);
    }

    const ordering = parseDSL([
        "room 10", "room 2", "room 1", "room Z", "Z close [all but Z]",
        "subjects = [10,2]", "destinations = [Z,1]", "subjects far destinations", "destinations = [Z]", "subjects close destinations",
    ].join("\n"));
    const room10 = ordering.modules.find(room => room.id === "10");
    const room2 = ordering.modules.find(room => room.id === "2");
    assert(ordering.errors.length === 0 && ordering.modules.map(room => room.id).join(",") === "1,2,10,Z"
        && ordering.modules[3].rules[0].target.join(",") === "10,2,1",
        "scope: numeric room keys retain object enumeration order and all-but retains declaration order");
    assert(room10.rules[0] !== room2.rules[0] && room10.rules[0].target === room2.rules[0].target
        && room10.rules[0].target.join(",") === "Z,1" && room10.rules[1].target === "Z" && room2.rules[1].target === "Z",
        "scope: named target groups retain shared arrays and bind at the rule's declaration");

    const supplied = Object.assign(Object.create({ inherited: ["A"] }), { owned: ["A"] });
    const parentMap = parseDSL("room A\ninherited enclosed\nowned enclosed", true, new Set(), supplied);
    assert(parentMap.errors.length === 1 && parentMap.errors[0].includes("unknown directive 'inherited'")
        && parentMap.modules[0].rules.length === 1, "scope: only own properties of a supplied enclosing group map are declarations");

    const flexible = parseDSL("side_min 15 flexible\nroom implicit\nroom equal side_min=15\nroom different side_min=7\nroom zero side_min=0");
    assert(flexible.errors.length === 0 && !Object.hasOwn(flexible.modules[0], "sideMin")
        && flexible.modules[1].sideMin === 15 && flexible.modules[2].sideMin === 7 && flexible.modules[3].sideMin === 0,
        "side_min: a flexible global does not become a room override and all explicit values keep their origin");
    const strict = parseDSL("side_min 15 flexible\nside_min 10\nroom inherited\nroom zero side_min=0");
    assert(strict.errors.length === 0 && strict.config.sideMinFlexible === false && strict.modules[0].sideMin === 10
        && strict.modules[1].sideMin === 0, "side_min: a strict global is inherited without replacing an explicit zero");

    const frontage = flag => parseDSL(`side_min 80 ${flag}\nroom outside\nroom P area=50x50\ninside P { room C side_min=60\nC connect outside required }`);
    for (const flag of ["flexible", ""]) {
        assert(frontage(flag).warnings.some(warning => warning.startsWith("[FEASIBILITY_INSIDE_FRONTAGE]") && warning.includes("shortfall 10 cm")),
            "side_min: feasibility uses an explicit room bound under both global policies");
    }
    const noBound = parseDSL("side_min 80\nroom outside\nroom P area=50x50\ninside P { room C side_min=0\nC connect outside required }");
    assert(noBound.errors.length === 0 && !noBound.warnings.some(warning => warning.startsWith("[FEASIBILITY_INSIDE_FRONTAGE]")),
        "side_min: an explicit zero disables an inherited bound in the feasibility verdict");
}

// =============================================================================
// SA advisory weight semantics warning
// =============================================================================
console.log("\n=== SA advisory weight semantics warning ===");
{
    const weighted = parseDSL("room A area=100\nroom B area=100\nA far B weight=5");
    const weightWarnings = weighted.warnings.filter(warning => warning.includes("SA advisory weight=N"));
    assert(weightWarnings.length === 1, `weight-warning: emitted once (got ${JSON.stringify(weighted.warnings)})`);
    assert(weightWarnings[0].includes("min(1 + log2(N), 25)")
        && weightWarnings[0].includes("min(initial_t / T / 100, 1)"),
        "weight-warning: names compressed target and temperature ramp separately");
    assert(weightWarnings[0].includes("weight=5 therefore targets 3.322, starts at 1.023")
        && weightWarnings[0].includes("final per-rule scores use 3.322"),
        "weight-warning: gives concrete weight=5 target/start/report example");
    assert(weightWarnings[0].includes("required bypasses compression and ramp"),
        "weight-warning: distinguishes required-rule semantics");

    const nested = parseDSL("room P area=200\ninside P {\nroom A area=100\nroom B area=100\nA close B weight=0.5\n}");
    assert(nested.warnings.filter(warning => warning.includes("SA advisory weight=N")).length === 1,
        "weight-warning: nested advisory weights produce one root warning");

    const requiredOnly = parseDSL("room A area=100\nroom B area=100\nA far B weight=5 required");
    assert(!requiredOnly.warnings.some(warning => warning.includes("SA advisory weight=N")),
        "weight-warning: required-only weights do not produce advisory warning");

    const grid = parseDSL("algo grid\nroom A area=100\nroom B area=100\nA far B weight=5");
    assert(!grid.warnings.some(warning => warning.includes("SA advisory weight=N")),
        "weight-warning: grid DSL does not receive SA warning");

    for (const invalidWeight of ["0", "-1", "nope", "Infinity", "1e309", "5cm"]) {
        const invalid = parseDSL(`room A area=100\nroom B area=100\nA far B weight=${invalidWeight}`);
        assert(invalid.errors.some(error => error.includes("'weight'")),
            `weight-warning: invalid weight '${invalidWeight}' is rejected`);
    }
}

// =============================================================================
// Parse-time feasibility lints
// =============================================================================
console.log("\n=== parse-time feasibility lints ===");
{
    const frontage = parseDSL(`
        canvas 1400x1100
        ratio_max 5:3
        side_min 175
        cwl 125
        room hallway
        room loud area=300000
        inside loud {
            room child_1 area=100000
            room child_2 area=100000
            room child_3 area=100000
            [child_1, child_2, child_3] connect hallway required
        }
        loud connect hallway required
    `);
    const frontageWarnings = frontage.warnings.filter(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]"));
    assert(frontageWarnings.length === 1,
        `feasibility-frontage: one deduplicated warning (got ${JSON.stringify(frontage.warnings)})`);
    assert(["top / loud", "top / loud / child_1", "top / loud / child_2", "top / loud / child_3", "top / hallway"]
            .every(path => frontageWarnings[0].includes(path)),
        "feasibility-frontage: warning names parent, children, and target room paths");
    assert(frontageWarnings[0].includes("734.8 cm")
        && frontageWarnings[0].includes("707.1 cm")
        && frontageWarnings[0].includes("shortfall 27.7 cm")
        && frontageWarnings[0].includes("area=300000 cm²")
        && frontageWarnings[0].includes("ratio_max=1.667"),
        `feasibility-frontage: warning quantifies inherited geometry conflict (got ${frontageWarnings[0]})`);
    assert(frontage.errors.length === 0, `feasibility-frontage: fixture parses (got ${JSON.stringify(frontage.errors)})`);
    assert(frontage.modules.find(module => module.id === "loud")?.inside?.modules.every(child => child.ratioMax === 5 / 3 && child.sideMin === 175),
        "feasibility-frontage: lint reads inherited geometry without changing parsed children");
    assert(!JSON.stringify(frontage.modules).includes("FEASIBILITY_"),
        "feasibility-frontage: lint does not annotate parser AST");

    function frontageFor(outer, inner) {
        const dsl = ["room P area=100x100", ...outer, "inside P {", ...inner, "}"].join("\n");
        const parsed = parseDSL(dsl);
        assert(parsed.errors.length === 0, `feasibility-frontage: valid fixture (got ${JSON.stringify(parsed.errors)})`);
        return parsed.warnings.filter(warning => warning.startsWith("[FEASIBILITY_INSIDE_FRONTAGE]"));
    }

    const hall = ["room Hall area=10x100"];
    const twoStrips = ["room A area=50x100", "room B area=50x100"];
    // Two 50-by-100 strips can each reach a different exterior room on opposite walls.
    const splitWalls = frontageFor(["room L area=10x100", "room R area=10x100"], [
        ...twoStrips, "[A,B] connect any [L,R] cwl=60 required",
    ]);
    assert(splitWalls.length === 0, "feasibility-frontage: alternative exterior rooms may be on different walls");

    // A, middle, and B fill the parent from left to right. Both children can reach middle.
    const localAlternative = frontageFor(hall, [
        "room A area=40x100", "room middle area=20x100", "room B area=40x100",
        "[A,B] connect any [middle,Hall] cwl=60 required",
    ]);
    assert(localAlternative.length === 0, "feasibility-frontage: a local alternative can satisfy the rule");

    for (const target of ["any Hall", "[Hall,Hall]", "any [Hall,Hall]"]) {
        const sameWall = frontageFor(hall, [
            ...twoStrips, "A connect Hall cwl=60 required", `B connect ${target} cwl=60 required`,
        ]);
        assert(sameWall.length === 1 && sameWall[0].includes("targeting [top / Hall] needs at least 120 cm"),
            `feasibility-frontage: ${target} has one compulsory target, shared with the other rule`);
    }

    const allTargets = frontageFor([...hall, "room R", "room middle"], [
        ...twoStrips, "room middle", "A connect Hall cwl=40 required",
        "A connect [Hall,R,middle,Hall] cwl=60 required", "B connect [R,middle,Hall] cwl=60 required",
    ]);
    assert(allTargets.length === 2 && allTargets[0].includes("targeting [top / Hall] needs at least 120 cm")
        && allTargets[1].includes("targeting [top / R] needs at least 120 cm"),
        "feasibility-frontage: all-target rules count the strongest demand per child for each external room");

    const interleaved = frontageFor([...hall, "room X", "room Y"], [
        "room A", "room B", "room C", "room D", "A connect [Hall,X] cwl=60 required",
        "B connect [Hall,Y] cwl=50 required", "C connect [X,Hall] cwl=10 required",
        "any [B,D] connect [Y,Hall] cwl=60 required", "any [C,D] connect [Hall,X] cwl=20 required",
    ]);
    assert(interleaved.length === 1 && interleaved[0].includes(
        "[top / P / A=60 cm, top / P / B=50 cm, top / P / C=10 cm, any [top / P / B, top / P / D] adds at least 10 cm] targeting [top / Hall] needs at least 130 cm"),
        "feasibility-frontage: intersecting target sets preserve child order and the first equally limiting group");

    const distinctNames = frontageFor(["room L|R area=10x100", "room L area=60x10", "room R area=10x100"], [
        "room A area=40x100", "room B area=60x100",
        "A connect L|R cwl=60 required", "B connect [L,R] cwl=60 required",
    ]);
    assert(distinctNames.length === 0, "feasibility-frontage: a room named L|R is distinct from targets L and R");

    const containingRoom = frontageFor([], [...twoStrips, "[A,B] connect P cwl=60 required"]);
    assert(containingRoom.length === 0, "feasibility-frontage: the containing room cannot supply a sibling's external wall");

    const unknownAlternative = frontageFor(hall, [
        "room A area=20x70", "room B area=80x100", "room C",
        "A connect Hall cwl=70 required", "any [B,C] connect Hall required",
    ]);
    assert(unknownAlternative.length === 0, "feasibility-frontage: a subject with unknown geometry can fulfill its group");

    const incremental = frontageFor(hall, [
        "room A", "room B", "room C", "A connect Hall cwl=70 required", "B connect Hall cwl=35 required",
        "any [A,B] connect Hall cwl=90 required", "any [B,C] connect Hall cwl=60 required",
    ]);
    assert(incremental.length === 1 && incremental[0].includes("any [top / P / B, top / P / C] adds at least 25 cm")
        && incremental[0].includes("needs at least 130 cm"),
        "feasibility-frontage: overlapping subject groups only add their largest minimum beyond mandatory frontage");

    for (const [parameter, count] of [["cwl=0", 0], ["", 1]]) {
        const inheritedCwl = frontageFor(["cwl 80", ...hall], [
            "room A", "room B", `[A,B] connect Hall ${parameter} required`,
        ]);
        assert(inheritedCwl.length === count,
            `feasibility-frontage: ${parameter || "an omitted cwl"} yields ${count} warnings with inherited cwl=80`);
    }

    const childGeometry = frontageFor(hall, [
        "room A area=60x70", "room B area=3600 ratio=1", "[A,B] connect Hall required",
    ]);
    assert(childGeometry.length === 1 && childGeometry[0].includes("needs at least 120 cm")
        && childGeometry[0].includes("explicit dimensions") && childGeometry[0].includes("area with ratio or ratio_max"),
        "feasibility-frontage: warning explains bounds from explicit dimensions and fixed ratios");

    const fractionalFrontage = frontageFor(hall, ["room A", "A connect Hall cwl=100.00003 required"]);
    assert(fractionalFrontage.length === 1 && fractionalFrontage[0].includes("shortfall 0.00003 cm"),
        "feasibility-frontage: a small positive difference retains significant digits");

    const duplicateRule = parseDSL(`
        ratio_max 1:1
        side_min 60
        room outside area=10000
        room parent area=10000
        inside parent {
            room child
            child connect outside required
            child connect outside required
        }
    `);
    assert(!duplicateRule.warnings.some(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]")),
        "feasibility-frontage: duplicate child constraint does not double-count frontage");

    const feasibleFrontage = parseDSL(`
        ratio_max 1:1
        side_min 50
        room outside area=10000
        room parent area=40000
        inside parent {
            room child_a area=10000
            room child_b area=10000
            [child_a, child_b] connect outside required
        }
    `);
    assert(!feasibleFrontage.warnings.some(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]")),
        "feasibility-frontage: exact-fit requested frontage is not warned");

    const nestedFrontage = parseDSL(`
        ratio_max 1:1
        side_min 60
        room outer area=40000
        inside outer {
            room outside area=10000
            room middle area=10000
            inside middle {
                room child_a
                room child_b
                [child_a, child_b] connect outside required
            }
        }
    `);
    const nestedFrontageWarnings = nestedFrontage.warnings.filter(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]"));
    assert(nestedFrontageWarnings.length === 1 && nestedFrontageWarnings[0].includes("top / outer / middle")
        && nestedFrontageWarnings[0].includes("top / outer / middle / child_a")
        && nestedFrontageWarnings[0].includes("top / outer / outside"),
        `feasibility-frontage: lint recurses with fully scoped paths (got ${JSON.stringify(nestedFrontageWarnings)})`);

    const subjectAnyFrontage = parseDSL(`
        ratio_max 1:1
        side_min 60
        room outside area=10000
        room parent area=10000
        inside parent {
            room child_a
            room child_b
            any [child_a, child_b] connect outside required
        }
    `);
    assert(!subjectAnyFrontage.warnings.some(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]")),
        "feasibility-frontage: subject-any group contributes one feasible frontage requirement");

    const infeasibleSubjectAny = parseDSL(`
        ratio_max 1:1
        side_min 60
        room outside area=10000
        room parent area=2500
        inside parent {
            room child_a
            room child_b
            any [child_a, child_b] connect outside required
        }
    `);
    const subjectAnyWarnings = infeasibleSubjectAny.warnings.filter(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]"));
    assert(subjectAnyWarnings.length === 1 && subjectAnyWarnings[0].includes("any [top / parent / child_a, top / parent / child_b] adds at least 60 cm")
        && subjectAnyWarnings[0].includes("shortfall 10 cm"),
        `feasibility-frontage: infeasible subject-any group contributes one conservative requirement (got ${JSON.stringify(subjectAnyWarnings)})`);

    const overlappingSubjectAny = parseDSL(`
        ratio_max 1:1
        side_min 60
        room outside area=10000
        room parent area=10000
        inside parent {
            room child_a
            room child_b
            any [child_a, child_b] connect outside required
            any [child_a, child_b] connect outside required
        }
    `);
    assert(!overlappingSubjectAny.warnings.some(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]")),
        "feasibility-frontage: overlapping subject-any groups are not double-counted");

    const flexibleFrontage = parseDSL(`
        ratio_max 1:1
        side_min 150 flexible
        cwl 20
        room outside area=10000
        room parent area=10000
        inside parent {
            room child_a
            room child_b
            [child_a, child_b] connect outside required
        }
    `);
    assert(!flexibleFrontage.warnings.some(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]")),
        "feasibility-frontage: flexible side_min is not claimed as required frontage");

    const unknownFrontage = parseDSL(`
        side_min 100
        room outside area=10000
        room parent area=10000
        inside parent {
            room child_a
            room child_b
            [child_a, child_b] connect outside required
        }
    `);
    assert(!unknownFrontage.warnings.some(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]")),
        "feasibility-frontage: unknown parent area/ratio does not produce a feasibility claim");

    const advisoryFrontage = parseDSL(`
        ratio_max 1:1
        side_min 60
        room outside area=10000
        room parent area=10000
        inside parent {
            room child_a
            room child_b
            [child_a, child_b] connect outside
        }
    `);
    assert(!advisoryFrontage.warnings.some(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]")),
        "feasibility-frontage: advisory cross-boundary connects do not produce required-frontage warning");

    const gridFrontage = parseDSL(`
        algo grid
        ratio_max 1:1
        side_min 60
        room outside area=10000
        room parent area=10000
        inside parent {
            room child_a
            room child_b
            [child_a, child_b] connect outside required
        }
    `);
    assert(!gridFrontage.warnings.some(warning => warning.includes("[FEASIBILITY_INSIDE_FRONTAGE]")),
        "feasibility-frontage: SA rectangular bound is not claimed for grid geometry");

    const contradictoryAt = parseDSL(`
        room outer area=10000
        inside outer {
            room middle area=5000
            inside middle {
                room leaf area=1000
                leaf at north required
                leaf at south required
            }
        }
    `);
    const atWarnings = contradictoryAt.warnings.filter(warning => warning.includes("[FEASIBILITY_REQUIRED_AT_CONFLICT]"));
    assert(atWarnings.length === 1 && atWarnings[0].includes("top / outer / middle / leaf")
        && atWarnings[0].includes("at north required") && atWarnings[0].includes("at south required")
        && atWarnings[0].includes("full scope height"),
        `feasibility-at: recursive warning names room path and opposing constraints (got ${JSON.stringify(atWarnings)})`);

    const gridPins = parseDSL(`
        algo grid
        room P area=100x100
        P at east west required
        inside P {
            room A area=6000
            room B area=4000
            A at north south required
        }
    `);
    const gridPinWarnings = gridPins.warnings.filter(warning => warning.startsWith("[FEASIBILITY_REQUIRED_AT_CONFLICT]"));
    assert(gridPins.errors.length === 0 && gridPinWarnings.length === 1
        && gridPinWarnings[0].includes("top / P:") && gridPinWarnings[0].includes("full scope width"),
        "feasibility-at: grid checks top-level pins and ignores nested directional pins");

    const compatibleAt = parseDSL(`
        room A area=1000
        room B area=1000
        room C area=1000
        A at north east required
        B at north
        B at south
        any [B, C] at north south required
    `);
    assert(!compatibleAt.warnings.some(warning => warning.includes("[FEASIBILITY_REQUIRED_AT_CONFLICT]")),
        "feasibility-at: perpendicular required, advisory opposing, and subject-any pins avoid false conflict warning");

    const areaOverflow = parseDSL(`
        canvas 100x100
        room A area=6000
        room B area=5000
        room unknown
    `);
    const areaWarnings = areaOverflow.warnings.filter(warning => warning.includes("[FEASIBILITY_AREA_OVERFLOW]"));
    assert(areaWarnings.length === 1 && areaWarnings[0].includes("top / A") && areaWarnings[0].includes("top / B")
        && areaWarnings[0].includes("11000 cm²") && areaWarnings[0].includes("10000 cm²")
        && areaWarnings[0].includes("shortfall 1000 cm²"),
        `feasibility-area: strict-canvas warning names known rooms and quantifies shortfall (got ${JSON.stringify(areaWarnings)})`);

    const fractionalArea = parseDSL("canvas 100x100\nroom A area=10000.04");
    assert(fractionalArea.errors.length === 0
        && fractionalArea.warnings.some(warning => warning.startsWith("[FEASIBILITY_AREA_OVERFLOW]")
            && warning.includes("shortfall 0.04 cm²")),
        "feasibility-area: a positive difference below half a tenth keeps its magnitude");

    for (const dsl of [
        "canvas 100x100\nroom A area=6000\nroom B area=4000",
        "canvas 100x100 flexible\nroom A area=6000\nroom B area=5000",
        "algo grid\ncanvas 100x100\nroom A area=6000\nroom B area=5000",
        "room A area=6000\nroom B area=5000",
    ]) {
        const parsed = parseDSL(dsl);
        assert(!parsed.warnings.some(warning => warning.includes("[FEASIBILITY_AREA_OVERFLOW]")),
            `feasibility-area: equal, flexible, grid, or unknown canvas avoids overflow claim (got ${JSON.stringify(parsed.warnings)})`);
    }
}

// =============================================================================
// Grouped rules
// =============================================================================
console.log("\n=== grouped rule grammar and operand ownership ===");
{
    for (const subjects of ["[A,B]", "[]"]) {
        for (const [suffix, diagnostic] of [
            ["", "missing rule verb"], ["enclsoed", "did you mean 'enclosed'"],
            ["not north", "expected 'at' after 'not'"], ["not_ar north", "did you mean 'not_at'"],
            ["no at north", "did you mean 'not'"], ["connect", "expects a target"],
            ["connect any", "expects a target"], ["connect required", "expects a target"],
            ["connect w=4", "expects a target"], ["connect [A", "unclosed '['"],
            ["connect A B required", "unexpected rule parameter 'B'"], ["close A required=false", "bare 'required'"],
            ["enclosed requred", "did you mean 'required'"], ["enclosed weight=0", "'weight'"],
            ["at required", "expects a direction"], ["not at weight=1", "expects a direction"],
            ["at narth", "unknown direction 'narth'"], ["at north required south", "unexpected rule parameter 'south'"],
            ["connect [unknown]", "target 'unknown'"], ["connect [all but absent]", "exclusion 'absent'"],
        ]) {
            const parsed = parseDSL(`room A\nroom B\nS = ${subjects}\nS ${suffix}\nB enclosed required`);
            assert(parsed.errors.length === 1 && parsed.errors[0].startsWith("Line 4:") && parsed.errors[0].includes(diagnostic)
                && parsed.modules[0].rules.length === 0 && parsed.modules[1].rules.length === 1
                && parsed.modules[1].rules[0].required,
                `rule grammar: '${suffix}' on ${subjects} reports one source diagnostic and parsing resumes`);
        }
    }
    for (const empty of ["[]", "none", "[all but A]"]) {
        const declarations = "room A\nnone = []\n";
        const sourceAny = parseDSL(declarations + `any ${empty} enclosed`);
        const targetAny = parseDSL(declarations + `A connect any ${empty} required`);
        const universal = parseDSL(declarations + `${empty} enclosed\nA close ${empty}`);
        assert(sourceAny.errors.length === 1 && sourceAny.errors[0].includes("at least one subject")
            && !sourceAny.modules[0].rules.length, `rule grammar: 'any ${empty}' needs a subject witness`);
        assert(targetAny.errors.length === 1 && targetAny.errors[0].includes("at least one target")
            && !targetAny.modules[0].rules.length, `rule grammar: target-side 'any ${empty}' needs a witness`);
        assert(universal.errors.length === 0 && universal.modules[0].rules.length === 1
            && Array.isArray(universal.modules[0].rules[0].target) && universal.modules[0].rules[0].target.length === 0,
            `rule grammar: universal ${empty} has empty-set semantics`);
    }
    const unknownOption = parseDSL("room A\nroom B\n[A,B] connect A cwll=3");
    assert(unknownOption.errors.length === 0 && unknownOption.warnings.length === 1
        && unknownOption.warnings[0].includes("did you mean 'cwl'") && unknownOption.modules.every(room => room.rules.length === 1),
        "rule grammar: a grouped unknown named option produces one warning");
    for (const name of ["required", "w=4", "not", "north", "shape", "café", "0", "b-5", "="]) {
        const parsed = parseDSL(`room A\nroom ${name}\nA connect ${name} required`);
        assert(parsed.errors.length === 0 && parsed.modules.find(room => room.id === "A").rules[0]?.target === name
            && parsed.modules.find(room => room.id === "A").rules[0].required,
            `rule grammar: declared operand '${name}' is distinct from the following flag`);
    }
    const ordinary = parseDSL("room A\nroom B\nany [all but B] not at north\nA close [all but A]");
    const spaced = parseDSL("room A\nroom B\nany\t[all   but\tB] not_at north\nA close [all\tbut   A]");
    assert(ordinary.errors.length === 0 && JSON.stringify(spaced) === JSON.stringify(ordinary),
        "rule grammar: whitespace and both not-at spellings preserve the complete result");
    const commas = parseDSL("room A\nroom B\n[,A,] enclosed\nA close [all but A,]");
    assert(commas.errors.length === 0 && commas.modules[0].rules[0].type === "enclosed"
        && commas.modules[0].rules[1].target === "B", "rule grammar: subject and exclusion lists retain optional empty comma positions");
    const bracketName = parseDSL("room [name\n[name enclosed");
    assert(bracketName.errors.length === 0 && bracketName.modules[0].rules[0].type === "enclosed",
        "rule grammar: a declared bare subject starting with '[' can retain its literal identifier");

    const shared = parseDSL([
        "room A", "room B", "room C", "room D", "S = [A,B]", "T = [D,C]",
        "any S connect any T w=2 cwl=0 required", "S far T", "S close [T,C]", "S far [all but S]",
        "S at north east", "S not at south west", "S close [D,D]",
    ].join("\n"));
    const [a, b] = shared.modules;
    assert(shared.errors.length === 0 && a.rules.length === 7 && a.rules.every((rule,i) => rule !== b.rules[i])
        && a.rules[0].subjectGroupId === 0 && b.rules[0].subjectGroupId === 0 && !Object.hasOwn(a.rules[1], "subjectGroupId")
        && a.rules[0].weight === 2 && a.rules[0].cwl === 0 && a.rules[0].required && a.rules[0].any && a.rules[0].subjectAny,
        "rule ownership: every attachment owns its rule and grouped flags and zero wall overrides survive");
    assert(a.rules[0].target === b.rules[0].target && a.rules[0].target === a.rules[1].target
        && a.rules[0].target.join(",") === "D,C", "rule ownership: bare named targets are shared across subjects and statements");
    for (const [index, field, expected] of [[2,"target","D,C,C"], [3,"target","C,D"], [4,"dir","north,east"],
        [5,"dir","south,west"], [6,"target","D,D"]]) {
        const first = a.rules[index][field], other = b.rules[index][field];
        assert(first !== other && first.join(",") === expected && other.join(",") === expected,
            `rule ownership: ${field} preserves source order, multiplicity and independent arrays for ${expected}`);
        first.push("changed");
        assert(other.join(",") === expected, `rule ownership: another subject keeps its own ${field}`);
    }
    const scoped = parseDSL([
        "room P", "room A", "room B", "room C", "T = [A,B]", "any [P] close T",
        "inside P {", "room x", "room y", "any [x,y] connect T required",
        "inside x { room leaf", "any [leaf] at north } }",
        "T = [C,B]", "any [P] far T", "cwl 15",
    ].join("\n"));
    const parent = scoped.modules[0], [x, y] = parent.inside.modules;
    assert(scoped.errors.length === 0 && parent.rules[0].target.join(",") === "A,B"
        && parent.rules[1].target.join(",") === "C,B" && x.rules[0].target === parent.rules[1].target
        && y.rules[0].target === parent.rules[1].target && x.rules[0].crossBoundary && x.rules[0].required,
        "rule ownership: parent rules bind in order and children share the parent's final binding");
    assert(parent.rules[0].subjectGroupId === 0 && parent.rules[1].subjectGroupId === 1
        && x.rules[0].subjectGroupId === 0 && y.rules[0].subjectGroupId === 0 && x.inside.modules[0].rules[0].subjectGroupId === 0
        && scoped.insideBlocks.P === parent.inside && parent.inside.insideBlocks.x === x.inside && x.inside.config.cwl === 15,
        "rule ownership: existential IDs reset per scope and both public paths share each finalized child");
    const union = parseDSL("room A\nroom B\nroom C\nX = [C,A]\nY = [B,C]\nZ = X + [Y,A,X] + Y\nA close Z\nZ enclosed");
    assert(union.errors.length === 0 && union.modules[0].rules[0].target.join(",") === "C,A,B"
        && union.modules.every(room => room.rules.filter(rule => rule.type === "enclosed").length === 1),
        "rule ownership: streamed overlapping bare and bracket union terms retain first-occurrence order");
}

console.log("\n=== effective grouped warnings ===");
{
    const nested = (verb, subject, algo) => parseDSL(`algo ${algo}\nroom P\nroom H\nouter = [H]\ninside P { room A\nroom B\n${subject} ${verb} [outer] weight=5 required }`);
    for (const verb of ["close", "far"]) {
        const parsed = nested(verb, "[A,B]", "sa");
        assert(parsed.errors.length === 0 && parsed.insideBlocks.P.modules.every(room => room.rules[0].target === "H"
            && room.rules[0].crossBoundary && room.rules[0].required === false)
            && parsed.warnings.filter(w => w.includes("not supported on cross-boundary")).length === 1
            && parsed.warnings.filter(w => w.includes("SA advisory weight=N")).length === 1,
            `rule warnings: paired ${verb} downgrades once and its emitted soft rules explain the SA weight`);
    }
    for (const [verb, subject, algo] of [["connect","[A,B]","sa"], ["close","[]","sa"], ["close","[A,B]","grid"]]) {
        const parsed = nested(verb, subject, algo);
        assert(parsed.errors.length === 0 && !parsed.warnings.some(w => w.includes("SA advisory weight=N")),
            `rule warnings: ${algo} ${subject} ${verb} uses only effective attached advisory rules`);
    }
    const laterError = parseDSL("room A\nroom B\nA close B w=2\nB connect");
    assert(laterError.errors.length === 1 && laterError.warnings.filter(w => w.includes("SA advisory weight=N")).length === 1,
        "rule warnings: a valid weighted rule survives an unrelated later syntax error");
}


// =============================================================================
// Spelling suggestions and classic scripts
// =============================================================================
console.log("\n=== bounded spelling suggestions and classic-script comments ===");
{
    const longName = "a".repeat(256);
    const unrelated = parseDSL(`room ${longName}\n${"b".repeat(256)} enclosed`);
    assert(unrelated.errors.length > 0 && unrelated.errors.every(error => !error.includes("did you mean")),
        "suggestions: large edit distances do not wrap into a false match");
    for (const typo of [longName.slice(0, -1) + "b", "b" + longName.slice(1, -1) + "b", longName + "b"]) {
        const parsed = parseDSL(`room ${longName}\n${typo} enclosed`);
        assert(parsed.errors.some(error => error.includes(`did you mean '${longName}'`)),
            "suggestions: one- and two-edit long identifiers retain useful suggestions");
    }
    const tied = parseDSL("room caller\nroom cat\nroom bat\ncaller connect hat");
    assert(tied.errors.some(error => error.includes("did you mean 'cat'")),
        "suggestions: equal-distance candidates retain declaration order");

    const fs = require("node:fs");
    const path = require("node:path");
    const vm = require("node:vm");
    const context = vm.createContext({ wongLiuSimulatedAnnealing() {} });
    for (const name of ["parser.js", "orchestrator.js"]) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, name), "utf8"), context, { filename: name });
    }
    const dsl = "room P\ninside P {\n// brace narrative { }\nroom C // }\n}";
    const browserParsed = context.parseDSL(dsl);
    assert(JSON.stringify(browserParsed) === JSON.stringify(parseDSL(dsl)),
        "comments: classic-script parser keeps its own slash-comment handler");
    assert(browserParsed.errors.length === 0 && browserParsed.modules[0].inside.modules[0].id === "C",
        "comments: braces in slash comments do not change nested scope structure");
}

console.log("\n=== single-pass scopes, comments, and physical source lines ===");
{
    const body = "room bed area=50";
    const expanded = parseDSL(`room suite area=100\ninside suite {\n${body}\n}\nroom kitchen area=100`);
    for (const block of [`inside suite { ${body} }`, `inside suite{${body}}`, `inside suite\n{ ${body} }`]) {
        const compact = parseDSL(`room suite area=100\n${block}\nroom kitchen area=100`);
        assert(JSON.stringify(compact) === JSON.stringify(expanded),
            "scope scan: compact and split-opening blocks preserve the complete AST and following sibling");
    }
    const nested = parseDSL("inside suite { inside bath { room sink }\nroom bath }\ncwl 15\nroom suite\nroom hall");
    assert(nested.errors.length === 0
        && nested.modules[0].inside.modules[0].inside.modules[0].id === "sink",
        "scope scan: nested compact blocks are collected before the parent declarations are parsed");
    const lateParent = parseDSL("inside suite\n# between header and brace\n{ room bed\nbed connect hall required }\ncwl 15\nroom suite\nroom hall");
    const lateBed = lateParent.modules[0]?.inside?.modules[0];
    assert(lateParent.errors.length === 0 && lateParent.modules[0].inside.config.cwl === 15
        && lateBed.rules[0].crossBoundary === true && lateBed.rules[0].target === "hall",
        "scope scan: children inherit final parent settings and can reference a later outer declaration");
    assert(lateParent.insideBlocks.suite === lateParent.modules[0].inside,
        "scope scan: public insideBlocks remains an alias of the attached child scope");

    const commentFree = "algo grid\nroom A\nroom B\nteam = [A, B]\nA enclosed\nB at north\ninside A { room child }";
    for (const marker of ["#", "//"]) {
        const commented = commentFree.split("\n").map(line => `${line} ${marker} required weight=100 { } narrative`).join("\n");
        assert(JSON.stringify(parseDSL(commented)) === JSON.stringify(parseDSL(commentFree)),
            `scope scan: ${marker} comments cannot become rule flags, weights, directions, or braces`);
    }
    const commentedInner = parseDSL("room suite\ninside suite {\nroom bed\nbed enclosed # required\n}");
    assert(commentedInner.errors.length === 0 && !commentedInner.modules[0].inside.modules[0].rules[0].required,
        "scope scan: a child comment cannot silently harden an advisory rule");

    const located = parseDSL("room suite\ninside suite {\nroom bed\nroom\n}\nroom kitchen\nroom");
    assert(located.errors.some(error => error.includes("inside suite: Line 4:"))
        && located.errors.some(error => error.startsWith("Line 7:")),
        "scope scan: child and following-parent diagnostics retain physical source lines");
    const deepLocated = parseDSL("room suite\ninside suite {\nroom bath\ninside bath {\nroom\n}\n}\nroom");
    assert(deepLocated.errors.some(error => error.includes("inside suite: inside bath: Line 5:"))
        && deepLocated.errors.some(error => error.startsWith("Line 8:")),
        "scope scan: nested diagnostic prefixes preserve physical source positions");

    const duplicate = parseDSL("room suite\ninside suite { room bath }\ninside suite { room bed }");
    assert(duplicate.errors.some(error => error.includes("Line 3:") && error.includes("duplicate") && error.includes("line 2"))
        && duplicate.modules[0].inside.modules[0].id === "bath",
        "scope scan: a duplicate block is diagnosed and cannot silently replace the first subtree");
    const siblingNames = parseDSL("room A\nroom B\ninside A { room child }\ninside B { room child }");
    assert(siblingNames.errors.length === 0
        && siblingNames.modules.every(room => room.inside.modules[0].id === "child"),
        "scope scan: separate sibling scopes may reuse a child identifier");

    const empty = parseDSL("room suite\ninside suite {}\nroom kitchen");
    assert(empty.errors.length === 0 && empty.modules.length === 2
        && empty.modules[0].inside.modules.length === 0,
        "scope scan: an empty block closes without swallowing later declarations");
    const following = parseDSL("room suite\ninside suite { room bed } room kitchen");
    assert(following.errors.length === 0 && following.modules.some(room => room.id === "kitchen"),
        "scope scan: a valid statement after the closing brace is retained");
    const trailing = parseDSL("room suite\ninside suite { room bed } unexpected");
    assert(trailing.errors.some(error => error.startsWith("Line 2:") && error.includes("unexpected")),
        "scope scan: trailing unknown text is diagnosed instead of discarded");
    const extraClose = parseDSL("room suite\ninside suite { room bed }}");
    assert(extraClose.errors.some(error => error.includes("Line 2:") && error.includes("unexpected '}'")),
        "scope scan: an excess closing brace is distinguished from an unclosed block");
    const unclosed = parseDSL("room suite\ninside suite {\nroom bed");
    assert(unclosed.errors.some(error => error.includes("Line 2:") && error.includes("unclosed")),
        "scope scan: an unclosed block points to its original header");
    const missingOpen = parseDSL("room suite\ninside suite\nroom kitchen");
    assert(missingOpen.errors.some(error => error.includes("Line 2:") && error.includes("opening '{'"))
        && missingOpen.modules.some(room => room.id === "kitchen"),
        "scope scan: a missing brace reports its header and preserves the next declaration");
}

{
    const parsed = parseDSL("room A\ninside = [A]\ninside enclosed\nroom B");
    assert(parsed.errors.length === 0 && parsed.modules[0].rules[0]?.type === "enclosed",
        "scope scan: a group named inside can have a two-token rule");
    const compact = parseDSL("room A\ninside = [A]\ninside A { room child }\ninside enclosed");
    assert(compact.errors.length === 0 && compact.modules[0].inside?.modules[0]?.id === "child"
        && compact.modules[0].rules[0]?.type === "enclosed",
        "scope scan: a group named inside coexists with actual inside blocks");
    for (const ending of ["} A", "} A connect", "}\nA connect // target omitted"] ) {
        const malformed = parseDSL(`room A\ninside A { room child ${ending}`);
        assert(malformed.errors.some(error => error.includes("missing rule verb") || error.includes("expects a target")),
            "scope scan: malformed trailing/commented rules return diagnostics");
    }
}

{
    const protoVm = require("node:vm");
    const protoFs = require("node:fs");
    const context = protoVm.createContext({});
    protoVm.runInContext(protoFs.readFileSync(require.resolve("./parser.js"), "utf8"), context);
    context.dsl = "room __proto__\ninside __proto__ { room child }";
    const protoRoom = protoVm.runInContext("parseDSL(dsl)", context);
    assert(protoVm.runInContext("!Object.hasOwn(Object.prototype, 'inside')", context),
        "scope scan: inside attachment never writes through an inherited module entry");
    assert(protoRoom.errors.length === 0 && protoRoom.modules[0].id === "__proto__"
        && Object.getPrototypeOf(protoRoom.insideBlocks) === null
        && Object.getPrototypeOf(protoRoom.insideBlocks.__proto__.insideBlocks) === null
        && protoRoom.modules[0].inside === protoRoom.insideBlocks.__proto__,
        "scope: a prototype-spelling room owns its nested block and public insideBlocks alias");

    context.dsl = "room __proto__ area=4\nroom constructor\nroom toString\nhasOwnProperty = [__proto__,constructor]\n"
        + "hasOwnProperty connect toString required\ntoString close hasOwnProperty";
    const rooms = protoVm.runInContext("parseDSL(dsl)", context);
    assert(rooms.errors.length === 0 && rooms.modules.map(room => room.id).join(",") === "__proto__,constructor,toString"
        && rooms.modules[0].area === 4 && rooms.modules.slice(0, 2).every(room => room.rules[0].target === "toString")
        && rooms.modules[2].rules[0].target.join(",") === "__proto__,constructor",
        "scope: prototype-spelling rooms and groups can be declared and used in both rule positions");
    context.dsl = "room A\nroom B\n__proto__ = [A,B]\nconstructor = [B]\n__proto__ connect constructor";
    const groupNames = protoVm.runInContext("parseDSL(dsl)", context);
    assert(groupNames.errors.length === 0 && groupNames.modules.every(room => room.rules[0].target === "B"),
        "scope: __proto__ and constructor can also bind group arrays");
    context.dsl = "room A\nconstructor enclosed\nA close toString\nA enclosed __proto__=x";
    const unknown = protoVm.runInContext("parseDSL(dsl)", context);
    assert(unknown.errors.some(error => error.includes("unknown directive 'constructor'"))
        && unknown.errors.some(error => error.includes("target 'toString' is not a declared room"))
        && unknown.warnings.some(warning => warning.includes("unknown parameter '__proto__'"))
        && protoVm.runInContext("!Object.hasOwn(Object.prototype, 'area') && !Object.hasOwn(Object.prototype, 'rules')", context),
        "scope: undeclared built-in spellings and unknown rule parameters follow ordinary diagnostics");
}

{
    const missing = parseDSL("room P\ninside = []\ninside P\nroom child");
    assert(missing.errors.some(error => error.includes("Line 3:") && error.includes("opening '{'")),
        "scope scan: an empty group named inside does not conceal a missing block opener");
    for (const members of ["", "P,Q"]) {
        const parsed = parseDSL(`room P\nroom Q\nnone = [${members}]\ninside P { room C } none connect any`);
        assert(parsed.errors.filter(error => error.includes("expects a target")).length === 1,
            "scope scan: missing operands are diagnosed once before subject expansion");
    }
}

{
    const missing = parseDSL("room not\ninside = []\ninside not\nroom child");
    const valid = parseDSL("room not\ninside = []\ninside not { room child }");
    assert(missing.errors.some(error => error.includes("Line 3:") && error.includes("opening '{'"))
        && valid.errors.length === 0 && valid.modules[0].inside.modules[0].id === "child",
        "scope scan: a room named not remains a block target, even with an inside group");
}

{
    for (const exclusion of ["", ",", ",,", " , , "]) {
        for (const statement of [`[all but ${exclusion}] enclosed required`,
            `A connect [all but ${exclusion}] required`, `[] connect [all but ${exclusion}]`]) {
            const parsed = parseDSL(`room A\nroom B\n${statement}`);
            assert(parsed.errors.some(error => error.includes("'all but' expects an exclusion"))
                && parsed.modules.every(room => room.rules.length === 0),
                "complements: comma-only exclusions are rejected even with no emitted subjects");
        }
    }
    const emptyGroup = parseDSL("room A\nroom B\nnone = []\n[all but ,none,] enclosed");
    assert(emptyGroup.errors.length === 0 && emptyGroup.modules.every(room => room.rules.length === 1),
        "complements: a named empty exclusion is valid with optional surrounding commas");
}

// =============================================================================
// Summary
// =============================================================================
console.log(`\n${"=".repeat(60)}`);
console.log(`RESULTS: ${passed} passed, ${failed} failed out of ${passed + failed}`);
if (failures.length > 0) {
    console.log("\nFailed assertions:");
    for (const f of failures) {
        console.log(`  - ${f}`);
    }
}
console.log("=".repeat(60));

finishTest();
process.exit(failed > 0 ? 1 : 0);
