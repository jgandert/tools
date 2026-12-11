'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const corePath=process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js');
const source=fs.readFileSync(corePath,'utf8');
const call='fitSharedSmoothJunctions(g,faces,tolerance);';
const observed=source.replace(call,'observe(g,faces,tolerance,fitSharedSmoothJunctions);');
assert.notEqual(observed,source,'Observe the existing stage without changing its implementation');

// Original analytic artwork: a three-pixel shade between y=.001*x² and
// y=.001*x²+3 starts at x=depth²/4 and ends at x=32. Pixel colors average
// a fixed 16-by-16 grid. This phase places the lattice junction off the curve
// enough to exercise the bounded, source-supported movement proposal.
function artwork() {
  const width=96,height=96,grid=16,rotation=2.35;
  const cosine=Math.cos(rotation),sine=Math.sin(rotation),data=new Uint8ClampedArray(width*height*4);
  const paints=[[255,255,255],[37,116,201],[74,145,218]];
  for(let y=0;y<height;y++)for(let x=0;x<width;x++) {
    const masses=[0,0,0];
    for(let sy=0;sy<grid;sy++)for(let sx=0;sx<grid;sx++) {
      const dx=x+(sx+.5)/grid-48.23,dy=y+(sy+.5)/grid-40.17;
      const u=cosine*dx+sine*dy,v=-sine*dx+cosine*dy,depth=v-.001*u*u;
      const paint=x>=2&&x<10&&y>=2&&y<10?2:depth<0?0:
        depth<3&&u>=depth*depth/4&&u<32?2:1;
      masses[paint]++;
    }
    const offset=4*(y*width+x);
    for(let k=0;k<3;k++)data[offset+k]=Math.round(masses.reduce((sum,mass,i)=>sum+mass*paints[i][k],0)/(grid*grid));
    data[offset+3]=255;
  }
  return {width,height,data};
}
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
const clone=value=>structuredClone(value);
function tangent(s,start) {
  const a=s.type==='C'?(start?s.a:s.c2):s.a,b=s.type==='C'?(start?s.c1:s.b):s.b;
  const length=distance(a,b);return {x:(b.x-a.x)/length,y:(b.y-a.y)/length};
}
function sameDirection(a,b,message) {
  assert(a.x*b.x+a.y*b.y>1-1e-9,message);
}
function segmentDistance(p,a,b) {
  const dx=b.x-a.x,dy=b.y-a.y,t=Math.max(0,Math.min(1,((p.x-a.x)*dx+(p.y-a.y)*dy)/(dx*dx+dy*dy||1)));
  return Math.hypot(p.x-a.x-t*dx,p.y-a.y-t*dy);
}

