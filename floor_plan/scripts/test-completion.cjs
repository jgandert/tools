const { isMainThread } = require("node:worker_threads");

let finished = false;
if (isMainThread) {
    process.once("exit", status => {
        if (status === 0 && !finished) {
            process.stderr.write("Test exited before reaching its completion point.\n");
            process.exitCode = 1;
        }
    });
}

module.exports = function finishTest() {
    finished = true;
};
