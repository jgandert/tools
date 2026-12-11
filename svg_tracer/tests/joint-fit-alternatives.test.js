import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'bun:test';

let source=fs.readFileSync(process.env.TRACER_CORE||path.join(import.meta.dirname,'..','tracer.js'),'utf8');
for(const [before,after] of [
  ['return {trace};','return {trace,createJointFitBatch,createJointOwnershipValidator,validate,bidirectionalError,clearancePreserved};'],
  ['return output;','output.graph=g;output.faces=faces;return output;'],
]){assert(source.includes(before));source=source.replace(before,after);}
const api=new Function(source+'\nreturn createTracer();')();
const point=(x,y)=>({x,y}),line=(a,b)=>({type:'L',a,b});
const replacement=c=>new Map([[c.id,c]]),proposal=replacements=>({replacements,positions:new Map()});
function full(g,faces,maps=[]){
  const replacements=new Map(maps.flatMap(map=>[...map]));
  return api.validate({...g,chains:g.chains.map(c=>replacements.get(c.id)||c)},faces,false,false);
}
function changed(c,flat){return {...c,flat,segments:flat.slice(1).map((q,i)=>line(flat[i],q))};}
function corridor(){
  const width=80,height=80,paints=[[230,30,30],[0,128,0],[20,20,200]],data=new Uint8ClampedArray(width*height*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const narrow=y>=30&&y<51,color=x<(narrow?39:22)?0:x<(narrow?40:58)?1:2;
    data.set([...paints[color],255],4*(y*width+x));
  }
  const {graph:g,faces}=api.trace({width,height,data},{colors:3,noise:0,minArea:0,tolerance:1,preserveDetails:true,smoothJunctions:false});
  const internal=g.chains.filter(c=>c.left>=0&&c.right>=0).sort((a,b)=>a.a.p.x-b.a.p.x);
  assert.equal(internal.length,2);assert(full(g,faces).ok);
  function move(c,dx,spread=true){
    const flat=c.raw.map(p=>p.y>=37&&p.y<=44&&(p.x===39||p.x===40)?
      point(p.x+dx*(spread?Math.max(0,1-Math.abs(40-p.y)/3):Number(p.y===40)),p.y):p);
    assert(api.bidirectionalError(c.samples,flat,c.fitTolerance));
    assert(api.clearancePreserved(c.samples,flat,c.clearanceTolerance));
    return replacement(changed(c,flat));
  }
  function invalid(c,index){return replacement(changed(c,c.raw.map((p,i)=>i===index?point(p.x,p.y-.2):p)));}
  return {g,faces,internal,move,invalid};
}
function submitAll(g,faces,groups){
  const batch=api.createJointFitBatch(g,faces),counts=[];
  for(const [preferred,alternatives=[]] of groups){
    let cursor=0,ended=false;const count={calls:0,nulls:0};counts.push(count);
    const next=alternatives.length?()=>{
      assert(!ended,'Do not call an exhausted ranked cursor again');count.calls++;
      if(cursor<alternatives.length)return proposal(alternatives[cursor++]);
      ended=true;count.nulls++;return null;
    }:null;
    batch.prepare(preferred.keys());batch.submit(preferred,new Map(),next);
  }
  batch.flush();assert(full(g,faces).ok);return {batch,counts};
}

test('a rejected joint fit retains an individually valid preferred boundary',()=>{
  const {g,faces,internal,move}=corridor(),first=move(internal[0],.6),second=move(internal[1],-.6);
  assert(full(g,faces,[first]).ok);assert(full(g,faces,[second]).ok);assert(!full(g,faces,[first,second]).ok);
  const oldSecond=g.chains[internal[1].id];
  const {batch}=submitAll(g,faces,[[first],[second]]);
  assert.equal(batch.accepted,1);assert.strictEqual(g.chains[internal[0].id],first.get(internal[0].id));
  assert.strictEqual(g.chains[internal[1].id],oldSecond);
});

