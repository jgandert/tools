'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const path=require('node:path');
function load(file,extra) {
  let source=fs.readFileSync(file,'utf8');
  source=source.replace('return {trace};',`return {trace,${extra}};`)
    .replace('return output;','output.graph=g;output.faces=faces;return output;');
  return new Function(source+'\nreturn createTracer();')();
}
// The maintained full validator is the oracle. It rebuilds its complete index
// for each candidate, independently of the persistent index state under test.
// Existing validation-search controls separately check the shared pair rules.
const corePath=process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js');
const oracle=load(corePath,'validateIntersections,createIntersectionValidator'),candidate=oracle;
const normalize=result=>({bad:[...result.bad].sort((a,b)=>a-b),uncertain:[...result.uncertain].sort((a,b)=>a-b)});
const point=(x,y)=>({x,y});
const line=(a,b)=>({type:'L',a,b});
function chords(flat,curved) {
  return flat.slice(1).map((b,i)=>curved?{type:'C',a:flat[i],c1:flat[i],c2:b,b}:line(flat[i],b));
}
function edited(c,flat,curved=c.segments[0].type==='C') {
  return {...c,flat,segments:chords(flat,curved)};
}
function proceduralGrid(api) {
  const width=40,height=40,paints=[[255,255,255],[37,116,201],[203,67,51],[60,195,89]],data=new Uint8ClampedArray(width*height*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++)data.set([...paints[(Math.floor(x/8)%2)+2*(Math.floor(y/8)%2)],255],4*(y*width+x));
  const {graph,faces}=api.trace({width,height,data},{colors:4,noise:0,minArea:0,tolerance:.25,smoothJunctions:false});
  const nodeAt=(x,y)=>[...graph.nodes.values()].find(n=>n.x===x&&n.y===y);
  function move(changes) {
    const moved=new Map(changes.map(([node,dx,dy])=>[node.id,{...node,p:point(node.p.x+dx,node.p.y+dy)}])),replacements=new Map();
    for(const c of graph.chains) {
      if(!moved.has(c.a.id)&&!moved.has(c.b.id))continue;
      const a=moved.get(c.a.id)||c.a,b=moved.get(c.b.id)||c.b;
      const flat=c.flat.map((q,i)=>i===0?a.p:i===c.flat.length-1?b.p:q);
      replacements.set(c.id,{...c,a,b,flat,segments:flat.slice(1).map((q,i)=>line(flat[i],q))});
    }
    return replacements;
  }
  const cases=[];
  for(const [x,y] of [[0,8],[8,8],[16,16],[32,32]])for(const amount of [0,.1,.5,1,4,9,-.5,-4,-9])for(const direction of [[1,0],[0,1],[1,1],[1,-1]]) {
    const node=nodeAt(x,y);cases.push({name:`node(${x},${y}) move ${amount} along ${direction}`,replacements:move([[node,amount*direction[0],amount*direction[1]]])});
  }
  for(const amount of [.1,1,4,9])cases.push({name:`two disjoint junctions move ${amount}`,replacements:move([[nodeAt(8,8),amount,-amount],[nodeAt(32,32),-amount,amount]])});
  return {graph,faces,cases};
}
function graph(paths,options={}) {
  const nodes=new Map(),byPoint=new Map();let next=0;
  const node=p=>{const key=`${p.x},${p.y}`;if(!byPoint.has(key)){const n={id:next++,p};nodes.set(n.id,n);byPoint.set(key,n);}return byPoint.get(key);};
  const chains=paths.map((flat,id)=>({id,flat,raw:flat,samples:flat,a:node(flat[0]),b:node(flat.at(-1)),
    closed:flat.length>2&&flat[0].x===flat.at(-1).x&&flat[0].y===flat.at(-1).y,
    segments:chords(flat,options.curved?.includes(id)),flatTolerance:options.tolerances?.[id]??.0125}));
  return {w:128,h:128,chains,nodes};
}
const fixtures=[
  {name:'shared three-arm junction',g:graph([
    [point(24,24),point(35,24)],[point(24,24),point(24,35)],[point(24,24),point(16,16)],
    [point(55,55),point(65,55),point(65,65),point(55,65),point(55,55)]],{curved:[0,3]})},
  {name:'long diagonal cell coverage',g:graph([
    [point(0,95),point(95,0)],[point(0,98),point(98,0)],
    [point(100,100),point(120,100),point(120,120)]],{curved:[0,1]})},
  {name:'proximity on cell boundary',g:graph([
    [point(6,11.99),point(48,11.99)],[point(6,12.01),point(48,12.01)],
    [point(55,5),point(55,35)]],{curved:[0,1],tolerances:[.001,.0125,.0125]})},
  {name:'same-chain adjacency and closed seam',g:graph([
    [point(8,8),point(20,8),point(20,20),point(8,20)],
    [point(48,48),point(60,48),point(60,60),point(48,60),point(48,48)]],{curved:[0,1]})},
  {name:'separated straight and curved paths',g:graph(Array.from({length:12},(_,i)=>{
    const x=8+(i%4)*28,y=8+Math.floor(i/4)*28;return[point(x,y),point(x+5,y+2),point(x+10,y)];
  }),{curved:[0,2,4,6,8,10]})},
];
let seed=0x8af036d1;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return(seed>>>0)/4294967296;};
let cases=0,rejections=0,commits=0;
function compare(g,index,replacements,label) {
  const current=g.chains.slice(),candidateGraph={...g,chains:g.chains.map(c=>replacements.get(c.id)||c)};
  const expected=oracle.validateIntersections(candidateGraph),actual=index.validate(replacements);
  assert.deepEqual(normalize(actual),normalize(expected),`${label}: incremental versus complete rebuild`);
  assert.equal(actual.checkedSegments,expected.checkedSegments,`${label}: total candidate nonzero chord count`);
  for(let i=0;i<current.length;i++)assert.equal(g.chains[i],current[i],`${label}: checking cannot mutate accepted chains`);
  if(expected.bad.size)rejections++;cases++;return expected;
}
for(const {name,g} of fixtures) {
  assert.equal(oracle.validateIntersections(g).bad.size,0,`${name}: validated baseline`);
  const index=candidate.createIntersectionValidator(g);
  compare(g,index,new Map(),`${name}: empty update`);
  for(let id=0;id<g.chains.length;id++) {
    const old=g.chains[id];
    const edits=[
      old.flat.map(p=>point(p.x+.1,p.y-.1)),
      old.flat.slice().reverse(),
      [old.flat[0],old.flat[0],...old.flat.slice(1)],
      [...old.flat,old.flat.at(-1)],
      old.flat.map((p,i)=>i?point(p.x+30,p.y-30):p),
      old.flat.map((p,i)=>i?point(p.x-30,p.y+30):p),
      old.flat.map((p,i)=>i?point(p.x,p.y):point(-.01,p.y)),
    ];
    for(let edit=0;edit<edits.length;edit++)compare(g,index,new Map([[id,edited(old,edits[edit])]]),`${name}: chain ${id} edit ${edit}`);
    for(const flatTolerance of [.001,.0125])compare(g,index,new Map([[id,{...old,flatTolerance}]]),`${name}: chain ${id} tolerance ${flatTolerance}`);
    compare(g,index,new Map([[id,edited(old,old.flat,old.segments[0].type!=='C')]]),`${name}: chain ${id} curve classification`);
  }
  for(let trial=0;trial<24;trial++) {
    const ids=[trial%g.chains.length,(trial+1)%g.chains.length],replacements=new Map();
    for(const id of ids){const c=g.chains[id];const flat=c.flat.map(p=>point(p.x+(random()-.5)*20,p.y+(random()-.5)*20));
      replacements.set(id,{...edited(c,flat),flatTolerance:trial%2?.001:.0125});}
    compare(g,index,replacements,`${name}: two changed chains ${trial}`);
  }
  if(name==='proximity on cell boundary')for(const gap of [0,5e-9,1e-8,1.01e-8,.0021-1e-9,.0021,.0021+1e-9,.0136-1e-9,.0136,.0136+1e-9,.0251-1e-9,.0251,.0251+1e-9]) {
    const old=g.chains[1],flat=old.flat.map(p=>point(p.x,g.chains[0].flat[0].y+gap));
    for(const flatTolerance of [.001,.0125])compare(g,index,new Map([[1,{...edited(old,flat),flatTolerance}]]),`${name}: gap ${gap}, tolerance ${flatTolerance}`);
  }
}

