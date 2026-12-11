import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'bun:test';

const source=fs.readFileSync(process.env.TRACER_CORE||path.join(import.meta.dirname,'..','tracer.js'),'utf8');
const names='fitChain,fitGraph,repairGraph,validate,clearancePreserved,bidirectionalError,nearestPolyline,installJunctionTangents,tangentAt,repairSpanCrossings,flatten,segmentConflict,segmentDistance,fitSharedStraightJunctions,trace';
function core(changes=[],observe={}) {
  let code=source;
  for(const [before,after] of [...changes,['return {trace};','return {'+names+'};']]) {
    const next=code.replace(before,after);assert.notEqual(next,code,'Observe '+before);code=next;
  }
  return new Function('observe',code+'\nreturn createTracer();')(observe);
}
const t=core(),pt=(x,y)=>({x,y}),distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
function walk(corners) {
  const points=[corners[0]];
  for(let i=1;i<corners.length;i++) {
    const a=corners[i-1],b=corners[i],n=Math.ceil(Math.max(Math.abs(b.x-a.x),Math.abs(b.y-a.y)));
    for(let k=1;k<=n;k++)points.push(pt(a.x+(b.x-a.x)*k/n,a.y+(b.y-a.y)*k/n));
  }
  return points;
}
function openChain(samples,guide,detailTolerance=1.5,id=0) {
  const node=(p,id)=>({id,original:p,p,x:p.x,y:p.y,out:[]});
  return {id,samples,raw:samples.map(q=>pt(q.x,Math.round(q.y))),guide,detailTolerance,retry:0,
    a:node(samples[0],2*id),b:node(samples.at(-1),2*id+1),left:-1,right:-1};
}

test('a closer third arm cannot mask a sampled opening, in either traversal direction',()=>{
  const points=walk([pt(0,5),pt(80,5),pt(80,0),pt(-8,0),pt(-8,2),pt(66,2)]);
  for(const reverse of [false,true])for(const drop of [0,.5,.75,1.25]) {
    const samples=reverse?points.slice().reverse():points;
    const fit=samples.map(p=>pt(p.x,p.y===5?5-drop*Math.max(0,Math.min(1,(p.x-8)/12,(64-p.x)/12)):p.y));
    const keep=drop<=.75;
    assert(t.bidirectionalError(samples,fit,1.5));
    assert.equal(t.clearancePreserved(samples,fit,1.5),keep);
    const c=openChain(samples,fit);t.fitChain(c,1.5);
    assert.equal(!!c.guide,keep);assert.equal(!!c.clearanceGuideDrops,!keep);
    assert(t.clearancePreserved(samples,c.flat,1.5));
  }
});

test('arclength controls short contours independently of source vertex count',()=>{
  const points=walk([pt(0,0),pt(8,0),pt(8,3),pt(0,3)]);
  for(const extra of [0,3,4])for(const amplitude of [0,.3,.55]) {
    const samples=points.flatMap((p,i)=>i>=7&&i<7+extra?[p,pt((p.x+points[i+1].x)/2,(p.y+points[i+1].y)/2)]:[p]);
    const fit=points.map(p=>pt(p.x,p.y+(p.y===0?1:-1)*amplitude*Math.max(0,Math.min(1,p.x,5-p.x))));
    const keep=amplitude<=.3,c=openChain(samples,fit);
    assert(t.bidirectionalError(samples,fit,1.5));assert.equal(t.clearancePreserved(samples,fit,1.5),keep);
    t.fitChain(c,1.5);assert.equal(!!c.guide,keep);
  }
  // Only the opposite endpoints of the open U (or opposite vertices of the
  // folded ring) reach the arclength threshold. At equality they are eligible.
  for(const width of [4.4,4.5]) {
    const half=[pt(0,0),pt(width,0),pt(width,3),pt(0,3)];
    const ring=half.concat([pt(-width,3),pt(-width,0),half[0]]);
    for(const samples of [half,ring]) {
      const fit=samples.map(p=>pt(p.x,p.y===0?.6:2.4));
      assert.equal(t.clearancePreserved(samples,fit,1.5),width<4.5);
    }
  }
});

