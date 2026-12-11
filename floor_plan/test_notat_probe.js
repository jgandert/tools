const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { runProbe } = require("./bench/notat_probe.js");
const { calculateRuleScores, checkRequiredSatisfied, wongLiuSimulatedAnnealing } = require("./sa_optimized.js");

const probePath = require.resolve("./bench/notat_probe.js");
const html = fs.readFileSync(require.resolve("./index.html"), "utf8");
const rooms = "side_min 80\nroom parents area=100\nroom peer area=600";
const west = "parents not at west required";
const south = "parents not at south weight=3 required";
const fixtureHtml = dsl => `<textarea id="rules-input">${dsl}</textarea>`;
const shortSchedule = { initial_t: 1, min_t: 1, disableWorkers: true };

function reportedJson(lines, prefix) {
    return lines.map(line => line.trim()).filter(line => line.startsWith(prefix))
        .map(line => JSON.parse(line.slice(prefix.length)));
}

async function realRuns() {
    const lines = [];
    const attempts = [];
    const solve = async (modules, config) => {
        const result = await wongLiuSimulatedAnnealing(modules, { ...config, ...shortSchedule });
        attempts.push({ modules, config, result });
        return result;
    };
    await runProbe([], {
        readHtml: () => '<textarea data-id="rules-input">Notes</textarea>' + html,
        solve,
        writeLine: line => lines.push(line),
    });
    assert.equal(attempts.length, 33);
    assert.equal(lines.filter(line => line.startsWith("  attempt")).length, 33);
    assert.ok(attempts.every(({ config }) => config.k === 20 && config.requiredMaxRetries === 0));
    const summaries = reportedJson(lines, "PROBE ");
    assert.deepEqual(summaries.map(summary => summary.seed), [42, 43, 44]);
    const originalLog = console.log;
    const originalWarn = console.warn;
    try {
        console.log = console.warn = () => {};
        for (const [index, summary] of summaries.entries()) {
            const first = index * 11;
            const { modules, config } = attempts[first];
            const fullConfig = { ...config, ...shortSchedule };
            delete fullConfig.requiredMaxRetries;
            const expected = await wongLiuSimulatedAnnealing(modules, fullConfig);
            assert.equal(summary.attempts, 11);
            assert.deepEqual(attempts[first + summary.keptAttempt].result, expected);
            assert.equal(summary.kept, Math.round(expected.cost));
            assert.deepEqual(summary.keptUnsat, expected.unsatisfied.map(rule => `${rule.roomId}.${rule.type}`));
            if (index === 0) {
                const changing = { ...fullConfig };
                const pending = wongLiuSimulatedAnnealing(modules, changing);
                changing.seed = 987;
                assert.deepEqual(await pending, expected, "the retry stream captures its base seed before the first await");
            }
        }
    } finally {
        console.log = originalLog;
        console.warn = originalWarn;
    }
    return attempts[0].result;
}

async function preciseDiagnostics(example) {
    const lines = [];
    const configs = [];
    const seedArgs = [(2n ** 90n).toString(), String(Number.MAX_SAFE_INTEGER), "-0"];
    let targetPenalty;
    const solve = async (modules, config) => {
        const attempt = configs.length % 11;
        const cost = [1.49, 1.49, 1.99][Math.floor(configs.length / 11)];
        configs.push(config);
        const x = attempt === 1 || attempt === 2 ? 10 : 0;
        const layout = [
            { id: "parents", x, y: 0, w: 10, h: 10, centerX: x + 5, centerY: 5 },
            { id: "peer", x: 0, y: 10, w: 10, h: 60, centerX: 5, centerY: 40 },
        ];
        const modulesMap = Object.fromEntries(modules.map(module => [module.id, module]));
        const unsatisfied = checkRequiredSatisfied(layout, modulesMap, [], config);
        const ruleScores = calculateRuleScores(layout, modulesMap, null, config, cost);
        if (attempt === 0) {
            const [westScore, southScore] = ruleScores.rules;
            assert.equal(westScore.satisfied, false);
            assert.equal(southScore.satisfied, true);
            assert.ok(southScore.penalty > 0 && westScore.penalty !== southScore.penalty);
            targetPenalty = Math.round(southScore.penalty).toLocaleString().padStart(11);
        }
        return { ...example, layout, ruleScores, unsatisfied, cost, geometryViolations: 0, repairAttempted: attempt === 1 };
    };
    await runProbe([".5", ...seedArgs], {
        readHtml: () => fixtureHtml([rooms, west, south].join("\n")), solve, writeLine: line => lines.push(line),
    });
    assert.equal(configs.length, 33);
    assert.ok(configs.every(config => config.k === 0.5));
    for (const [index, seed] of seedArgs.entries()) {
        const actual = configs.slice(index * 11, (index + 1) * 11).map(config => config.seed);
        const expected = actual.map((_, attempt) => attempt === 0 ? Number(seed)
            : Number((BigInt(seed) + BigInt(attempt) * 0x17A4B3C1n) & 0xffffffffn));
        assert.deepEqual(actual, expected);
        assert.equal(new Set(actual.map(seed => seed >>> 0)).size, 11);
    }
    const reports = reportedJson(lines, "PROBE ");
    assert.ok(reports.every(row => row.notAtUnsatAttempts === 0 && row.firstNotAtOkAttempt === 0));
    assert.ok(reports.every(row => row.anyUnsatAttempts === 9 && row.naturallySatisfied === 1));
    assert.ok(lines.find(line => line.startsWith("  attempt  0")).includes(`notAtPen=${targetPenalty}`));
    assert.ok(lines.find(line => line.startsWith("  attempt  1")).includes("unsat=0 (rep)"));
    assert.equal(reportedJson(lines, "AGGREGATE ")[0].avgKeptCost, 2);
}

