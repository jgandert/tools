const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseDSL } = require("./parser.js");
const { stripComments } = require("./orchestrator.js");

const temporary = path.join(__dirname, "temp");
fs.mkdirSync(temporary, { recursive: true });
const fixture = fs.mkdtempSync(path.join(temporary, "cli-"));
const caller = path.join(fixture, "caller");
const page = path.join(fixture, "index.html");
const filename = "Suite$$$2$&</ScRiPt>&©𐀀";
const encoded = "Suite$$$2$&amp;&lt;/ScRiPt&gt;&amp;&copy;𐀀";
const dsl = `seed 5\nroom ${filename} area=121\nroom B area=4\ninitial_t 2\nmin_t 1\ncooling_rate 0.5\nk 0.5\niter 3`;
const input = dsl.replace(filename, () => encoded).replaceAll("\n", "\r\n");
const prefix = "\ufeff<!doctype html>\r\n<!-- <script id=\"default-result-cache\">old</script> -->"
    + "<template><textarea id=rules-input>room template</textarea></template>"
    + "<script>const example = '<textarea id=\"rules-input\">';</script>"
    + "<textarea data-id=\"rules-input\">room notes</textarea>"
    + "<TEXTAREA title='a > b' Id = 'rules-input'>\r\n" + input + "\r\n</TEXTAREA>\r\n"
    + "<SCRIPT type='application/json' data-title='c > d' ID=default-result-cache>";
const suffix = "</SCRIPT>\r\n<!-- tail 🏠 -->\r\n";
const oldHtml = prefix + "{\"old\":true}" + suffix;