test('a real graph repair keeps the original opening radius while tightening distance',()=>{
  const gap=3.05,samples=[],bump=x=>.475*Math.max(0,Math.cos(Math.PI*(Math.max(47,Math.min(x,53))-50)/6))**2;
  for(let x=0;x<=100;x++)samples.push(pt(x+5,10-bump(x)));
  for(let i=1;i<=4;i++)samples.push(pt(105,10+i*gap/4));
  for(let x=99;x>=0;x--)samples.push(pt(x+5,10+gap+bump(x)));
  const chain=openChain(samples,samples,2),probe=openChain([pt(53,9.6),pt(57,9.6)],null,2,1);
  const nodes=new Map([chain.a,chain.b,probe.a,probe.b].map(n=>[n.id,n]));
  const g={w:120,h:40,chains:[chain,probe],nodes,loops:[]};
  for(const c of g.chains)t.fitChain(c,2);
  assert.deepEqual(t.validate(g,[]).bad,new Set([0,1]));
  const repaired=t.repairGraph(g,[],2,()=>{});
  assert(repaired.validation.ok);assert.equal(repaired.repairPasses,1);
  assert.equal(chain.clearanceTolerance,2);assert(chain.fitTolerance<1);assert(chain.clearanceRetries>0);
  assert(t.clearancePreserved(samples,chain.flat,2));
  const hitA={},hitB={};t.nearestPolyline(samples[50],chain.flat,hitA);t.nearestPolyline(samples.at(-51),chain.flat,hitB);
  assert(distance(hitA,hitB)>=4-.75);
  // A detached trial inherits the accepted search budget. A fresh graph fit
  // starts a new one, including the thin-face cap selected before fitting.
  const trial={...chain};t.fitChain(trial,.25);assert.equal(trial.clearanceTolerance,2);assert.equal(trial.fitTolerance,.25);
  chain.left=0;g.preserveDetails=true;t.fitGraph(g,[{color:0,depth:1}],1.5,false);
  assert.equal(chain.clearanceTolerance,.25);assert.equal(probe.clearanceTolerance,1.5);
});

test('bounded junction tangents equal full oriented regression, including repeated samples and moved nodes',()=>{
  for(const n of [8,13,55])for(const reversed of [false,true])for(const duplicates of [false,true]) {
    const center={id:0,x:50,y:40,p:pt(50.04,40.05),original:pt(50,40),out:[0,1,2]};
    const graph={loops:[[],[],[]],chains:[Math.PI,0,Math.PI/2].map((angle,i)=>{
      const samples=Array.from({length:n},(_,k)=>{
        const d=duplicates ? .45*Math.floor(k/3) : .85*k,y=.04*Math.sin(d*.2);
        return pt(50+d*Math.cos(angle)-y*Math.sin(angle),40+d*Math.sin(angle)+y*Math.cos(angle));
      });
      const far={id:i+1,p:samples.at(-1),out:[]},rev=reversed===(i%2===0);if(rev)samples.reverse();
      return {id:i,samples,left:i===1?1:0,right:i===2?1:2,a:rev?far:center,b:rev?center:far};
    })};
    const expected=structuredClone(graph);
    for(const c of expected.chains) {
      const start=c.a.id===0,p=start?c.samples.slice():c.samples.slice().reverse();p[0]=center.p;
      const u=t.tangentAt(p,0,Math.min(9,Math.max(3,n/3)));
      c[start?'junctionTangentA':'junctionTangentB']=start?u:pt(-u.x,-u.y);
    }
    assert.equal(t.installJunctionTangents(graph),t.installJunctionTangents(expected));
    assert.deepEqual(graph.chains.map(c=>[c.tangentA,c.tangentB]),expected.chains.map(c=>[c.tangentA,c.tangentB]));
    for(const c of graph.chains)c.guide=[c.a.p,c.b.p];
    const fixed={chains:graph.chains};
    Object.defineProperty(fixed,'loops',{get(){return assert.fail('A fixed pair cannot change either tangent');}});
    assert.equal(t.installJunctionTangents(fixed),0);
  }
});

