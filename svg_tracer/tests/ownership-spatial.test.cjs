'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const core=process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js');
let source=fs.readFileSync(core,'utf8');
const probe='if(segmentDistance(item.p,a,b)>margin)return false;';
assert(source.includes(probe),'find the final point-to-chord decision');
source=source.replace(probe,'distanceChecks++;'+probe).replace('  const ownershipIndexes=', '  let distanceChecks=0;\n  const ownershipIndexes=')
  .replace('return {trace};','return {ownershipIndex,flatten,segmentDistance,checks:()=>distanceChecks};');
const api=new Function(source+'\nreturn createTracer();')();
const point=(x,y)=>({x,y});
let state=0xb0525;
const random=()=>((state=(Math.imul(state,1664525)+1013904223)>>>0)/4294967296);
const lerp=(a,b,t)=>point(a.x+(b.x-a.x)*t,a.y+(b.y-a.y)*t);
const cAt=(s,t)=>{const u=lerp(s.a,s.c1,t),v=lerp(s.c1,s.c2,t),w=lerp(s.c2,s.b,t);return lerp(lerp(u,v,t),lerp(v,w,t),t);};
const eAt=(s,t)=>{const co=Math.cos(s.angle),si=Math.sin(s.angle),u=s.rx*Math.cos(t),v=s.ry*Math.sin(t);return point(s.cx+co*u-si*v,s.cy+si*u+co*v);};
function exhaustive(segments,tolerance,points) {
  const hits=new Set();
  const flat=api.flatten(segments,tolerance,(poly,first,error)=>{
    for(let i=first+1;i<poly.length;i++) {
      const a=poly[i-1],b=poly[i],margin=error+32*Number.EPSILON*Math.max(1,Math.abs(a.x),Math.abs(a.y),Math.abs(b.x),Math.abs(b.y));
      for(const p of points)if(api.segmentDistance(p,a,b)<=margin)hits.add(p);
    }
  });
  return {hits,flat};
}
let comparisons=0,refined=0,unresolved=0;
function check(segments,query,clutter,tolerance,description) {
  const points=[query,...clutter],faces=[{id:0,witness:query,probes:clutter}];
  const before=api.flatten(segments,tolerance),c={segments,flat:before,flatTolerance:tolerance};
  const coarse=exhaustive(segments,tolerance,points),fine=coarse.hits.size>0&&tolerance>.001;
  const expected=fine?exhaustive(segments,.001,points):coarse;
  const actual=api.ownershipIndex(faces).geometry(c);
  assert.equal(actual.flat===before,!fine,description+' precision selection');
  assert.deepEqual(actual.flat,expected.flat,description+' selected chords');
  assert.equal(!!actual.uncertainAt,expected.hits.size>0,description+' uncertainty');
  if(actual.uncertainAt)assert(expected.hits.has(actual.uncertainAt),description+' identified protected point');
  comparisons++;if(fine)refined++;if(actual.uncertainAt)unresolved++;
}
for(const [x,y] of [[0,0],[-21.25,-42.5],[1999.875,1200.125],[3990000.5,-2.5]]) {
  for(const [dx,dy] of [[43,22],[43,-22],[-43,22],[-43,-22],[0,41],[41,0],[.0000001,-41],[-41,.0000001]]) {
    const a=point(x,y),b=point(x+dx,y+dy),c1=lerp(a,b,1/3),c2=lerp(a,b,2/3);
    const length=Math.hypot(dx,dy),nx=-dy/length,ny=dx/length;
    const s={type:'C',a,b,c1:point(c1.x+nx*.006,c1.y+ny*.006),c2:point(c2.x-nx*.006,c2.y-ny*.006)};
    const middle=cAt(s,.5);
    const clutter=Array.from({length:48},()=>point(x+(random()-.25)*2*length,y+(random()-.25)*2*length));
    for(const tolerance of [.0125,.001,.0005]) {
      const margin=tolerance+32*Number.EPSILON*Math.max(1,Math.abs(a.x),Math.abs(a.y),Math.abs(b.x),Math.abs(b.y));
      for(const gap of [-margin*(1+1e-8),-margin,-margin*(1-1e-8),0,margin*(1-1e-8),margin,margin*(1+1e-8),.04]) {
        check([s],point(middle.x+nx*gap,middle.y+ny*gap),clutter,tolerance,'cubic midpoint');
      }
      for(const endpoint of [a,b])check([s],point(endpoint.x+margin*.5,endpoint.y),clutter,tolerance,'padded endpoint');
    }
  }
  for(const sign of [-1,1])for(const sweep of [.15,Math.PI,5.7]) {
    const arc={type:'A',cx:x,cy:y,rx:16,ry:4,angle:1.1,start:-.7,delta:sign*sweep};
    arc.a=eAt(arc,arc.start);arc.b=eAt(arc,arc.start+arc.delta);
    const clutter=Array.from({length:48},()=>point(x+(random()-.5)*45,y+(random()-.5)*45));
    for(const t of [.03,.31,.66,.97]){
      const p=eAt(arc,arc.start+t*arc.delta);
      for(const d of [0,.0005,.004,.016])check([arc],point(p.x+d,p.y-d),clutter,.0125,'rotated arc');
    }
  }
}
// A 960-pixel oblique chord can enclose almost every protected point in its
// axis-aligned bounds. None of these parallel interfaces approaches a probe.
// Count the unchanged final distance predicate, independent of machine speed.
const count=128,perBand=40;
for(const sign of [-1,1]) {
  const faces=Array.from({length:count},(_,id)=>{
    const points=Array.from({length:perBand},(_,j)=>{
      const x=24*j+12.5;return point(x,(sign>0?x:960-x)+id*2+1);
    });
    return {id,witness:points[0],probes:points.slice(1)};
  });
  const index=api.ownershipIndex(faces),previous=api.checks();
  for(let id=0;id<count;id++){
    const y0=(sign>0?0:960)+id*2+.3,a=point(0,y0),b=point(960,y0+960*sign);
    const s={type:'C',a,b,c1:point(320,y0+320*sign+.006),c2:point(640,y0+640*sign-.006)},segments=[s];
    const flat=api.flatten(segments,.0125),result=index.geometry({segments,flat,flatTolerance:.0125});
    assert.equal(result.uncertainAt,null);assert.equal(result.flat,flat);
  }
  const tested=api.checks()-previous;
  assert(tested<count*count*perBand/4,'distant diagonal bands should exclude most points before the final distance test; examined '+tested);
}
assert(refined&&unresolved);
console.log(JSON.stringify({test:'curve ownership point index agrees with exhaustive error envelopes and prunes distant diagonal bands',comparisons,refined,unresolved}));