test('salvage can add a preferred fit beside an already accepted ranked alternative',()=>{
  const {g,faces,internal,move}=corridor(),first=move(internal[0],.6),second=move(internal[1],-.6),alternative=move(internal[1],-.2);
  assert(full(g,faces,[first,alternative]).ok);
  const {batch,counts}=submitAll(g,faces,[[first],[second,[alternative]]]);
  assert.equal(batch.accepted,2);assert.equal(counts[1].calls,1);
  assert.strictEqual(g.chains[internal[0].id],first.get(internal[0].id));
  assert.strictEqual(g.chains[internal[1].id],alternative.get(internal[1].id));
});

test('preserve cooperating preferred and ranked fits when individual retries would lose one',()=>{
  for(const ranked of [false,true]){
    const {g,faces,internal,move,invalid}=corridor();
    const biased=move(internal[1],-.35,false);g.chains[internal[1].id]=biased.get(internal[1].id);
    const a=move(internal[0],.7,false),b=move(internal[1],.2,false);
    assert(full(g,faces).ok);assert(!full(g,faces,[a]).ok);assert(full(g,faces,[a,b]).ok);
    const bad=invalid(g.chains[0],11),oldFrame=g.chains[0];assert(!full(g,faces,[a,b,bad]).ok);
    const groups=ranked?[[invalid(internal[0],0),[a]],[invalid(internal[1],0),[b]]]:[[a],[b],[bad]];
    const {batch}=submitAll(g,faces,groups);
    assert.equal(batch.accepted,2);assert.strictEqual(g.chains[internal[0].id],a.get(internal[0].id));
    assert.strictEqual(g.chains[internal[1].id],b.get(internal[1].id));assert.strictEqual(g.chains[0],oldFrame);
  }
});

function attributedGraph(){
  const node=(id,p)=>({id,p}),a=node(0,point(16,12)),b=node(1,point(16,16)),c=node(2,point(0,0));
  const original=point(8,8),bottom=point(8,16),top=point(16,8),frame=[c.p,point(24,0),point(24,24),point(0,24),c.p];
  const chain=(raw,flat,id,a,b,right,left)=>({raw,samples:raw,flat,id,a,b,right,left,closed:a===b,freeLoop:a===b,segments:flat.slice(1).map((q,i)=>line(flat[i],q)),flatTolerance:.0125});
  const chains=[chain([original,top,b.p],[a.p,b.p],0,a,b,1,0),chain([b.p,bottom,original],[b.p,bottom,original,top,a.p],1,b,a,1,0),chain(frame,frame,2,c,c,0,-1)];
  const g={w:24,h:24,nodes:new Map([[0,a],[1,b],[2,c]]),chains,loops:[[[4],[3,1]],[[0,2]]]};
  const faces=[{id:0,witness:point(2.5,2.5),probes:[]},{id:1,witness:point(8.5,15.5),probes:[point(9.5,8.5)]}];
  const failed=replacement(changed(chains[0],[a.p,point(15,9),point(9,8.25),point(9,13),b.p]));
  const alternative=replacement(changed(chains[0],[a.p,point(15.875,14),b.p]));
  return {g,faces,failed,alternative};
}

test('unchanged-chain blame does not suppress a ranked alternative or mutate a rejected graph',()=>{
  const {g,faces,failed,alternative}=attributedGraph();
  assert(full(g,faces).ok);assert.deepEqual([...full(g,faces,[failed]).bad],[1]);
  assert.deepEqual([...api.createJointOwnershipValidator(g,faces).validate(failed).bad],[1]);assert(full(g,faces,[alternative]).ok);
  const originals=g.chains.slice(),nodes=[...g.nodes.values()].map(n=>[n,n.p]);
  const rejected=api.createJointFitBatch(g,faces);let ended=false;
  rejected.submit(failed,new Map(),()=>{assert(!ended);ended=true;return null;});rejected.flush();
  assert.equal(rejected.accepted,0);assert(ended,'The unattributed failure exhausts its cursor');
  originals.forEach((c,i)=>assert.strictEqual(g.chains[i],c));nodes.forEach(([n,p])=>assert.strictEqual(n.p,p));
  const {batch,counts}=submitAll(g,faces,[[failed,[alternative]]]);
  assert.equal(batch.accepted,1);assert.equal(counts[0].calls,1);assert.strictEqual(g.chains[0],alternative.get(0));
  assert.strictEqual(g.chains[1],originals[1]);nodes.forEach(([n,p])=>assert.strictEqual(n.p,p));
});