let stage,targetPoint;
const observe=(g,faces,tolerance,fit)=>{
  const chains=g.chains.map(c=>({chain:c,a:c.a,b:c.b,samples:c.samples,raw:c.raw,
    sampleValues:clone(c.samples),rawValues:clone(c.raw),segments:clone(c.segments),fitTolerance:c.fitTolerance}));
  const nodes=new Map([...g.nodes].map(([id,node])=>[id,{node,p:clone(node.p)}]));
  // Freezing originals makes accidental in-place sample/geometry edits fail
  // at the exact write, while identity assertions below cover replacements.
  for(const c of g.chains) {
    for(const list of [c.raw,c.samples]){for(const p of list)Object.freeze(p);Object.freeze(list);}
    for(const s of c.segments){for(const key of ['a','b','c1','c2'])if(s[key])Object.freeze(s[key]);Object.freeze(s);}
    Object.freeze(c.segments);
  }
  // Isolate the authored shade-start junction. Improvements to ordinary
  // fitting can make other nodes eligible too; those independent proposals
  // must not turn this single-operation immutability test into a batch test.
  const target=[...g.nodes.values()].reduce((a,b)=>distance(a.original,targetPoint)<distance(b.original,targetPoint)?a:b);
  assert.equal(target.out.length,3,'The authored shade start is a three-branch junction');
  const locks=new Map([...g.nodes.values()].map(node=>[node,node.locked]));
  let accepted;
  try {
    for(const node of g.nodes.values())if(node!==target)node.locked=true;
    accepted=fit(g,faces,tolerance);
  } finally {
    for(const [node,locked] of locks)node.locked=locked;
  }
  stage={g,faces,tolerance,chains,nodes,accepted};return accepted;
};
const createTracer=new Function('observe',`${observed}\nreturn createTracer;`)(observe);
const input=artwork(),records=[];
const transforms=[
  {name:'original',map:p=>p},
  {name:'horizontal reflection',map:p=>({x:96-p.x,y:p.y})},
  {name:'vertical reflection',map:p=>({x:p.x,y:96-p.y})},
  {name:'transpose',map:p=>({x:p.y,y:p.x})},
];
for(const transform of transforms)for(const colors of [0,3]) {
  const data=new Uint8ClampedArray(input.data.length);
  for(let y=0;y<96;y++)for(let x=0;x<96;x++) {
    const p=transform.map({x:x+.5,y:y+.5});
    data.set(input.data.subarray(4*(y*96+x),4*(y*96+x)+4),4*(Math.floor(p.y)*96+Math.floor(p.x)));
  }
  targetPoint=transform.map({x:48.23,y:40.17});
  const result=createTracer().trace({width:96,height:96,data},{colors,noise:0,minArea:0,debug:true});
  const context=`${transform.name}, ${colors||'Auto'} paints`,{g,faces,tolerance,chains,nodes,accepted}=stage;
  assert.equal(accepted,1,`${context}: exercise one accepted local repair`);
  assert.equal(result.stats.fallbackChains,0,context);
  assert.equal(result.stats.sampleFallbackChains,0,context);
  assert.equal(result.stats.regions,4,context);
  assert.deepEqual(result.stats.palette.slice().sort(),['#2574c9','#4a91da','#ffffff'],context);
  const moved=[...g.nodes].filter(([id,n])=>distance(n.p,nodes.get(id).p)>1e-10);
  assert.equal(moved.length,1,`${context}: exercise an accepted node movement`);
  const [nodeId,node]=moved[0],oldNode=nodes.get(nodeId),incident=chains.filter(c=>c.a.id===nodeId||c.b.id===nodeId);
  assert.equal(incident.length,3,`${context}: one common three-branch node`);
  const movement=distance(node.p,oldNode.p),budget=Math.min(tolerance,...incident.map(c=>c.fitTolerance));
  assert(movement>.1&&movement<=budget+1e-9,`${context}: movement ${movement} stays inside ${budget}`);
  assert.equal(node,oldNode.node,`${context}: commit into the original graph node`);
  for(const [id,old] of nodes) {
    assert.equal(g.nodes.get(id),old.node,`${context}: node ${id} retains identity`);
    if(id!==nodeId)assert.deepEqual(g.nodes.get(id).p,old.p,`${context}: unrelated node ${id} is unchanged`);
  }
  for(const old of chains) {
    const c=g.chains[old.chain.id],related=c.a.id===nodeId||c.b.id===nodeId;
    assert.equal(c.samples,old.samples,`${context}: chain ${c.id} retains source storage`);
    assert.equal(c.raw,old.raw,`${context}: chain ${c.id} retains raw storage`);
    assert.deepEqual(c.samples,old.sampleValues,context);assert.deepEqual(c.raw,old.rawValues,context);
    assert.equal(c.fitTolerance,old.fitTolerance,`${context}: chain ${c.id} keeps its original budget`);
    assert.equal(c.a,g.nodes.get(c.a.id),context);assert.equal(c.b,g.nodes.get(c.b.id),context);
    assert.deepEqual(c.segments[0].a,c.a.p,`${context}: first segment meets its node`);
    assert.deepEqual(c.segments.at(-1).b,c.b.p,`${context}: last segment meets its node`);
    for(let i=1;i<c.segments.length;i++)assert.deepEqual(c.segments[i-1].b,c.segments[i].a,`${context}: exact internal splice`);
    if(!related)assert.deepEqual(c.segments,old.segments,`${context}: unrelated chain geometry is unchanged`);
  }
  const background=result.stats.palette.indexOf('#ffffff');
  for(const old of incident) {
    const c=g.chains[old.chain.id],start=c.a.id===nodeId,isOuter=[c.left,c.right].some(id=>faces[id]?.color===background);
    assert.equal(start?c.a:c.b,node,`${context}: every incident branch uses the same node`);
    const remote=start?c.segments.at(-1):c.segments[0],oldRemote=start?old.segments.at(-1):old.segments[0];
    sameDirection(tangent(remote,!start),tangent(oldRemote,!start),`${context}: preserve remote terminal tangent`);
    if(isOuter) {
      // Both authored outer arms had line primitives before this operation.
      // Independently locate source geometry beyond the eight-pixel prefix;
      // the retained suffix must agree to the core's coordinate rounding.
      const original=start?old.segments:old.segments.slice().reverse().map(s=>({...s,a:s.b,b:s.a}));
      let length=0,checked=0;
      for(const s of original) {
        assert.equal(s.type,'L',context);const size=distance(s.a,s.b);
        for(let j=0;j<=32;j++)if(length+size*j/32>8.1) {
          const p={x:s.a.x+(s.b.x-s.a.x)*j/32,y:s.a.y+(s.b.y-s.a.y)*j/32};
          const error=Math.min(...c.segments.filter(t=>t.type==='L').map(t=>segmentDistance(p,t.a,t.b)));
          assert(error<5e-5,`${context}: remote source geometry changed by ${error}`);checked++;
        }
        length+=size;
      }
      assert(checked>0,`${context}: remote suffix was actually measured`);
    } else {
      const index=start?0:c.segments.length-1,previous=old.segments[index],terminal=c.segments[index];
      assert.equal(terminal.type,'C',`${context}: exercise curved third-branch transport`);
      assert.equal(c.segments.length,old.segments.length,`${context}: preserve the third branch segmentation`);
      for(let i=0;i<c.segments.length;i++)if(i!==index)assert.deepEqual(c.segments[i],old.segments[i],`${context}: third branch remote segment is exact`);
      const near=start?'c1':'c2',far=start?'c2':'c1';
      assert.deepEqual(terminal[far],previous[far],`${context}: retain third branch remote control`);
      assert(Math.abs(terminal[near].x-previous[near].x-(node.p.x-oldNode.p.x))<2e-5,context);
      assert(Math.abs(terminal[near].y-previous[near].y-(node.p.y-oldNode.p.y))<2e-5,context);
    }
  }
  records.push({transform:transform.name,colors,movement,budget});
}
console.log(JSON.stringify({test:'bounded shared junction node movement',passed:true,cases:records.length,records}));
