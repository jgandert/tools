const { readDefaultExample } = require("./default_example_cli.js");
const { optimizeParsed } = require("./orchestrator.js");

async function main() {
    const { parsed } = readDefaultExample();
    const result = await optimizeParsed({ ...parsed, config: { ...parsed.config, k: 2, iter: 1 } });
    for (const warning of result.warnings) console.warn(warning);
    console.log(result.cost);
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
