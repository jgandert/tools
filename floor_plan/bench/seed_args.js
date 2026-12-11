// Keep diagnostic seeds on the same numeric contract as the DSL. In particular,
// Number.isInteger alone accepts decimal literals rounded to a different integer.
const { parseDSL } = require("../parser.js");

function parseSeedArgs(args, defaults = []) {
    if (!args.length) return defaults.slice();
    return args.map(arg => {
        const seed = Number(arg);
        if (typeof arg !== "string" || !arg.trim() || !Number.isInteger(seed)
            || parseDSL(`seed ${arg}`).errors.length) {
            throw new Error(`Expected each seed to be an exactly representable decimal integer, got ${JSON.stringify(arg)}`);
        }
        return seed;
    });
}

module.exports = { parseSeedArgs };
