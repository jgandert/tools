'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
let source = fs.readFileSync(process.env.TRACER_CORE || path.join(root, 'tracer.js'), 'utf8');
source = source.replace('return {trace};', 'return {trace,createJointFitBatch,validate};')
    .replace('return output;', 'output.graph = g; output.faces = faces; return output;');
const api = new Function(`${source}\nreturn createTracer();`)();

// Independent square cells supply exact, separated junctions. Move one slightly
// and move another across an entire cell: the latter crosses real boundaries
// and changes ownership, so the production graph validator must reject it.
const width = 40, height = 40, paints = [[255,255,255], [37,116,201], [203,67,51], [60,195,89]];
const data = new Uint8ClampedArray(width * height * 4);
for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const paint = (Math.floor(x / 8) % 2) + 2 * (Math.floor(y / 8) % 2);
    data.set([...paints[paint], 255], 4 * (y * width + x));
}
const result = api.trace({width,height,data}, {colors:4,noise:0,minArea:0,tolerance:.25,smoothJunctions:false});
const {graph,faces} = result;
assert(api.validate(graph,faces).ok);
const nodeAt = (x,y) => [...graph.nodes.values()].find(n => n.x === x && n.y === y);
function proposal(node,dx) {
    const point = {x:node.p.x+dx,y:node.p.y};
    const trialNode = {...node,p:point}, replacements = new Map();
    for (const chain of graph.chains) {
        if (chain.a !== node && chain.b !== node) continue;
        assert(!chain.closed && !chain.freeLoop);
        const a = chain.a === node ? trialNode : chain.a, b = chain.b === node ? trialNode : chain.b;
        replacements.set(chain.id, {...chain,a,b,segments:[{type:'L',a:a.p,b:b.p}],flat:[a.p,b.p]});
    }
    assert.equal(replacements.size,4);
    return {replacements,positions:new Map([[node.id,point]])};
}
const goodNode = nodeAt(8,8), badNode = nodeAt(32,32);
const good = proposal(goodNode,.1), bad = proposal(badNode,-20);
const before = graph.chains.slice(), originalGood = {...goodNode.p}, originalBad = {...badNode.p};
const batch = api.createJointFitBatch(graph,faces);
for (const candidate of [good,bad]) {
    batch.prepare(candidate.replacements.keys());
    batch.submit(candidate.replacements,candidate.positions);
}
assert.equal(batch.accepted,0);
assert.deepEqual(goodNode.p,originalGood);
assert.deepEqual(badNode.p,originalBad);
for (let i = 0; i < before.length; i++) assert.equal(graph.chains[i],before[i]);
batch.flush();
assert.equal(batch.accepted,1);
assert.equal(goodNode.p.x,originalGood.x+.1);
assert.deepEqual(badNode.p,originalBad);
for (const id of bad.replacements.keys()) assert.equal(graph.chains[id],before[id]);
for (const chain of graph.chains) if (!chain.freeLoop) {
    assert.equal(chain.a,graph.nodes.get(chain.a.id));
    assert.equal(chain.b,graph.nodes.get(chain.b.id));
    assert.deepEqual(chain.segments[0].a,chain.a.p);
    assert.deepEqual(chain.segments.at(-1).b,chain.b.p);
}
assert(api.validate(graph,faces).ok);
batch.flush();
assert.equal(batch.accepted,1);
// A ranked choice can cross real cell boundaries while its next recipe is
// valid. Retry lazily against the unchanged graph, then commit only that fit.
const retryNode = nodeAt(24,24), retryBefore = {...retryNode.p};
const crossing = proposal(retryNode,-20), alternative = proposal(retryNode,.1);
const retryChains = graph.chains.slice();
let alternativesRequested = 0;
const ranked = api.createJointFitBatch(graph,faces);
ranked.prepare(crossing.replacements.keys());
ranked.submit(crossing.replacements,crossing.positions,() => {
    alternativesRequested++;
    assert.equal(alternativesRequested,1,'the first alternative passes the real topology gate');
    assert.deepEqual(retryNode.p,retryBefore,'rejected recipes cannot move their shared node');
    for (let i = 0; i < retryChains.length; i++) assert.equal(graph.chains[i],retryChains[i]);
    return alternative;
});
assert.equal(alternativesRequested,0,'preparing a batch does not materialize alternatives');
ranked.flush();
assert.equal(ranked.accepted,1,'count the surviving recipe once');
assert.equal(alternativesRequested,1);
assert.equal(retryNode.p.x,retryBefore.x+.1);
assert(api.validate(graph,faces).ok);
for (const id of alternative.replacements.keys()) {
    const chain = graph.chains[id];
    assert.equal(chain.a,graph.nodes.get(chain.a.id));
    assert.equal(chain.b,graph.nodes.get(chain.b.id));
    assert.deepEqual(chain.segments[0].a,chain.a.p);
    assert.deepEqual(chain.segments.at(-1).b,chain.b.p);
}
ranked.flush();
assert.equal(ranked.accepted,1);
assert.equal(alternativesRequested,1);

// A fixed-node recipe may replace fewer chains than a moved-node alternative.
// Reserve the complete union now so a neighboring prepare flushes the batch
// before reading a chain that only the later alternative would replace.
const union = proposal(nodeAt(16,32),.1), reserved = [...union.replacements.keys()];
const fixed = new Map(reserved.slice(0,2).map(id => [id,graph.chains[id]]));
const reservation = api.createJointFitBatch(graph,faces);
let reservedAlternativeRequested = false;
reservation.submit(fixed,new Map(),() => { reservedAlternativeRequested = true; return union; },reserved);
assert.equal(reservation.accepted,0);
reservation.prepare([reserved[2]]);
assert.equal(reservation.accepted,1,'an inactive reserved chain still forces a flush');
assert.equal(reservedAlternativeRequested,false,'the valid first recipe needs no alternative');
assert(api.validate(graph,faces).ok);
console.log(JSON.stringify({test:'joint fitting batches reject crossings and retry ranked alternatives atomically',passed:true}));
