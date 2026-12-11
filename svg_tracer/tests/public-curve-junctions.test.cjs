'use strict';
// Original four-by-four supersampled three-paint fields with known junctions.
const assert=require('node:assert/strict'),path=require('node:path');
const {createHash}=require('node:crypto');
const {determinant}=require('./helpers/exact-orientation.cjs');
const {createTracer}=require(process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js'));
function artwork(seed,size,palette=[[244,239,231],[21,109,197],[227,69,39]]) {
    let state=seed;
    function random() {
        state=(state+0x6d2b79f5)|0;
        let x=Math.imul(state^(state>>>15),1|state);
        x^=x+Math.imul(x^(x>>>7),61|x);
        return ((x^(x>>>14))>>>0)/4294967296;
    }
    const rotation=random()*Math.PI*2,co=Math.cos(rotation),si=Math.sin(rotation);
    const ox=size*(.35+.3*random()),oy=size*(.35+.3*random()),curvature=(random()-.5)*.045;
    const depth=.35+random()*5,bend=.02+random()*1.7,tilt=(random()-.5)*1.2;
    const data=new Uint8ClampedArray(size*size*4);
    for(let y=0;y<size;y++)for(let x=0;x<size;x++) {
        const mass=[0,0,0];
        for(let sy=0;sy<4;sy++)for(let sx=0;sx<4;sx++) {
            const dx=x+(sx+.5)/4-ox,dy=y+(sy+.5)/4-oy,u=co*dx+si*dy,v=-si*dx+co*dy;
            const d=v-curvature*u*u,cut=tilt*d+bend*Math.sin(d/Math.max(1,depth))*depth;
            mass[d<0?0:u>cut&&d<depth*5?2:1]++;
        }
        const offset=4*(y*size+x);
        for(let ch=0;ch<3;ch++)data[offset+ch]=Math.round(mass.reduce((sum,n,i)=>sum+n*palette[i][ch],0)/16);
        data[offset+3]=255;
    }
    return {width:size,height:size,data};
}
function endpoints(chain) {
    return [[chain.segments[0],true],[chain.segments.at(-1),false]].map(([s,start])=>{
        const interior=s.type==='C'?[s.c1,s.c2]:[];
        const points=[s.a,...interior,s.b];
        return {s,points:start?points:points.reverse()};
    });
}
function separatingSupport(a,b) {
    const origin=a.points[0],left=a.points.slice(1),right=b.points.slice(1);
    // Exact determinants use minimum-subnormal integer units independently
    // of the factory. A strict far control and weak interior controls put
    // the entire open Bézier portion strictly on that side. A straight
    // branch can lie on the support while the other one is strictly off it.
    function side(points,type,ray) {
        const signs=points.map(p=>determinant(origin,ray,p)),last=signs.at(-1);
        if(signs.every(v=>v>=0n)&&last>0n)return 1;
        if(signs.every(v=>v<=0n)&&last<0n)return -1;
        if(type==='L'&&signs[0]===0n)return 0;
        return null;
    }
    return [...left,...right].some(ray=>{
        const l=side(left,a.s.type,ray),r=side(right,b.s.type,ray);
        return l!==null&&r!==null&&l!==r&&l*r<=0;
    });
}
for(const {seed,size,tolerance,node,ends} of [
    {seed:862,size:72,tolerance:.35,node:[39,29],ends:[[58,72],[34,0]]},   // L/C near (39.3121,28.8428).
    {seed:436,size:56,tolerance:.6,node:[22,21],ends:[[31,56],[16,56]]},    // C/C near (22.0017,21.0165).
]) {
    const result=createTracer().trace(artwork(seed,size),{colors:3,noise:0,minArea:0,tolerance,debug:true});
    assert.equal(result.stats.globalExactFallback,false);
    const at=(p,xy)=>p.x===xy[0]&&p.y===xy[1];
    const [a,b]=ends.map(end=>result.debug.chains.find(c=>{
        const first=c.raw[0],last=c.raw.at(-1);
        return (at(first,node)&&at(last,end))||(at(last,node)&&at(first,end));
    })),incident=[];
    assert(a&&b,'locate both raster boundary chains');
    for(const l of endpoints(a))for(const r of endpoints(b)) {
        const u=l.points[0],v=r.points[0];
        if(u.x===v.x&&u.y===v.y)incident.push([l,r]);
    }
    assert.equal(incident.length,1,'locate the original public junction of seed '+seed);
    const [l,r]=incident[0];
    assert([l,r].every(x=>x.s.type==='L'||x.s.type==='C')&&[l,r].some(x=>x.s.type==='C'),
        'retain a polynomial fit at the affected junction');
    assert(separatingSupport(l,r),'certify disjoint open emitted branches for seed '+seed);
}

// Keep the written control tokens. Reparsing all coordinates before checking
// the supporting line would conceal the decimal crossing this fixture detects.
function writtenCubics(svg) {
    const cubics=[];
    for(const [,d] of svg.matchAll(/<path\b[^>]*\bd="([^"]+)"/g)) {
        let start;
        for(const [,op,args] of d.matchAll(/([MLCAZ])([^MLCAZ]*)/g)) {
            if(op==='Z')continue;
            const words=args.trim().split(/\s+/),end=words.slice(-2);
            if(op==='C')cubics.push([start,words.slice(0,2),words.slice(2,4),end]);
            start=end;
        }
    }
    return cubics;
}
function projection([x,y]) {
    // All controls in this pair lie on the 2^-16 lattice. Measure their
    // written x+y as an integer in units of 10^-16 working pixels.
    const units=word=>{
        assert.match(word,/^-?\d+(?:\.\d{1,16})?$/);
        const [whole,fraction='']=word.split('.');
        return BigInt(whole+fraction.padEnd(16,'0'));
    };
    return units(x)+units(y);
}
{
    const image=artwork(4444,128,[[255,255,255],[240,244,251],[224,230,245]]);
    assert.equal(createHash('sha256').update(image.data).digest('hex'),'d53347666f7bd8175854924f9811373adba6472e6b7e6cc13a96fe3c7cef14eb');
    const result=createTracer().trace(image,{colors:3,noise:0,minArea:0,tolerance:3,debug:true,
        outputWidth:'127.31301879882812',outputHeight:Number.MIN_VALUE});
    const cubics=writtenCubics(result.svg);
    assert.match(result.svg,/<svg\b[^>]* width="127\.31301879882812" height="5e-324"/);
    // The last bits of a fitted arc vary across math libraries. Its actual
    // radius and shared cubic endpoint must retain their shortest spellings.
    const frame=p=>p.x===0&&p.y===18;
    const arc=result.debug.chains.flatMap(c=>c.segments).find(s=>s.type==='A'&&(frame(s.a)||frame(s.b)));
    assert(arc,'locate the arc that starts or ends on the frame');
    const join=frame(arc.a)?arc.b:arc.a;
    assert(!Number.isInteger(arc.rx*65536)&&!Number.isInteger(join.x*65536));
    assert(result.svg.includes(`A${arc.rx} ${arc.ry} `),'retain full-precision arc radii');
    assert(cubics.some(points=>points.at(-1)[0]===String(join.x)),'retain the projected cubic endpoint');

    const node=p=>p.x===127&&p.y===34,neighbor=p=>p.x===126&&p.y===35;
    const branches=result.debug.chains.filter(c=>
        (node(c.raw[0])&&neighbor(c.raw.at(-1)))||(neighbor(c.raw[0])&&node(c.raw.at(-1))));
    assert.equal(branches.length,2,'locate both boundaries between the two raster junctions');
    const sides=[];
    let writtenNode;
    for(const c of branches) {
        const forward=node(c.raw[0]),s=forward?c.segments[0]:c.segments.at(-1);
        assert.equal(s.type,'C');
        const controls=forward?[s.a,s.c1,s.c2,s.b]:[s.b,s.c2,s.c1,s.a];
        const matches=points=>points.every(([x,y],i)=>Number(x)===controls[i].x&&Number(y)===controls[i].y);
        for(const reverse of [false,true]) {
            const found=cubics.map(p=>reverse?p.slice().reverse():p).filter(matches);
            assert.equal(found.length,1,'locate the actual painted cubic in each traversal direction');
            const [origin,handle,second,end]=found[0].map(projection);
            assert.equal(handle,origin,'the written first tangent handle stays on the shared supporting line');
            if(writtenNode)assert.deepEqual(found[0][0],writtenNode,'all four traversals share the same written node');
            writtenNode=found[0][0];
            assert(end!==origin&&(second-origin)*(end-origin)>=0n,'the second handle stays on the endpoint side or its support');
            sides.push(end>origin?1:-1);
        }
    }
    // Positive Bernstein weights keep each open cubic on its strict side.
    assert.deepEqual(sides.sort(),[-1,-1,1,1]);
}
console.log(JSON.stringify({test:'public fitted junctions exclude their second crossing',seeds:[862,436,4444],passed:true}));
