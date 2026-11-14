'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const corePath=process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js');
const source=fs.readFileSync(corePath,'utf8');
const exposed=source.replace('return {trace};','return {trace,prepareJunctionTerminal,fitJunctionTerminal};');
assert.notEqual(exposed,source,'Expose the existing terminal fitter without changing its implementation');
const {prepareJunctionTerminal,fitJunctionTerminal}=new Function(`${exposed}\nreturn createTracer();`)();

// Independent analytic lines, cubics, and circular arcs. The first segment
// places the eight-pixel terminal boundary at, before, or after a real join.
// In particular, a cut exactly at a segment endpoint must not consume another
// eight pixels of the next segment.
const point=(x,y)=>({x,y});
const line=(a,b)=>({type:'L',a,b});
const unit=(x,y)=>{const d=Math.hypot(x,y);return point(x/d,y/d);};
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
function at(s,t) {
  if(s.type==='L')return point(s.a.x+(s.b.x-s.a.x)*t,s.a.y+(s.b.y-s.a.y)*t);
  if(s.type==='C') {
    const u=1-t;
    return point(u*u*u*s.a.x+3*u*u*t*s.c1.x+3*u*t*t*s.c2.x+t*t*t*s.b.x,
      u*u*u*s.a.y+3*u*u*t*s.c1.y+3*u*t*t*s.c2.y+t*t*t*s.b.y);
  }
  const angle=s.start+s.delta*t,c=Math.cos(s.angle),v=Math.sin(s.angle);
  return point(s.cx+s.rx*Math.cos(angle)*c-s.ry*Math.sin(angle)*v,
    s.cy+s.rx*Math.cos(angle)*v+s.ry*Math.sin(angle)*c);
}
function tangent(s,start) {
  if(s.type==='L')return unit(s.b.x-s.a.x,s.b.y-s.a.y);
  if(s.type==='C')return start?unit(s.c1.x-s.a.x,s.c1.y-s.a.y):unit(s.b.x-s.c2.x,s.b.y-s.c2.y);
  const t=s.start+(start?0:s.delta),c=Math.cos(s.angle),v=Math.sin(s.angle),sign=Math.sign(s.delta);
  return unit(sign*(-s.rx*Math.sin(t)*c-s.ry*Math.cos(t)*v),
    sign*(-s.rx*Math.sin(t)*v+s.ry*Math.cos(t)*c));
}
function reverse(s) {
  if(s.type==='C')return {...s,a:s.b,b:s.a,c1:s.c2,c2:s.c1};
  if(s.type==='A')return {...s,a:s.b,b:s.a,start:s.start+s.delta,delta:-s.delta,sweep:1-s.sweep};
  return {...s,a:s.b,b:s.a};
}
const fixtures=[7.75,8,8.25].map(split=>({name:`line join at ${split}`,segments:[line(point(0,0),point(split,0)),line(point(split,0),point(40,0))]}));
for(const firstLength of [4,8]) {
  const a=point(firstLength,0),b=point(firstLength+32,2);
  fixtures.push({name:`cubic after ${firstLength}`,segments:[line(point(0,0),a),
    {type:'C',a,b,c1:point(firstLength+10,0),c2:point(firstLength+20,2)}]});
  fixtures.push({name:`arc after ${firstLength}`,segments:[line(point(0,0),a),
    {type:'A',a,b:point(firstLength+20,20),cx:firstLength,cy:20,rx:20,ry:20,angle:0,start:-Math.PI/2,delta:Math.PI/2,sweep:1,large:0}]});
}
const records=[];
for(const fixture of fixtures)for(const start of [true,false]) {
  const canonical=fixture.segments;
  const samples=canonical.every(s=>s.type==='L')?Array.from({length:41},(_,x)=>point(x,0)):
    canonical.flatMap((s,i)=>Array.from({length:65},(_,j)=>at(s,j/64)).slice(i?1:0));
  const c={segments:start?canonical:canonical.slice().reverse().map(reverse),samples:start?samples:samples.slice().reverse(),preserveStraight:true,fitTolerance:.25};
  const before=JSON.stringify(c),angle=.05,outward=point(Math.cos(angle),Math.sin(angle));
  const constraint=start?outward:point(-outward.x,-outward.y);
  const prepared=prepareJunctionTerminal(c,start,c.segments[start?0:c.segments.length-1][start?'a':'b']);
  assert(prepared,`${fixture.name}: prepare a local source window`);
  const trial=fitJunctionTerminal(prepared,constraint,.25),context=`${fixture.name}, ${start?'start':'end'}`;
  assert(trial,`${context}: the bounded terminal has a valid fit`);
  assert.equal(JSON.stringify(c),before,`${context}: original geometry and source samples are immutable`);
  assert.deepEqual(trial.segments[0].a,c.segments[0].a,`${context}: first shared endpoint`);
  assert.deepEqual(trial.segments.at(-1).b,c.segments.at(-1).b,`${context}: last shared endpoint`);
  for(let i=1;i<trial.segments.length;i++)assert.deepEqual(trial.segments[i-1].b,trial.segments[i].a,`${context}: exact splice continuity`);
  const ends=tangent(trial.segments[start?0:trial.segments.length-1],start);
  assert(ends.x*constraint.x+ends.y*constraint.y>.99999,`${context}: requested terminal direction`);
  const other=tangent(trial.segments[start?trial.segments.length-1:0],!start),oldOther=tangent(c.segments[start?c.segments.length-1:0],!start);
  assert(other.x*oldOther.x+other.y*oldOther.y>1-1e-10,`${context}: remote endpoint tangent is unchanged`);

  const oriented=start?trial.segments:trial.segments.slice().reverse().map(reverse),original=canonical.at(-1),suffix=oriented.at(-1);
  assert.equal(suffix.type,original.type,`${context}: retain the remote primitive`);
  assert.deepEqual(suffix.b,original.b,`${context}: remote endpoint stays exact`);
  let maximumDeviation=0;
  if(original.type==='L') {
    const retained=oriented.filter(s=>s.type==='L');
    assert(retained.some(s=>Math.abs(s.a.x-8)<2e-5),`${context}: untouched line begins at eight pixels`);
    for(const s of retained)for(const p of[s.a,s.b])assert(Math.abs(p.y)<1e-12,context);
  } else {
    // x is strictly increasing on these authored primitives, so recover the
    // retained parameter independently from the splice's x coordinate.
    let low=0,high=1;
    for(let i=0;i<60;i++){const middle=(low+high)/2;if(at(original,middle).x<suffix.a.x)low=middle;else high=middle;}
    const from=(low+high)/2;
    for(let i=0;i<=32;i++)maximumDeviation=Math.max(maximumDeviation,distance(at(suffix,i/32),at(original,from+(1-from)*i/32)));
    assert(maximumDeviation<5e-5,`${context}: remote suffix deviates ${maximumDeviation} pixels`);
    if(canonical[0].b.x===8)assert(distance(suffix.a,canonical[0].b)<1e-12,`${context}: exact boundary preserves the complete remote primitive`);
  }
  records.push({name:fixture.name,start,maximumDeviation});
}
console.log(JSON.stringify({test:'local terminal radius and retained suffix',passed:true,cases:records.length,records}));
