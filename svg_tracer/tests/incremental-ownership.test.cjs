'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const corePath=process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js');
function load(file,names,ownershipOnly=false) {
  let source=fs.readFileSync(file,'utf8');
  if(ownershipOnly) {
    const validator=source.indexOf('  function validate(g,');
    const initial=source.indexOf('let {bad,uncertain,checkedSegments}=',validator),endInitial=source.indexOf(';',initial);
    assert(validator>=0&&initial>validator&&endInitial>initial,'locate the existing full validator stage');
    source=source.slice(0,initial)+'let bad=new Set(),uncertain=new Set(),checkedSegments=0;'+source.slice(endInitial+1);
    const start=source.indexOf('    // Preserve the cyclic order of incident boundaries at every junction.',source.indexOf('  function validate(g,'));
    const end=source.indexOf('    const models=faces.map(f=>{',start);
    assert(start>=0&&end>start,'isolate the original area/ownership stage without replacing its arithmetic');
    source=source.slice(0,start)+source.slice(end);
  }
  source=source.replace('return {trace};',`return {trace,${names}};`).replace('return output;','output.graph=g;output.faces=faces;return output;');
  return new Function(source+'\nreturn createTracer();')();
}
// Use the maintained complete ring/ownership stage as the independent cache
// oracle. Only intersection and cyclic-order gates are excluded here; its
// area arithmetic, owner search and failure attribution are unchanged.
const oracle=load(corePath,'validate,area,ringPoints',true);
const candidate=load(corePath,'createJointOwnershipValidator');
const normalize=set=>[...set].sort((a,b)=>a-b),p=(x,y)=>({x,y});
const line=(a,b)=>({type:'L',a,b});
function closedRectangle() {
  const a={id:0,p:p(8,8)},b={id:1,p:p(16,16)},frame={id:2,p:p(0,0)};
  const chain=(id,a,b,flat,right,left,freeLoop=false)=>({id,a,b,flat,raw:flat,samples:flat,
    segments:flat.slice(1).map((q,i)=>line(flat[i],q)),right,left,freeLoop,closed:freeLoop,flatTolerance:.0125});
  const chains=[chain(0,a,b,[a.p,p(16,8),b.p],1,0),chain(1,b,a,[b.p,p(8,16),a.p],1,0),
    chain(2,frame,frame,[frame.p,p(24,0),p(24,24),p(0,24),frame.p],0,-1,true)];
  const graph={w:24,h:24,nodes:new Map([[0,a],[1,b],[2,frame]]),chains,loops:[[[4],[3,1]],[[0,2]]]};
  const faces=[{id:0,color:-1,omit:true,witness:p(2,2),probes:[]},{id:1,color:1,witness:p(12,12),probes:[]}];
  for(let y=.5;y<24;y++)for(let x=.5;x<24;x++)faces[x>=8&&x<16&&y>=8&&y<16?1:0].probes.push(p(x,y));
  // Exact boundary probes use the same half-open ownership convention as the
  // full validator; include all corner y-levels.
  for(const q of [p(8,8),p(8,12),p(16,12),p(12,8),p(12,16),p(16,16),p(0,12),p(23,0)]) {
    faces[q.x>=8&&q.x<16&&q.y>=8&&q.y<16?1:0].probes.push(q);
  }
  const replace=(old,flat,a=old.a,b=old.b)=>({...old,a,b,flat,segments:flat.slice(1).map((q,i)=>line(flat[i],q))});
  const moved={...a,p:p(16,12)};
  const cancellation=new Map([
    [0,replace(chains[0],[moved.p,b.p],moved,b)],
    [1,replace(chains[1],[b.p,p(8,16),p(8,8),p(16,8),moved.p],b,moved)],
  ]);
  const intrusion=new Map([[0,replace(chains[0],[a.p,p(14,12),p(16,8),b.p])]]);
  return {graph,faces,cases:[{name:'unchanged rectangle with overlapping swept bands',replacements:cancellation},
    {name:'inward top boundary changes real probes',replacements:intrusion}]};
}
function grid(api) {
  const width=40,height=40,paints=[[255,255,255],[37,116,201],[203,67,51],[60,195,89]],data=new Uint8ClampedArray(width*height*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++)data.set([...paints[(Math.floor(x/8)%2)+2*(Math.floor(y/8)%2)],255],4*(y*width+x));
  const {graph,faces}=api.trace({width,height,data},{colors:4,noise:0,minArea:0,tolerance:.25,smoothJunctions:false});
  const nodeAt=(x,y)=>[...graph.nodes.values()].find(n=>n.x===x&&n.y===y);
  function move(changes) {
    const moved=new Map(changes.map(([node,dx,dy])=>[node.id,{...node,p:p(node.p.x+dx,node.p.y+dy)}])),replacements=new Map();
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
let cases=0,rejections=0,commits=0;
function compare(graph,faces,index,replacements,label) {
  const proposal={...graph,chains:graph.chains.map(c=>replacements.get(c.id)||c)};
  const expected=oracle.validate(proposal,faces,false,false),actual=index.validate(replacements);
  assert.equal(actual.ok,expected.ok,`${label}: area/ownership verdict`);
  assert.deepEqual(normalize(actual.bad),normalize(expected.bad),`${label}: original raw-band and loop attribution`);
  cases++;if(!actual.ok)rejections++;return actual;
}
function commit(graph,index,replacements) {
  for(const [id,chain] of replacements)graph.chains[id]=chain;
  index.commit(replacements);commits++;
}
const fixture={closedRectangle,grid};
for(const {graph,faces,cases:controls} of [fixture.closedRectangle(),fixture.grid(oracle)]) {
  assert(oracle.validate(graph,faces,false,false).ok,'accepted ownership baseline');
  const index=candidate.createJointOwnershipValidator(graph,faces);
  for(const test of controls)compare(graph,faces,index,test.replacements,test.name);
}
function makeGraph(rectangles,offset=p(0,0),single=false) {
  const nodes=new Map(),chains=rectangles.map(([x,y,w,h],id)=>{
    const points=[p(x+offset.x,y+offset.y),p(x+w+offset.x,y+offset.y),p(x+w+offset.x,y+h+offset.y),p(x+offset.x,y+h+offset.y),p(x+offset.x,y+offset.y)];
    const node={id,p:points[0]};nodes.set(id,node);
    return{id,a:node,b:node,right:id,left:id?0:-1,closed:true,freeLoop:true,raw:points,samples:points,flat:points,
      segments:points.slice(1).map((b,i)=>({type:'L',a:points[i],b})),flatTolerance:.0125};
  });
  const loops=chains.map(c=>[[c.id*2]]);if(!single)for(let id=1;id<chains.length;id++)loops[0].push([id*2+1]);
  return{w:offset.x+50,h:offset.y+50,nodes,chains,loops};
}
function setFlat(old,flat) {return{...old,flat,segments:flat.slice(1).map((b,i)=>({type:'L',a:flat[i],b}))};}

// The gate is applied to the existing area(ringPoints(...)) result, not an
// idealized geometric area. At large coordinates the cancellation itself must
// match the maintained validator, including values immediately around 1e-8.
for(const offset of [p(0,0),p(1000,1000),p(1990,1990),p(1e6,1)]) {
  const graph=makeGraph([[0,0,2,2]],offset,true);
  const faces=[{id:0,color:0,witness:p(offset.x+.5,offset.y+2e-9),probes:[]}];
  assert(oracle.validate(graph,faces,false,false).ok,'positive original rectangle');
  const index=candidate.createJointOwnershipValidator(graph,faces);
  for(const height of [0,-1e-8,.5e-8,.99e-8,1e-8,1.01e-8,1.1e-8,2e-8,1e-6]) {
    const x=offset.x,y=offset.y,flat=[p(x,y),p(x+1,y),p(x+1,y+height),p(x,y+height),p(x,y)];
    const replacements=new Map([[0,setFlat(graph.chains[0],flat)]]);
    const signed=oracle.area(oracle.ringPoints(graph.loops[0][0],[replacements.get(0)],'flat'));
    const result=compare(graph,faces,index,replacements,`offset ${offset.x},${offset.y}, height ${height}`);
    if(height>0&&signed<=1e-8)assert(!result.ok,'the exact signed-area gate is retained');
  }
}

// One background face has two holes. Areas sum in the original ring order,
// while each accepted update changes only one of those cached ring records.
const graph=makeGraph([[0,0,40,40],[4,4,8,8],[20,20,8,8]]);
const faces=[{id:0,color:-1,omit:true,witness:p(2,2),probes:[p(16,4),p(4,16),p(36,36)]},
  {id:1,color:1,witness:p(8,8),probes:[p(5.5,5.5)]},{id:2,color:2,witness:p(24,24),probes:[p(21.5,21.5)]}];
assert(oracle.validate(graph,faces,false,false).ok,'valid multiply connected background');
const index=candidate.createJointOwnershipValidator(graph,faces);
const originals=graph.chains.map(c=>c.flat.map(q=>({...q})));
for(let step=0;step<32;step++) {
  const id=step%2+1,dx=((step%5)-2)*.1,dy=((step%3)-1)*.1;
  const replacement=setFlat(graph.chains[id],originals[id].map(q=>p(q.x+dx,q.y+dy))),good=new Map([[id,replacement]]);
  assert(compare(graph,faces,index,good,`accepted hole update ${step}`).ok);
  // Check a rejected recipe in between validating and committing the good
  // map; commit must not install that last rejected recipe's cached areas.
  const bad=new Map([[id,setFlat(graph.chains[id],originals[id].map(q=>p(q.x+12,q.y)))]]);
  assert(!compare(graph,faces,index,bad,`rejected hole update ${step}`).ok);
  commit(graph,index,good);
  assert(compare(graph,faces,index,new Map(),`after hole commit ${step}`).ok);
}
for(const width of [40,30,20,8,3,1e-10,-1]) {
  const flat=[p(0,0),p(width,0),p(width,40),p(0,40),p(0,0)];
  compare(graph,faces,index,new Map([[0,setFlat(graph.chains[0],flat)]]),`outer ring width ${width} with unchanged holes`);
}
console.log(JSON.stringify({test:'cached ownership and signed areas match full ring validation',passed:true,cases,rejections,commits}));
