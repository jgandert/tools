'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const core=path.resolve(process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js'));
const {createTracer}=require(core);
const source=fs.readFileSync(core,'utf8').replace('return {trace};','return {trace,validate,createJointOwnershipValidator,flatten,ownershipIndex};');
const api=new Function(source+'\nreturn createTracer();')();
const p=(x,y)=>({x,y}),line=(a,b)=>({type:'L',a,b});
const midpoint=(a,b)=>p((a.x+b.x)/2,(a.y+b.y)/2);
function distance(q,a,b) {
  const dx=b.x-a.x,dy=b.y-a.y,t=Math.max(0,Math.min(1,((q.x-a.x)*dx+(q.y-a.y)*dy)/(dx*dx+dy*dy)||0));
  return Math.hypot(q.x-a.x-t*dx,q.y-a.y-t*dy);
}
function crosses(q,a,b) {
  return (a.y>q.y)!==(b.y>q.y)&&a.x+(b.x-a.x)*(q.y-a.y)/(b.y-a.y)>q.x;
}
// Certify ray parity from the serialized commands. A Bézier and its chord
// have equal winding about a point outside the convex hull's bounding box.
function cubic(q,a,b,c,d,depth=0) {
  const xs=[a.x,b.x,c.x,d.x],ys=[a.y,b.y,c.y,d.y];
  if(q.x<Math.min(...xs)||q.x>Math.max(...xs)||q.y<Math.min(...ys)||q.y>Math.max(...ys))return crosses(q,a,d);
  assert(depth<40,'witness must be distinguishable from the serialized cubic');
  const ab=midpoint(a,b),bc=midpoint(b,c),cd=midpoint(c,d),abc=midpoint(ab,bc),bcd=midpoint(bc,cd),mid=midpoint(abc,bcd);
  return cubic(q,a,ab,abc,mid,depth+1)!==cubic(q,mid,bcd,cd,d,depth+1);
}
function arc(q,a,b,rx,ry,rotation,large,sweep) {
  if(!rx||!ry)return crosses(q,a,b);
  if(a.x===b.x&&a.y===b.y)return false;
  const angle=rotation*Math.PI/180,co=Math.cos(angle),si=Math.sin(angle),dx=(a.x-b.x)/2,dy=(a.y-b.y)/2;
  let u=(co*dx+si*dy)/rx,v=(-si*dx+co*dy)/ry,l=u*u+v*v;
  if(l>1){const scale=Math.sqrt(l);rx*=scale;ry*=scale;u/=scale;v/=scale;l=1;}
  const h=(large===sweep?-1:1)*Math.sqrt((1-l)/l),cx=h*v,cy=-h*u;
  const center=p((a.x+b.x)/2+co*rx*cx-si*ry*cy,(a.y+b.y)/2+si*rx*cx+co*ry*cy);
  const start=Math.atan2(v-cy,u-cx);let delta=Math.atan2(-v-cy,-u-cx)-start;
  if(sweep&&delta<0)delta+=2*Math.PI;if(!sweep&&delta>0)delta-=2*Math.PI;
  const test=(left,right,t,span,depth)=>{
    const sagitta=2*Math.max(rx,ry)*Math.sin(span/4)**2;
    if(distance(q,left,right)>sagitta+1e-10)return crosses(q,left,right);
    assert(depth<40,'witness must be distinguishable from the serialized arc');
    const cos=Math.cos(t+span/2),sin=Math.sin(t+span/2),mid=p(center.x+co*rx*cos-si*ry*sin,center.y+si*rx*cos+co*ry*sin);
    return test(left,mid,t,span/2,depth+1)!==test(mid,right,t+span/2,span/2,depth+1);
  };
  return test(a,b,start,delta,0);
}
function containsPath(d,q) {
  const tokens=d.match(/[MLCAZ]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi);
  let i=0,a,start,inside=false;
  const number=()=>Number(tokens[i++]),point=()=>p(number(),number());
  while(i<tokens.length) {
    const command=tokens[i++];
    if(command==='M'){start=a=point();continue;}
    let b,hit;
    if(command==='L'||command==='Z'){b=command==='Z'?start:point();hit=crosses(q,a,b);}
    else if(command==='C'){const h=point(),k=point();b=point();hit=cubic(q,a,h,k,b);}
    else {assert.equal(command,'A');const rx=number(),ry=number(),rotation=number(),large=number(),sweep=number();b=point();hit=arc(q,a,b,rx,ry,rotation,large,sweep);}
    inside=inside!==hit;a=b;
  }
  return inside;
}
{
  const width=26,height=24,data=new Uint8ClampedArray(width*height*4),cx=12.580180188640952,cy=10.900633526500314;
  const rx=6.9785016449168324,ry=6.866913027595729,angle=-.023511117696762063,thickness=.7958184209303;
  for(let y=0;y<height;y++)for(let x=0;x<width;x++) {
    const dx=x+.5-cx,dy=y+.5-cy,u=Math.cos(angle)*dx+Math.sin(angle)*dy,v=Math.cos(angle)*dy-Math.sin(angle)*dx;
    const d=(Math.hypot(u/rx,v/ry)-1)*Math.min(rx,ry),alpha=Math.max(0,Math.min(255,Math.round((.5+thickness/2-Math.abs(d))*255)));
    data.set([31,119,200,alpha],4*(y*width+x));
  }
  const coordinate=p(9.5,17.5),pixel=17*width+9;
  assert.equal(data[4*pixel+3],129);
  const result=createTracer().trace({width,height,data},{colors:1,noise:0,minArea:0,tolerance:.5,preserveDetails:true,smoothJunctions:false,debug:true});
  const {faces,componentIds,loops}=result.debug,owner=faces[componentIds[pixel]];
  assert.deepEqual(owner.witness,coordinate);assert.equal(componentIds.filter(id=>id===owner.id).length,7);
  const visible=faces.filter(f=>f.color>=0&&!f.omit&&loops[f.id].length),elements=result.svg.match(/<(?:circle|ellipse|rect|polygon|path)\b[^>]*\/>/g);
  assert.equal(elements.length,visible.length);const target=elements[visible.indexOf(owner)];
  const d=target.match(/\bd="([^"]+)"/);assert(d,'the curved seven-pixel feature has a serialized path');
  assert(containsPath(d[1],coordinate),'the exported paint must own its source witness');
  assert.match(result.stats.validation,/^passed/);assert.equal(result.stats.globalExactFallback,false);
}
function rectangle(x0,y0,x1,y1) {
  const vertices=[p(x0,y0),p(x1,y0),p(x1,y1),p(x0,y1)];return vertices.map((a,i)=>line(a,vertices[(i+1)%4]));
}
function chain(id,segments) {
  const flat=api.flatten(segments,.0125),a={id,p:flat[0]};
  return {id,a,b:a,raw:flat,samples:flat,flat,segments,closed:true,freeLoop:true,flatTolerance:.0125,left:id?0:-1,right:id};
}
function fixture(nearLine=false) {
  const x1=nearLine?11.5003:11,frame=chain(0,rectangle(0,0,20,20)),island=chain(1,rectangle(10,11,x1,14));
  const g={w:20,h:20,nodes:new Map([[0,frame.a],[1,island.a]]),chains:[frame,island],loops:[[[0],[3]],[[2]]]};
  const faces=[{id:0,color:-1,witness:p(2.5,2.5),probes:nearLine?[]:[p(10.5,10.5)]},
    {id:1,color:0,witness:p(10.5,12.5),probes:nearLine?[p(11.5,12.5)]:[]}];
  assert(api.validate(g,faces).ok);
  const joint=api.createJointOwnershipValidator(g,faces);
  function candidate(y,h) {
    const segments=rectangle(10,y,x1,14),{a,b}=segments[0];
    segments[0]={type:'C',a,b,c1:p(10.3,h),c2:p(10.7,h)};
    return {...island,segments,flat:api.flatten(segments,.0125)};
  }
  function check(c,expected,label) {
    const original=c.flat,precision=c.flatTolerance,map=new Map([[1,c]]);
    const full=api.validate({...g,chains:[frame,c]},faces,false,false),partial=joint.validate(map);
    assert.equal(full.ok,expected,label+' full');assert.deepEqual([...partial.bad],[...full.bad],label+' joint');
    assert.deepEqual([...full.bad],expected?[]:[1],label+' local blame');
    assert.equal(c.flat,original);assert.equal(c.flatTolerance,precision);
    return map;
  }
  return {g,faces,candidate,check,joint};
}
{
  const {g,faces,candidate,check,joint}=fixture(),safe=candidate(10.508,10.5017),crossing=candidate(10.504,10.495);
  assert(crossing.flat.every(q=>q.y>10.5));                           // the coarse trial and original both exclude the probe
  assert((10.504+3*10.495)/4<10.5);                        // the actual cubic midpoint enters the exterior
  const safeMap=check(safe,true,'resolved .003275-pixel clearance');
  check(crossing,false,'cubic outside both coarse bounds');
  check(candidate(10.505,10.4984),false,'remaining .00005-pixel ambiguity');
  g.chains[1]=safe;joint.commit(safeMap);                              // intervening rejections must not enter the accepted state
  assert(joint.validate(new Map()).ok);check(crossing,false,'changed accepted baseline');
  const index=api.ownershipIndex(faces),edited=candidate(10.504,10.5037),initial=index.geometry(edited);
  edited.segments=crossing.segments;                                  // these different cubics have the same coarse chords
  const changed=index.geometry(edited);assert.notEqual(changed,initial);assert.notEqual(changed.flat,edited.flat);
  check(edited,false,'distinct commands can share the same coarse chords');
  edited.flat=api.flatten(edited.segments,.001);edited.flatTolerance=.001;
  const finer=index.geometry(edited);assert.notEqual(finer,changed);assert.equal(finer.flat,edited.flat);
  edited.flat=edited.flat.slice();assert.notEqual(index.geometry(edited),finer,'a replacement flattened array invalidates the cached path');
  const fresh=index.geometry(edited);edited.flatTolerance=.0005;assert.notEqual(index.geometry(edited),fresh,'a changed budget invalidates the cached path');
}
{
  const {candidate,check,faces}=fixture(true),c=candidate(10.6,10.57);
  check(c,true,'exact straight edge .0003 pixels from a probe on a mixed chain');
  assert.equal(api.ownershipIndex(faces).geometry(c).flat,c.flat,'the remote cubic needs no refinement');
}
{
  const {g,check}=fixture(),island=g.chains[1],rx=10,ry=9,start=-Math.PI/2-.05,delta=.2;
  // The coarse arc misses its vertical extremum between its two leftmost
  // samples. The analytic ellipse reaches just above the exterior probe.
  function trial(minimumY) {
    const cx=10.5,cy=minimumY+ry,sample=t=>p(cx+rx*Math.cos(t),cy+ry*Math.sin(t));
    const a=sample(start),b=sample(start+delta),c=p(b.x,14),d=p(a.x,14);
    const curve={type:'A',a,b,cx,cy,rx,ry,angle:0,start,delta,large:0,sweep:1};
    const segments=[curve,line(b,c),line(c,d),line(d,a)];
    return {...island,segments,flat:api.flatten(segments,.0125)};
  }
  const crossing=trial(10.498);assert(crossing.flat.every(q=>q.y>10.5));
  check(crossing,false,'ellipse reaches beyond the coarse ring bounds');
  check(trial(10.502),true,'close ellipse with clear fine ownership');
  check(trial(10.5001),false,'unresolved ellipse remains local');
}
console.log('PASS serialized cubic ownership, full and joint curve bounds, close lines, uncertainty, commits and cache invalidation');