async function failures() {
    let reads = 0;
    let solves = 0;
    const solve = async () => { solves++; throw new Error("failed attempt"); };
    const readHtml = () => { reads++; return fixtureHtml(`${rooms}\n${south}`); };
    for (const args of [["1", "42", "bad-seed"], ["1", "42", ""], ["1", "0.1"], ["1", "Infinity"], ["1suffix"], ["0x10"], ["0"], ["Infinity"],
        ["1", "42", "1e-400"], ["1", "42", "1.0000000000000001"], ["1", "42", "9007199254740993"]]) {
        await assert.rejects(runProbe(args, { readHtml, solve }), /Expected/);
    }
    assert.equal(reads, 0);
    assert.equal(solves, 0);
    for (const { source, error } of [
        { source: '<textarea id="notes">test</textarea>', error: /#rules-input/ },
        { source: fixtureHtml(`${rooms}\nparents not at souht required`), error: /unknown direction 'souht'/ },
        { source: fixtureHtml(`${rooms}\n${west}`), error: /found 0/ },
        { source: fixtureHtml(`${rooms}\n${south}\n${south}`), error: /found 2/ },
    ]) {
        await assert.rejects(runProbe([], { readHtml: () => source, solve }), error);
    }
    assert.equal(solves, 0);
    const originalLog = console.log;
    const originalWarn = console.warn;
    await assert.rejects(runProbe([], { readHtml, solve }), /failed attempt/);
    assert.equal(solves, 1);
    assert.equal(console.log, originalLog);
    assert.equal(console.warn, originalWarn);
    for (const bad of ["bad-seed", "1e-400", "1.0000000000000001", "9007199254740993"]) {
        const cli = spawnSync(process.execPath, [probePath, "1", "42", bad], { encoding: "utf8" });
        assert.ifError(cli.error);
        assert.equal(cli.status, 1);
        assert.equal(cli.stdout, "");
        assert.match(cli.stderr, /Expected each seed to be an exactly representable decimal integer/);
    }
}

async function ownedAttemptData() {
    const source = '<!-- <textarea id="rules-input">room decoy</textarea> -->'
        + '<TEXTAREA id=rules-input>room parent&#115; area=100\nroom peer area=100\nparents not at south required</TEXTAREA>';
    const lines = [], shared = [], failure = { roomId: "parents", type: "not_at" };
    const y = 9007199254740990;
    const layout = [{ id: "parents", x: 0, y, w: 1, h: 1.75 }, { id: "peer", x: 1, y, w: 1, h: 2.25 }];
    const bigSeed = (2n ** 90n).toString();
    let attempt = 0;
    await runProbe([".5", bigSeed], { readHtml: () => source, writeLine: line => lines.push(line),
        solve: async (modules, config) => {
            assert.equal(modules[0].area, 100, "a solver cannot alter a later retry's authored input");
            modules[0].area++;
            assert.equal(config.k, .5);
            const expectedSeed = attempt === 0 ? Number(bigSeed) : Number((BigInt(bigSeed) + BigInt(attempt) * 0x17A4B3C1n) & 0xffffffffn);
            assert.equal(config.seed, expectedSeed);
            config.k = 99;
            config.seed = -17;
            const ruleScores = calculateRuleScores(layout, Object.fromEntries(modules.map(room => [room.id, room])), null, config, 11);
            assert.equal(ruleScores.rules[0].satisfied, true, "native scoring sees the half-centimetre clearance");
            shared.length = 0;
            if (attempt < 10) {
                failure.roomId = `attempt-${attempt}`;
                shared.push(failure);
            }
            return { layout, ruleScores, cost: ++attempt, unsatisfied: shared, repairAttempted: false, geometryViolations: 0 };
        } });
    const details = lines.filter(line => line.startsWith("  attempt"));
    assert.equal(details.length, 11);
    assert.ok(details.every(line => /dS=\s*0\.5(?:\s|$)/.test(line)));
    for (let i = 0; i < 10; i++) assert.ok(details[i].endsWith(`attempt-${i}.not_at`));
    const [row] = reportedJson(lines, "PROBE ");
    assert.equal(row.keptAttempt, 10);
    assert.equal(row.anyUnsatAttempts, 10);
    assert.equal(row.naturallySatisfied, 1);
    assert.ok(lines.some(line => line.includes(`### seed ${bigSeed} `)));
    assert.equal(reportedJson(lines, "AGGREGATE ")[0].seeds, bigSeed);

    const frontageLines = [];
    let index = 0;
    await runProbe(["1", "3"], { readHtml: () => source, writeLine: line => frontageLines.push(line),
        solve: async () => ({ cost: index + 1, parentFrontageShortfall: index++ < 10, unsatisfied: [], layout,
            ruleScores: { rules: [{ id: "rule:0:0", satisfied: true, penalty: 0 }] } }) });
    const [frontage] = reportedJson(frontageLines, "PROBE ");
    assert.equal(frontage.keptAttempt, 10, "a lower-cost frontage shortfall cannot close the lookahead");
    assert.equal(frontage.naturallySatisfied, 1);

    // Every attempt fails one declaration. Earlier attempts also fail distinct
    // protected pairs whose nested IDs are then overwritten by the same solver.
    const pairLines = [], pair = [Symbol("same label"), "B"], second = [Symbol("same label"), "C"];
    let pairAttempt = 0;
    const pairs = [pair, second];
    await runProbe(["1", "3"], { readHtml: () => source, writeLine: line => pairLines.push(line),
        solve: async () => {
            if (pairAttempt === 10) { second[0] = pair[0]; second[1] = pair[1]; }
            return { cost: ++pairAttempt, layout, unsatisfied: [{ roomId: "parents", type: "connect", failedConnectFarPairs: pairs }],
                ruleScores: { rules: [{ id: "rule:0:0", satisfied: true, penalty: 0 }] } };
        } });
    assert.equal(reportedJson(pairLines, "PROBE ")[0].keptAttempt, 10, "selection owns each attempt's ordered protected-pair operands");
}

async function overlappingRuns() {
    const log = console.log, warn = console.warn, rejectors = [];
    const readHtml = () => fixtureHtml(`${rooms}\n${south}`);
    const solve = () => new Promise((resolve, reject) => rejectors.push(reject));
    const first = assert.rejects(runProbe([], { readHtml, solve }), /first failure/);
    const second = assert.rejects(runProbe([], { readHtml, solve }), /second failure/);
    assert.deepEqual([console.log, console.warn], [log, warn]);
    rejectors[0](new Error("first failure"));
    await first;
    assert.deepEqual([console.log, console.warn], [log, warn]);
    rejectors[1](new Error("second failure"));
    await second;
    assert.deepEqual([console.log, console.warn], [log, warn]);
}

async function largeFiniteMean() {
    const lines = [];
    await runProbe([], { readHtml: () => fixtureHtml("room parents area=100\nparents not at south weight=7e299 required"),
        writeLine: line => lines.push(line) });
    const summaries = reportedJson(lines, "PROBE ");
    assert.equal(summaries.length, 3);
    assert.ok(summaries.every(row => Number.isFinite(row.kept) && row.kept > 9e307));
    assert.equal(reportedJson(lines, "AGGREGATE ")[0].avgKeptCost, summaries[0].kept);
}

async function main() {
    await failures();
    await overlappingRuns();
    await ownedAttemptData();
    await preciseDiagnostics(await realRuns());
    await largeFiniteMean();
    console.log("Required-retry probe tests passed");
    finishTest();
}

main().catch(error => { console.error(error); process.exitCode = 1; });