function run(script, args = [], env = {}) {
    const result = spawnSync(process.execPath, [path.join(fixture, script), ...args], {
        cwd: caller, env: { ...process.env, ...env }, encoding: "utf8", timeout: 20000,
        maxBuffer: 4 * 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
}

function success(result) {
    assert.equal(result.status, 0, result.stderr);
    return result;
}

function failure(result, expected) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.equal(result.stdout, "");
}

function writePage(html) { fs.writeFileSync(page, html); }
function editor(text) { return '<textarea id="rules-input">' + text + '</textarea>'; }

try {
    fs.mkdirSync(caller);
    fs.mkdirSync(path.join(fixture, "bench"));
    fs.writeFileSync(path.join(caller, "index.html"), editor("room wrong-cwd"));
    for (const file of ["default_example_cli.js", "run_default_dsl.js", "dump_layout_json.js", "run_grid.js",
        "update_cache.js", "parser.js", "sa_optimized.js", "grid_optimizer.js", "orchestrator.js", "bench/seed_args.js"]) {
        fs.copyFileSync(path.join(__dirname, file), path.join(fixture, file));
    }

    writePage(oldHtml);
    const dump = success(run("dump_layout_json.js"));
    const rooms = JSON.parse(dump.stdout);
    assert.ok(dump.stdout.endsWith("\n"));
    assert.deepEqual(rooms.map(room => room.name).sort(), [filename, "B"].sort());
    assert.match(dump.stderr, /Total Iterations: 3\b/);
    const smoke = success(run("run_default_dsl.js"));
    assert.match(smoke.stdout, /Total Iterations: 4\b/);
    assert.ok(Number.isFinite(Number(smoke.stdout.trim().split("\n").at(-1))));

    fs.chmodSync(page, 0o640);
    success(run("update_cache.js"));
    const refreshed = fs.readFileSync(page, "utf8");
    assert.ok(refreshed.startsWith(prefix) && refreshed.endsWith(suffix), "surrounding bytes and BOM survive");
    const body = refreshed.slice(prefix.length, -suffix.length);
    assert.ok(!body.includes("<"));
    const cache = JSON.parse(body);
    assert.equal(cache.dsl, stripComments(dsl));
    assert.deepEqual(cache.result.rooms, rooms);
    assert.deepEqual([cache.result.algo, cache.result.schemaVersion, cache.config.k, cache.config.iter], ["sa", 1, 0.5, 3]);
    assert.equal(fs.statSync(page).mode & 0o777, 0o640);
    success(run("update_cache.js"));
    assert.equal(fs.readFileSync(page, "utf8"), refreshed);

    for (const badPage of ["<!-- <textarea id=rules-input>room X</textarea> -->",
        "<textarea data-id=rules-input>room X</textarea>",
        "\uFEFF<!doctype html><html><head></head><frameset><textarea id=rules-input>room X</textarea></frameset></html>"]) {
        writePage(badPage);
        failure(run("run_default_dsl.js"), /#rules-input/);
        failure(run("dump_layout_json.js"), /#rules-input/);
    }
    writePage(editor("\r\nroom A\r\ncanvas &#48; 2\r\n"));
    failure(run("dump_layout_json.js"), /Line 2/);
    writePage(editor("room A&#13;room B&#13;&#10;initial_t 1\nmin_t 1\n"));
    assert.equal(JSON.parse(success(run("dump_layout_json.js")).stdout).length, 2);
    const mimePrefix = editor("room A") + "<script id=default-result-cache type='Application/JSON; charset=utf-8'>";
    writePage(mimePrefix + "{}" + suffix);
    success(run("update_cache.js"));
    const mimePage = fs.readFileSync(page, "utf8");
    assert.ok(mimePage.startsWith(mimePrefix) && mimePage.endsWith(suffix));
    assert.equal(JSON.parse(mimePage.slice(mimePrefix.length, -suffix.length)).result.rooms[0].name, "A");
    for (const slot of ["", "<script data-id=default-result-cache type=application/json>{}</script>",
        "<script id=default-result-cache type='\u00a0application/json\u00a0'>{}</script>",
        "<script id=default-result-cache>{}</script>", "<script id=default-result-cache type=application/json>{}"]) {
        const html = editor("room A") + slot;
        writePage(html);
        failure(run("update_cache.js"), /#default-result-cache/);
        assert.equal(fs.readFileSync(page, "utf8"), html);
    }
    const invalidExamples = [
        Buffer.from(editor("room A\ncanvas 0 2") + "<script id=default-result-cache type=application/json>{}</script>"),
        Buffer.concat([Buffer.from(oldHtml), Buffer.from([0xff])]),
    ];
    for (const bytes of invalidExamples) {
        fs.writeFileSync(page, bytes);
        failure(run("update_cache.js"), /DSL errors|UTF-8|utf-8/i);
        assert.deepEqual(fs.readFileSync(page), bytes);
    }
    const gridDsl = "algo grid\nroom A area=56\nroom B area=18";
    writePage(editor(gridDsl) + "<script id=default-result-cache type=application/json>{}</script>");
    const gridRooms = JSON.parse(success(run("dump_layout_json.js")).stdout);
    assert.ok(gridRooms.every(room => room.parts.length));
    success(run("update_cache.js"));
    const gridResult = JSON.parse(fs.readFileSync(page, "utf8").split("application/json>")[1].split("</script>")[0]).result;
    assert.deepEqual([gridResult.algo, gridResult.rooms], ["grid", gridRooms]);

    const relative = "-floor.dsl";
    const target = path.join(caller, relative);
    const gridWithWarnings = "algo sa\ncanvas 1x1\nroom P area=12\nroom B area=17\n"
        + "inside P {\nroom C\nC at north required\n}\nP far B weight=5";
    fs.writeFileSync(target, gridWithWarnings);
    const grid = success(run("run_grid.js", ["--seed", "1e2", "--", relative]));
    assert.match(grid.stdout, /Coarse attempt used: \d+, seed 100/);
    assert.match(grid.stderr, /canvas is ignored/);
    assert.match(grid.stderr, /inside.*ignored/);
    assert.doesNotMatch(grid.stderr, /SA advisory|FEASIBILITY_AREA_OVERFLOW/);
    for (const invalid of ["room P\ninside P {\nroom C\n", "room P\ninside P {\nalgo grid\nroom C\n}",
        "room P\nalgo invalid", Array(1800).fill("canvas 0 1").join("\n")]) {
        fs.writeFileSync(target, invalid);
        const result = run("run_grid.js", ["./" + relative]);
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr, "DSL errors:\n" + parseDSL(invalid).errors.join("\n") + "\n");
    }

    for (const [args, pattern] of [
        [["absent.dsl", "--seed"], /--seed/],
        [["absent.dsl", "--seed", "--thorough"], /integer/],
        [["absent.dsl", "--unknown"], /Unknown option/],
        [["absent.dsl", "--", "second.dsl"], /one DSL file/],
        ...["bad", "1.5", "4x", "0x10", "9007199254740993", "1e-400"].map(token =>
            [["absent.dsl", "--seed", token, "--seed", "2"], /integer/]),
    ]) failure(run("run_grid.js", /** @type {string[]} */ (args)), /** @type {RegExp} */ (pattern));

    fs.writeFileSync(path.join(fixture, "bench", "user.dsl"), "room default_file\nseed 7");
    fs.writeFileSync(path.join(fixture, "grid_optimizer.js"), `
        exports.optimizeGrid = (parsed, opts) => {
            const seed = opts.seed ?? parsed.config.seed;
            const ascii = JSON.stringify([parsed.modules[0].id, String(BigInt(seed)), Object.is(seed, -0), opts.lookahead ?? null]);
            if (process.env.CLI_GRID_ERROR) return { error: "grid failed", warnings: ["grid detail"] };
            return { ascii, seed, attempt: 0, warnings: [], unsatisfied: [] };
        };`);
    for (const [args, expected] of [
        [[], ["default_file", "7", false, null]],
        [["--seed", "3", "--seed", "-0"], ["default_file", "0", true, null]],
        [["--seed", "-2e1", "--thorough", "--thorough"], ["default_file", "-20", false, 999]],
        [["--seed", "1267650600228229401496703205376"], ["default_file", "1267650600228229401496703205376", false, null]],
    ]) {
        const result = success(run("run_grid.js", /** @type {string[]} */ (args)));
        assert.deepEqual(JSON.parse(result.stdout.split("\n")[0]), expected);
    }
    // Bun consumes an immediately leading launcher separator before constructing process.argv.
    fs.writeFileSync(target, "room option_filename\nseed 3");
    const leadingSeparator = process.versions.bun ? ["--", "--"] : ["--"];
    const escapedPath = success(run("run_grid.js", [...leadingSeparator, relative]));
    assert.equal(JSON.parse(escapedPath.stdout.split("\n")[0])[0], "option_filename");
    failure(run("run_grid.js", [], { CLI_GRID_ERROR: "1" }), /grid detail\ngrid failed/);

    // Faults affect only this copied entry point and its private input file.
    fs.appendFileSync(path.join(fixture, "orchestrator.js"), `
        const fs = require("node:fs");
        const originalOptimize = module.exports.optimizeParsed;
        const originalLog = console.log;
        module.exports.optimizeParsed = async (...args) => {
            const fault = process.env.CLI_FAULT;
            if (fault === "solve") {
                process.on("beforeExit", () => { if (console.log !== originalLog) console.error("logger leaked"); });
                console.log("solver progress");
                throw new Error("solver failed");
            }
            const result = await originalOptimize(...args);
            if (fault === "conflict") fs.appendFileSync(require("node:path").join(__dirname, "index.html"), "<!-- edit -->");
            if (fault === "rename") fs.renameSync = () => { throw new Error("rename failed"); };
            if (fault === "partial") {
                const write = fs.writeFileSync;
                fs.writeFileSync = (file, data) => { write(file, data.slice(0, 12)); throw new Error("partial write"); };
            }
            return result;
        };`);
    for (const [fault, message] of [["conflict", "changed during optimization"], ["rename", "rename failed"], ["partial", "partial write"]]) {
        writePage(oldHtml);
        const result = run("update_cache.js", [], { CLI_FAULT: fault });
        assert.equal(result.status, 1);
        assert.ok(result.stderr.includes(message));
        assert.equal(fs.readFileSync(page, "utf8"), oldHtml + (fault === "conflict" ? "<!-- edit -->" : ""));
        assert.deepEqual(fs.readdirSync(fixture).filter(name => name.endsWith(".tmp")), []);
    }
    const failedDump = run("dump_layout_json.js", [], { CLI_FAULT: "solve" });
    failure(failedDump, /solver progress\nsolver failed/);
    assert.doesNotMatch(failedDump.stderr, /logger leaked/);
    console.log("CLI argument, stream, HTML and cache publication checks passed.");
} finally {
    fs.rmSync(fixture, { recursive: true, force: true });
}
finishTest();
