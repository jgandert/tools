'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js'),'utf8');
const exposed=source.replace('return {trace};','return {transportJunctionTerminal};');
assert.notEqual(source,exposed,'Expose the existing third-branch transport');
const {transportJunctionTerminal}=new Function(`${exposed}\nreturn createTracer();`)();
const p=(x,y)=>({x,y});
const reverse=s=>s.type==='C'?{...s,a:s.b,b:s.a,c1:s.c2,c2:s.c1}:{...s,a:s.b,b:s.a};
function tangent(s,start) {
  const a=s.type==='C'?(start?s.a:s.c2):s.a,b=s.type==='C'?(start?s.c1:s.b):s.b;
  const size=Math.hypot(b.x-a.x,b.y-a.y);return {x:(b.x-a.x)/size,y:(b.y-a.y)/size};
}
function turn(a,b) {
  const u=tangent(a,false),v=tangent(b,true);
  return Math.acos(Math.max(-1,Math.min(1,u.x*v.x+u.y*v.y)));
}

// A perfectly straight authored branch has two joined primitives. Moving its
// first node by .2 pixels remains inside its .25-pixel source and clearance
// budgets. A translated terminal line nevertheless introduces a .110657-rad
// kink at the untouched neighboring cubic. A valid transport must preserve
// that initially smooth splice or decline this node-movement proposal.
let checked=0;
for(const start of [true,false])for(const type of ['L','C']) {
  const a={id:0,p:p(5,5)},b={id:1,p:p(9,9)},middle=p(6,6);
  const first=type==='L'?{type,a:a.p,b:middle}:{type,a:a.p,b:middle,c1:p(5.25,5.25),c2:p(5.75,5.75)};
  const canonical=[first,{type:'C',a:middle,c1:p(7,7),c2:p(8,8),b:b.p}];
  const segments=start?canonical:canonical.slice().reverse().map(reverse);
  const samples=Array.from({length:65},(_,i)=>p(5+i/16,5+i/16));
  const c={id:0,a:start?a:b,b:start?b:a,segments,samples:start?samples:samples.slice().reverse(),fitTolerance:.25};
  const before=JSON.stringify(c),moved={...a,p:p(5,5.2)},trial=transportJunctionTerminal({c,start},moved);
  const context=`${type} terminal at ${start?'start':'end'}`;
  assert.equal(JSON.stringify(c),before,`${context}: original geometry and samples are immutable`);
  if(type==='C')assert(trial,`${context}: control transport preserves a valid smooth splice`);
  if(trial) {
    assert(turn(trial.segments[0],trial.segments[1])<.08,`${context}: transport introduced a new internal kink`);
    assert.equal(start?trial.a:trial.b,moved,`${context}: moved node is shared`);
    assert.deepEqual(trial.segments[0].b,trial.segments[1].a,`${context}: exact splice endpoint`);
    const oldRemote=tangent(c.segments[start?1:0],!start),remote=tangent(trial.segments[start?1:0],!start);
    assert(oldRemote.x*remote.x+oldRemote.y*remote.y>1-1e-10,`${context}: remote tangent is unchanged`);
  }
  checked++;
}
console.log(JSON.stringify({test:'transported third-branch splice',passed:true,cases:checked}));