function allSpanConflicts(segments,closed) {
  const edges=[],bad=new Set();
  segments.forEach((s,index)=>{
    const flat=t.flatten([s],.001);
    for(let k=1;k<flat.length;k++)if(distance(flat[k-1],flat[k])>=1e-9)
      edges.push({a:flat[k-1],b:flat[k],index,curved:s.type!=='L'});
  });
  for(let i=0;i<edges.length;i++)for(let j=0;j<i;j++) {
    const a=edges[i],b=edges[j],adjacent=j===i-1||(closed&&i===edges.length-1&&j===0);
    if(t.segmentConflict(a.a,a.b,b.a,b.b,adjacent)||(!adjacent&&(a.curved||b.curved)&&
      Math.min(t.segmentDistance(a.a,b.a,b.b),t.segmentDistance(a.b,b.a,b.b),
        t.segmentDistance(b.a,a.a,a.b),t.segmentDistance(b.b,a.a,a.b))<.0001+.001*Number(a.curved)+.001*Number(b.curved))) {
      bad.add(a.index);bad.add(b.index);
    }
  }
  return [...bad].sort((a,b)=>a-b);
}
test('padded chord rows retain brute-force span conflicts, including cell edges and reverse traversal',()=>{
  const calls={cells:0,bad:null,record(bad){this.bad=[...bad].sort((a,b)=>a-b);}};
  const api=core([['const bad=crossings(records);','const bad=crossings(records);observe.record(bad);'],
    ["const key=x+','+y,bin=hash.get(key)||[];","observe.cells++;const key=x+','+y,bin=hash.get(key)||[];"]],calls);
  const chords=(points,curves=[])=>points.slice(1).map((b,i)=>{
    const a=points[i];if(!curves.includes(i))return {type:'L',a,b};
    return {type:'C',a,b,c1:pt(a.x+(b.x-a.x)/3,a.y+(b.y-a.y)/3),c2:pt(b.x+(a.x-b.x)/3,b.y+(a.y-b.y)/3)};
  });
  let seed=5481,random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
  for(let k=0;k<44;k++) {
    let points=k<2?[pt(-36,-36),pt(36,36),pt(48,0),pt(0,-.001),pt(-24,-24.001)]:
      Array.from({length:8},()=>pt(Math.round(random()*14-7)*12,Math.round(random()*14-7)*12));
    if(k%3===2)points[points.length-1]=points[0];
    if(k%5===4)points[2]=points[1];
    for(const reverse of [false,true]) {
      if(reverse)points=points.slice().reverse();
      const segments=chords(points,[reverse?points.length-2:0]),closed=distance(points[0],points.at(-1))===0;
      if(k%4===3)segments[reverse?points.length-2:0].c1.y+=.25;
      calls.bad=null;api.repairSpanCrossings(points,segments,.5);
      assert.deepEqual(calls.bad,allSpanConflicts(segments,closed));
      if(k<2)assert(calls.bad.includes(reverse?points.length-2:0),'The nearly parallel curved chord participates');
    }
  }
  const points=[pt(.25,.75),pt(1990.25,1990.75),pt(1990.45,1850.75)],segments=chords(points);
  calls.cells=0;assert.deepEqual(api.repairSpanCrossings(points,segments,.25),segments);
  assert(calls.cells>160&&calls.cells<500,'Long diagonals should visit cells along their length');
});

