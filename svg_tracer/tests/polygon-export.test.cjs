'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js'),'utf8');
const exposed=source.replace('return {trace};','return {polygonVertices};');
assert.notEqual(exposed,source);
const {polygonVertices}=new Function(exposed+'\nreturn createTracer();')();
const line=(a,b)=>({type:'L',a,b});
const edges=points=>points.map((p,i)=>line(p,points[(i+1)%points.length]));
function distance(p,a,b){const x=b.x-a.x,y=b.y-a.y,t=Math.max(0,Math.min(1,((p.x-a.x)*x+(p.y-a.y)*y)/(x*x+y*y||1)));return Math.hypot(p.x-a.x-t*x,p.y-a.y-t*y);}
// Independent specification: remove the first vertex within the collinearity
// allowance, then reconsider the ring from its beginning, stopping at three.
function reference(input){
  const points=input.slice();
  for(;;){
    if(points.length<=3)break;
    const i=points.findIndex((p,i)=>distance(p,points[(i+points.length-1)%points.length],points[(i+1)%points.length])<1e-9);
    if(i<0)break;points.splice(i,1);
  }
  return points.length<=128?points:null;
}
let cases=0;
function check(points){
  const segments=edges(points),before=segments.map(s=>[s.a,s.b]);
  const actual=polygonVertices(segments),expected=reference(points);
  assert.deepEqual(actual,expected);
  if(actual)actual.forEach((p,i)=>assert.strictEqual(p,expected[i],'Retain original points and cyclic starting order'));
  assert.deepEqual(segments.map(s=>[s.a,s.b]),before,'Do not mutate shared segment records');
  cases++;
}
assert.equal(polygonVertices([]),null);
assert.equal(polygonVertices([{type:'C',a:{x:0,y:0},b:{x:1,y:1}}]),null);
for(let size=1;size<=7;size++) {
  const count=3**size;
  for(let code=0;code<count;code++){
    let word=code;const p=[];
    for(let i=0;i<size;i++){const v=word%3;word=Math.floor(word/3);p.push({x:v,y:v===2?1:0});}
    check(p);
  }
}
let seed=938172;
const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2**32;};
for(let trial=0;trial<600;trial++) {
  const points=Array.from({length:4+Math.floor(random()*80)},()=>({x:Math.floor(random()*6),y:Math.floor(random()*6)}));
  if(trial%3===0)for(let i=0;i<points.length;i++)points[i].y=(i%4===0?1e-9:0)+(random()-.5)*1e-14;
  check(points);check(points.slice().reverse());
}
for(const size of [128,129,256]) {
  const points=Array.from({length:size},(_,i)=>({x:Math.cos(i*2*Math.PI/size)*100,y:Math.sin(i*2*Math.PI/size)*100}));
  check(points);
}
for(const delta of [0,1e-9-1e-15,1e-9,1e-9+1e-15]){
  const p=[{x:0,y:0},{x:1,y:delta},{x:2,y:0},{x:3,y:0},{x:3,y:3},{x:0,y:3}];
  for(let i=0;i<p.length;i++)check(p.slice(i).concat(p.slice(0,i)));
}
// A large ring still exceeds the polygon cap after its straight tail is compacted.
const prefix=Array.from({length:1600},(_,i)=>({x:i,y:i%2}));
const tail=Array.from({length:1600},(_,i)=>({x:1599-i,y:6}));
assert.equal(polygonVertices(edges(prefix.concat(tail))),null);
console.log(JSON.stringify({test:'ordered cyclic polygon compaction',cases,passed:true}));
