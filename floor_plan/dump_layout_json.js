const { readDefaultExample } = require("./default_example_cli.js");
const { optimizeParsed } = require("./orchestrator.js");

async function main() {
    const { parsed } = readDefaultExample();
    const log = console.log;
    let result;
    try {
        console.log = console.error;
        result = await optimizeParsed(parsed);
    } finally {
        console.log = log;
    }
    for (const warning of result.warnings) console.warn(warning);
    console.log(JSON.stringify(result.rooms, null, 4));
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