function straightJunction(api) {
  const nodes=new Map(),chains=[];
  const node=(x,y)=>{
    const p=pt(x,y),n={id:nodes.size,x,y,p,original:p,out:[]};nodes.set(n.id,n);return n;
  };
  const a=node(50,30.2),b=node(55,29.8);
  function arm(a,b,left,right) {
    const horizontal=a.x!==b.x,steps=Math.round(horizontal?Math.abs(a.x-b.x):Math.abs(a.y-b.y));
    const samples=Array.from({length:steps+1},(_,i)=>horizontal?pt(a.x+(b.x-a.x)*i/steps,30):pt(a.x,a.y+(b.y-a.y)*i/steps));
    const c={...openChain(samples,null,2,chains.length),a,b,left,right};
    a.out.push(c.id*2);b.out.push(c.id*2+1);chains.push(c);
    api.fitChain(c,2);api.fitChain(c,.5);
  }
  arm(a,b,0,1);arm(node(5,30),a,0,2);arm(b,node(105,30),0,3);
  arm(a,node(50,42),1,2);arm(b,node(55,42),1,3);
  return {nodes,chains,w:120,h:60,loops:[]};
}
// The narrow shade begins on a parabola and has three incident branches. Its
// supersampled paint junction also admits a smooth candidate with a moved node.
function curvedJunctionArtwork() {
  const width=96,height=96,grid=16,cosine=Math.cos(2.35),sine=Math.sin(2.35);
  const paints=[[255,255,255],[37,116,201],[74,145,218]],data=new Uint8ClampedArray(width*height*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++) {
    const masses=[0,0,0];
    for(let j=0;j<grid;j++)for(let i=0;i<grid;i++) {
      const dx=x+(i+.5)/grid-48.23,dy=y+(j+.5)/grid-40.17;
      const u=cosine*dx+sine*dy,v=-sine*dx+cosine*dy,depth=v-.001*u*u;
      const paint=(x>=2&&x<10&&y>=2&&y<10)?2:depth<0?0:(depth<3&&u>=depth*depth/4&&u<32)?2:1;
      masses[paint]++;
    }
    const at=4*(y*width+x);
    for(let k=0;k<3;k++)data[at+k]=Math.round(masses.reduce((s,m,i)=>s+m*paints[i][k],0)/(grid*grid));
    data[at+3]=255;
  }
  return {width,height,data};
}
test('straight, smooth and transported junction arms apply the original clearance and current distance budgets',()=>{
  const chains=new WeakMap(),distances=new WeakMap(),transported=new WeakSet(),seen=new Set();
  let stage='straight';
  const observe={
    startSmooth(g) {
      stage='smooth';
      // Give the two budgets distinct values at this stage, as after a retry.
      for(const c of g.chains)if(!c.exact){c.fitTolerance*=.99;chains.set(c.samples,c);}
    },
    distance(raw,flat,tol){if(chains.has(raw))distances.set(flat,{raw,tol});},
    clearance(raw,flat,tol) {
      const c=chains.get(raw);if(!c)return;
      assert(c.clearanceTolerance>c.fitTolerance);
      assert.equal(tol,c.clearanceTolerance);
      const check=distances.get(flat);assert(check);assert.equal(check.raw,raw);assert.equal(check.tol,c.fitTolerance);
      seen.add(transported.has(flat)?'transported':stage);
    },
    moved(trial){if(trial)transported.add(trial.flat);}
  };
  const api=core([
    ['function bidirectionalError(raw,poly,tol) {','function bidirectionalError(raw,poly,tol) {observe.distance(raw,poly,tol);'],
    ['function clearancePreserved(raw,flat,tol) {','function clearancePreserved(raw,flat,tol) {observe.clearance(raw,flat,tol);'],
    ['function fitSharedSmoothJunctions(g,faces,tol) {','function fitSharedSmoothJunctions(g,faces,tol) {observe.startSmooth(g);'],
    ['const branch=transportJunctionTerminal(third,trialNode),limit=','const branch=transportJunctionTerminal(third,trialNode);observe.moved(branch);const limit=']
  ],observe);
  const g=straightJunction(api);for(const c of g.chains)chains.set(c.samples,c);
  assert.equal(api.fitSharedStraightJunctions(g,[],.5),1);
  assert(g.chains.every(c=>c.clearanceTolerance===2&&c.fitTolerance===.5));
  const result=api.trace(curvedJunctionArtwork(),{colors:3,noise:0,minArea:0,tolerance:2});
  assert.match(result.stats.validation,/^passed/);
  assert.deepEqual(seen,new Set(['straight','smooth','transported']));
});
