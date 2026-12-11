const globals = require("globals");

// Correctness checks cover production, tests and diagnostics. Formatting is
// intentionally left to the surrounding code's style.
const ruleNames = [
    "constructor-super", "for-direction", "getter-return", "no-async-promise-executor",
    "no-class-assign", "no-compare-neg-zero", "no-cond-assign", "no-const-assign",
    "no-constant-binary-expression", "no-control-regex", "no-debugger", "no-dupe-args",
    "no-dupe-class-members", "no-dupe-else-if", "no-dupe-keys", "no-duplicate-case",
    "no-empty-character-class", "no-empty-pattern", "no-ex-assign", "no-fallthrough",
    "no-func-assign", "no-import-assign", "no-invalid-regexp", "no-irregular-whitespace",
    "no-loss-of-precision", "no-misleading-character-class", "no-new-native-nonconstructor",
    "no-obj-calls", "no-self-assign", "no-self-compare", "no-setter-return",
    "no-shadow-restricted-names", "no-sparse-arrays", "no-this-before-super",
    "no-undef", "no-unexpected-multiline", "no-unreachable", "no-unreachable-loop",
    "no-unsafe-finally", "no-unsafe-negation", "no-unsafe-optional-chaining",
    "no-useless-backreference", "require-yield", "use-isnan", "valid-typeof",
];

module.exports = [
    { ignores: ["node_modules/**", "temp/**"] },
    {
        files: ["**/*.js", "**/*.cjs"],
        languageOptions: {
            ecmaVersion: "latest",
            sourceType: "commonjs",
            globals: {
                ...globals.node, ...globals.browser, ...globals.worker,
                Bun: "readonly", parseDSL: "readonly", wongLiuSimulatedAnnealing: "readonly",
                optimizeGrid: "readonly", gridResultToLayout: "readonly",
            },
        },
        rules: Object.fromEntries(ruleNames.map(name => [name, "error"])),
    },
    {
        files: [
            "test_grid_optimizer.js", "test_browser_loading.js",
            "bench/grid_seeds.js", "bench/interest_report.js", "bench/shared_frontage_probe.js",
            "bench/stage_quality.js", "bench/stage_quality_both.js", "bench/tail_audit.js",
            "bench/test_advisory_geometry.js",
        ],
        languageOptions: { sourceType: "module" },
    },
];
