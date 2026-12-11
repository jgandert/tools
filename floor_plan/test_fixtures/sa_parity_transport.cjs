// LO_PATH fixture. Both arms execute the native optimizer. The forced arm can
// present live fields to the real worker or exchange unrelated transferable data.
const assert = require("node:assert/strict");
const { wongLiuSimulatedAnnealing: optimize } = require("../sa_optimized.js");

async function checkTransferredPayload(taskFields, dictionary) {
    const url = URL.createObjectURL(new Blob([
        "self.onmessage = ({data}) => { data.port.postMessage(data.view.buffer === data.bytes);"
        + " self.postMessage([data.scriptUrl, ...data.view]); }",
    ], { type: "application/javascript" }));
    const worker = new Worker(url);
    const channel = new MessageChannel();
    try {
        const reply = new Promise((resolve, reject) => {
            worker.onmessage = ({ data }) => resolve(data);
            worker.onerror = reject;
        });
        const portReply = new Promise(resolve => { channel.port1.onmessage = ({ data }) => resolve(data); });
        const bytes = Uint8Array.of(3, 7).buffer;
        let reads = 0;
        const packet = { get scriptUrl() { assert.equal(++reads, 1); return "probe"; },
            bytes, view: new Uint8Array(bytes), port: channel.port2 };
        if (taskFields) Object.assign(packet, { modules: [], config: { disableWorkers: true, forceWorkers: false }, phantoms: [] });
        const handles = [bytes, channel.port2];
        if (dictionary) worker.postMessage(packet, { transfer: handles });
        else worker.postMessage(packet, handles);
        assert.equal(bytes.byteLength, 0);
        assert.deepEqual(await Promise.all([reply, portReply]), [["probe", 3, 7], true]);
    } finally {
        channel.port1.close();
        worker.terminate();
        URL.revokeObjectURL(url);
    }
}

function checkTransferErrors(post, worker, packet) {
    const original = new ArrayBuffer(8);
    let reads = 0, resumed = false;
    const live = { ...packet, get modules() { reads++; return packet.modules; } };
    assert.throws(() => post.call(Object.create(Worker.prototype), live, [original]), TypeError);
    const invalidSequence = { *[Symbol.iterator]() { yield 7; resumed = true; yield original; } };
    assert.throws(() => post.call(worker, live, invalidSequence), TypeError);
    assert.deepEqual([reads, resumed, original.byteLength], [0, false, 8]);
    for (const duplicate of [true, false]) {
        const bytes = new ArrayBuffer(8);
        let reads = 0;
        const invalid = { ...packet, bytes, get modules() { reads++; return packet.modules; } };
        if (!duplicate) invalid.uncloneable = () => {};
        assert.throws(() => post.call(worker, invalid, duplicate ? [bytes, bytes] : [bytes]), { name: "DataCloneError" });
        assert.equal(bytes.byteLength, 8);
        assert.equal(reads, duplicate ? 0 : 1);
    }
}

exports.wongLiuSimulatedAnnealing = async function (modules, config) {
    if (!config.forceWorkers) return optimize(modules, config);
    const mode = process.env.PARITY_TEST_TRANSPORT;
    if (mode === "unrelated-transfer") {
        await checkTransferredPayload(false, false);
        return optimize(modules, config);
    }
    if (mode === "transfer-list" || mode === "transfer-options") await checkTransferredPayload(true, mode === "transfer-options");
    const stale = mode === "stale" || mode === "stale-transfer";
    const post = Worker.prototype.postMessage;
    let checkedErrors = false;
    Worker.prototype.postMessage = function (packet) {
        let moduleReads = 0;
        const liveRooms = packet.modules.map(room => {
            let areaReads = 0;
            return { ...room, get area() {
                areaReads++;
                if (stale) return areaReads === 1 ? room.area * 17 : room.area;
                assert.equal(areaReads, 1, "A room's area was read twice");
                return room.area;
            } };
        });
        const live = { ...packet, get modules() {
            if (!stale) assert.equal(++moduleReads, 1, "The task's room list was read twice");
            return liveRooms;
        } };
        if (mode === "empty-list") return post.call(this, live, []);
        if (mode === "empty-options") return post.call(this, live, { transfer: [] });
        if (mode.startsWith("transfer-") || mode === "stale-transfer") {
            if (mode === "transfer-errors" && !checkedErrors) {
                checkTransferErrors(post, this, packet);
                checkedErrors = true;
            }
            const buffer = new ArrayBuffer(8);
            live.annotation = new Uint8Array(buffer);
            let reads = 0;
            /** @type {Iterable<ArrayBuffer> | { transfer: Iterable<ArrayBuffer> }} */
            let transfer = [buffer];
            if (mode === "transfer-options") transfer = Object.create({
                get transfer() { assert.equal(++reads, 1); return new Set([buffer]); },
            });
            if (mode === "transfer-iterator") transfer = {
                get [Symbol.iterator]() {
                    assert.equal(++reads, 1);
                    return function* () { assert.equal(this, transfer); yield buffer; };
                },
            };
            const result = post.call(this, live, transfer);
            assert.equal(buffer.byteLength, 0, "Native submission must transfer ownership");
            return result;
        }
        return post.call(this, live);
    };
    let workerResult;
    try {
        workerResult = await optimize(modules, config);
    } finally { Worker.prototype.postMessage = post; }
    if (!stale) return workerResult;
    const serial = await optimize(modules, { ...config, forceWorkers: false, disableWorkers: true });
    assert.notEqual(workerResult.cost, serial.cost, "The actual worker must have optimized the altered areas");
    return serial;
};
