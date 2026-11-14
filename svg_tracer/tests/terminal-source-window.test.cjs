'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js'),'utf8');
const exposed=source.replace('return {trace};','return {prepareJunctionTerminal,fitJunctionTerminal,bidirectionalError,clearancePreserved,flatten,validateIntersections};');
assert.notEqual(exposed,source,'Expose existing local fitting stages');
const core=new Function(`${exposed}\nreturn createTracer();`)();
const p=(x,y)=>({x:x+15,y:y+15}),line=(a,b)=>({type:'L',a,b}),reverse=s=>({...s,a:s.b,b:s.a});
function sample(vertices) {
  return vertices.flatMap((b,i)=>{
    if(!i)return[b];const a=vertices[i-1],n=Math.ceil(Math.hypot(b.x-a.x,b.y-a.y));
    return Array.from({length:n},(_,j)=>({x:a.x+(b.x-a.x)*(j+1)/n,y:a.y+(b.y-a.y)*(j+1)/n}));
  });
}

// The original fit is within .2px of this independently sampled open contour.
// Its far return is .1px from the fitted eight-pixel anchor, closer than the
// actual local source at .2px. A global nearest-segment search accidentally
// selects the far return and feeds the rectangular detour into the local fit.
const vertices=[p(0,0),p(20,0),p(20,-10),p(8,-10),p(8,-.1)];
const sourceVertices=[p(0,0),p(1,.2),p(20,.2),p(20,-10),p(8,-10),p(8,-.1)];
const canonical=vertices.slice(1).map((b,i)=>line(vertices[i],b)),originalSamples=sample(sourceVertices);
for(const start of [true,false]) {
  const samples=start?originalSamples:originalSamples.slice().reverse();
  const segments=start?canonical:canonical.slice().reverse().map(reverse);
  const a={id:0,p:segments[0].a},b={id:1,p:segments.at(-1).b};
  const c={id:0,a,b,segments,samples,raw:samples,fitTolerance:.25,preserveStraight:true,
    flat:core.flatten(segments,.0125),flatTolerance:.0125};
  const before=JSON.stringify(c),context=start?'start':'end';
  assert(core.bidirectionalError(samples,c.flat,.25),`${context}: original source fidelity`);
  assert(core.clearancePreserved(samples,c.flat,.25),`${context}: original clearance`);
  assert.equal(core.validateIntersections({w:40,h:40,chains:[c]}).bad.size,0,`${context}: valid original geometry`);
  const node=start?a.p:b.p,prepared=core.prepareJunctionTerminal(c,start,node),sign=start?1:-1;
  assert(prepared,`${context}: prepare a local source prefix`);
  assert(prepared.points.every(q=>Math.hypot(q.x-node.x,q.y-node.y)<8.3),`${context}: local source window includes a remote detour`);
  const trial=core.fitJunctionTerminal(prepared,{x:sign*Math.cos(.025),y:sign*Math.sin(.025)},.25);
  assert(trial,`${context}: local source correspondence admits a valid tangent fit`);
  assert(core.bidirectionalError(samples,trial.flat,.25),`${context}: original source budget`);
  assert(core.clearancePreserved(samples,trial.flat,.25),`${context}: original clearance`);
  assert.equal(core.validateIntersections({w:40,h:40,chains:[trial]}).bad.size,0,`${context}: no new intersections`);
  assert.equal(JSON.stringify(c),before,`${context}: original geometry and source are immutable`);
}
console.log(JSON.stringify({test:'local terminal source correspondence',passed:true,cases:2}));