// Procedural raster graph: use genuine graph nodes and one shared clone per
// moved node. This includes borders, four-way junctions, and disjoint updates.
const procedural=proceduralGrid(oracle);
assert.equal(oracle.validateIntersections(procedural.graph).bad.size,0);
const proceduralIndex=candidate.createIntersectionValidator(procedural.graph);
for(const test of procedural.cases)compare(procedural.graph,proceduralIndex,test.replacements,`procedural ${test.name}`);

// Index commits must remove old bins and add the newly accepted geometry.
// Crossing the old location must remain legal; crossing the new one must fail.
const committed=graph([[point(4,20),point(12,20)],[point(80,20),point(88,20)]],{curved:[0,1]});
const persistent=candidate.createIntersectionValidator(committed);
function moved(id,x,y) {
  const old=committed.chains[id],flat=[point(x,y),point(x+8,y)];
  const a={...old.a,p:flat[0]},b={...old.b,p:flat[1]};return {...edited(old,flat),a,b};
}
for(let step=0;step<48;step++) {
  const x=4+(step%6)*12,y=20+(Math.floor(step/6)%4)*12;
  const replacement=moved(0,x,y),map=new Map([[0,replacement]]);
  const expected=compare(committed,persistent,map,`commit ${step}`);
  assert.equal(expected.bad.size,0,'the independently checked move is admissible');
  for(const key of ['a','b']) {
    const node=committed.nodes.get(replacement[key].id);node.p=replacement[key].p;replacement[key]=node;
  }
  committed.chains[0]=replacement;persistent.commit(map);commits++;
  compare(committed,persistent,new Map(),`after commit ${step}`);
  compare(committed,persistent,new Map([[1,moved(1,x+2,y)]]),`new-bin collision ${step}`);
  compare(committed,persistent,new Map([[1,moved(1,x+2,y+.03)]]),`new-bin clear proximity ${step}`);
}
console.log(JSON.stringify({test:'incremental intersections match full rebuilds',passed:true,cases,rejections,commits}));
