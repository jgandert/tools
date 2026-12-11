'use strict';
// Each pair below has a known intersection or separation on the actual
// finite commands. Neither validator's polyline is the expectation oracle.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const core=fs.readFileSync(process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js'),'utf8');
const api=Function(core.replace('return {trace};','return {trace,rawSegments,flatten,reverse,validateIntersections,createIntersectionValidator,repairSpanCrossings,intersectionGeometry,endpointContactIsolated};').replace('return output;','output.graph=g;return output;')+'\nreturn createTracer();')();
const p=(x,y)=>({x:16+x,y:16+y}),origin=p(0,0),line=(a,b)=>({type:'L',a,b});
const cubic=(h,k,b)=>({type:'C',a:origin,c1:p(...h),c2:p(...k),b:p(...b)});
const byHeight=values=>cubic([1,values[0]],[2,values[1]],[3,values[2]]);
const cases=[];
function polynomialPair(name,r,h,e,kind,carrier,extent,reject) {
    // Equal x(t)=16+3t. Subtracting the carrier gives 3h t(t-r)
    // or 3h t((t-r)²+e). All coordinates are exact binary rationals.
    const curve=[carrier,carrier,0];
    const delta=kind==='cross'?[-h*r,h*(1-2*r),3*h*(1-r)]:
        [h*(r*r+e),2*h*(r*r+e)-2*h*r,3*h*((1-r)*(1-r)+e)];
    cases.push({name,pair:[carrier?byHeight(curve):line(origin,p(extent,0)),byHeight(delta.map((v,i)=>v+curve[i]))],reject});
}
for(const carrier of [0,2**-13]) {
    const type=carrier?'C/C':'L/C';
    polynomialPair(type+' transverse contact',.5,2**-13,0,'cross',carrier,6,true);
    polynomialPair(type+' contact near the legal join',2**-10,2**-10,0,'cross',carrier,6,true);
    polynomialPair(type+' interior double contact',3/8,2**-12,0,'touch',carrier,6,true);
    polynomialPair(type+' near miss with straddling controls',3/8,2**-12,2**-12,'touch',carrier,6,false);
}
polynomialPair('line ends before second root',.5,2**-13,0,'cross',0,1.25,false);
polynomialPair('line ends exactly at second root',.5,2**-13,0,'cross',0,1.5,true);
const e=2**-13;
// P=(3t,3E t²), Q=(3u+3u²,3E u²+6E u³): 3Qy-E Qx²=-9E u⁴.
// P=(3t,3E t³), Q=(3u+3u³,3E u³): 9Qy-E Qx³=-27E(3u⁵+3u⁷+u⁹).
cases.push({name:'same-tangent fourth-order separation',reject:false,pair:[
    cubic([1,0],[2,e],[3,3*e]),cubic([1,0],[3,e],[6,9*e])]},
{name:'same-tangent fifth-order separation',reject:false,pair:[
    cubic([1,0],[2,0],[3,3*e]),cubic([1,0],[2,0],[6,3*e])]});
function quarter(x,y) {
    return {type:'A',a:origin,b:p(x+y,y-x),cx:16+x,cy:16+y,rx:Math.hypot(x,y),ry:Math.hypot(x,y),
        angle:0,start:Math.atan2(-y,-x),delta:Math.PI/2,large:0,sweep:1};
}
// Pythagorean triple in units of 2^-18. The tilted circle meets y=0
// again at x=1/32. Two distinct circles centered on the y-axis are tangent.
const tilted=quarter(1/64,16-2**-18),tangent=quarter(0,16),large=quarter(0,1024);
cases.push({name:'line/circle crossing',pair:[line(origin,p(3,0)),tilted],reject:true},
    {name:'line/circle tangent only at origin',pair:[line(origin,p(3,0)),tangent],reject:false},
    {name:'circle/circle crossing',pair:[large,tilted],reject:true},
    {name:'distinct tangent circles',pair:[large,tangent],reject:false});
// Endpoint-defined circles through (32,32). Sampling uses the actual
// selected SVG center, even when its offset is irrational.
function endpointCircle(x,y,r,large=0,sweep=1,a={x:32,y:32}) {
    const b={x:a.x+x,y:a.y+y};
    const h=(large===sweep?-1:1)*Math.sqrt(Math.max(0,4*r*r/(x*x+y*y)-1))/2;
    const cx=a.x+x/2-y*h,cy=a.y+y/2+x*h;
    const start=Math.atan2(a.y-cy,a.x-cx),end=Math.atan2(b.y-cy,b.x-cx);
    const turn=2*Math.PI,delta=sweep?(end-start+turn)%turn:-((start-end+turn)%turn);
    return {type:'A',a,b,rx:r,ry:r,angle:0,large,sweep,cx,cy,start,delta};
}
const smallCircle=endpointCircle(12,8,16),scaledCircle=endpointCircle(768,512,1024);
const circleContacts=[
    // The centers and radii have ratio 64. Changing both flags keeps the
    // same center and takes the other route around the small circle.
    {name:'tangent circles with irrational centers',pair:[smallCircle,scaledCircle],reject:false},
    {name:'opposite outgoing sweeps on tangent circles',pair:[endpointCircle(12,8,16,1,0),scaledCircle],reject:false},
    {name:'coincident circles retrace the same arc',pair:[smallCircle,{...smallCircle}],reject:true},
    // The radical line through the origin is perpendicular to C2-C1.
    // Its other intersection has local x in (.019,.020) for the y edit,
    // (.034,.035) for the x edit, and (.00099,.00100) for the radius edit.
    {name:'near-homothety with a perturbed y endpoint',pair:[smallCircle,endpointCircle(768,513,1024)],reject:true},
    {name:'near-homothety with a perturbed x endpoint',pair:[smallCircle,endpointCircle(767,512,1024)],reject:true},
    {name:'near-homothety with a perturbed radius',pair:[smallCircle,endpointCircle(768,512,1024+1/16)],reject:true},
];
// With e just under a diameter, the centers are (a,-h) and (2a,2h)
// relative to the start. Their radical line points along (3h,-a), which
// has positive dot product with both centers and lies on both open sweeps.
const almostDiameter=32-2**-18;
circleContacts.push({name:'proportional radii and ends but different center choices',reject:true,
    pair:[endpointCircle(almostDiameter,0,16,1,1),endpointCircle(2*almostDiameter,0,32)]});
// Integer centers (3,4) and (192,256), although the first center
// requires the nondyadic half-angle cotangent 1/7. The two subtended
// angles differ. Opposite centers and equal radii give external tangency.
const reviewNode={x:1500,y:1500},atReview=(x,y,r,large=0,sweep=1)=>endpointCircle(x,y,r,large,sweep,reviewNode);
circleContacts.push(
    {name:'tangent circles with different angular extents',reject:false,pair:[atReview(7,7,5),atReview(512,256,320)]},
    {name:'externally tangent irrational centers with equal radii',reject:false,pair:[atReview(12,8,16),atReview(-12,-8,16,1,0)]},
    {name:'external irrational centers and opposite outgoing tangents',reject:false,pair:[atReview(12,8,16),atReview(-768,-512,1024,0,1)]},
    {name:'external irrational centers and unequal radii on the same tangent',reject:false,pair:[atReview(12,8,16),atReview(-48,-32,64,1,0)]},
    {name:'external rational centers with different angular extents',reject:false,pair:[atReview(7,7,5),atReview(-512,-256,320,1,0)]},
    {name:'radius correction against a rational-center arc',reject:false,pair:[atReview(6,8,5-2**-16),atReview(512,256,320)]},
    {name:'exact diameter against a rational-center arc',reject:false,pair:[atReview(6,8,5),atReview(512,256,320)]},
    {name:'coincident rational circles with different endpoints',reject:true,pair:[atReview(7,7,5),atReview(8,4,5)]},
    {name:'radius correction yields coincident supporting circles',reject:true,pair:[atReview(6,8,5-2**-16),atReview(8,4,5)]});
cases.push(...circleContacts);
const ellipseNode={x:600,y:600};
function endpointEllipse(x,y,rx,ry,degrees=0,large=0,sweep=1) {
    const a=ellipseNode,b={x:a.x+x,y:a.y+y},angle=degrees*Math.PI/180,co=Math.cos(angle),si=Math.sin(angle);
    const u=(co*x+si*y)/rx,v=(-si*x+co*y)/ry;
    const k=(large===sweep?-1:1)*Math.sqrt(Math.max(0,4/(u*u+v*v)-1));
    const cu=(u-v*k)/2,cv=(v+u*k)/2,cx=a.x+co*rx*cu-si*ry*cv,cy=a.y+si*rx*cu+co*ry*cv;
    const start=Math.atan2(-cv,-cu),end=Math.atan2(v-cv,u-cu),turn=2*Math.PI;
    const delta=sweep?(end-start+turn)%turn:-((start-end+turn)%turn);
    return {type:'A',a,b,rx,ry,angle,large,sweep,cx,cy,start,delta};
}
const quarterEllipse=(rx,ry)=>endpointEllipse(rx,ry,rx,ry);
const aligned=endpointEllipse(15,8,20,16),rotated=endpointEllipse(15,8,20,16,23);
const ellipseCases=[
    {name:'positive scaled ellipses',pair:[aligned,endpointEllipse(240,128,320,256)],reject:false},
    {name:'negative scaled ellipses',pair:[aligned,endpointEllipse(-120,-64,160,128,0,1,0)],reject:false},
    {name:'scaled ellipses at 23 degrees',pair:[rotated,endpointEllipse(240,128,320,256,23)],reject:false},
    {name:'scaled ellipses with swapped axes',pair:[aligned,endpointEllipse(240,128,256,320,90)],reject:false},
    {name:'coincident ellipse with overlapping sweep',pair:[rotated,{...rotated}],reject:true},
    {name:'scaled radius-corrected ellipses',pair:[endpointEllipse(16+2**-18,0,8,6),endpointEllipse(128+2**-15,0,64,48)],reject:false},
    // At height y each squared half-width is a²(2y/b-y²/b²).
    // Dividing the difference by y gives a linear function; these three
    // large sections enclose the complete smaller ellipse above the origin.
    {name:'nested ellipses with different aspects',pair:[quarterEllipse(8,16),quarterEllipse(128,160)],reject:false},
    {name:'ellipse inside circle',pair:[quarterEllipse(8,16),quarterEllipse(128,128)],reject:false},
    {name:'circle inside ellipse',pair:[quarterEllipse(12,12),quarterEllipse(128,160)],reject:false},
    // The small endpoint is at (24a/25,18b/25), giving a rational
    // but nondyadic half-angle cotangent 4/3. Its horizontal tangent
    // and the enclosing ellipse's normal can still be compared exactly.
    {name:'nested ellipses with a nondyadic cotangent',pair:[endpointEllipse(24,36,25,50),endpointEllipse(80,52,100,130)],reject:false},
    {name:'different ellipse shapes touch externally',pair:[quarterEllipse(8,16),endpointEllipse(128,-160,128,160,0,0,0)],reject:false},
    // At B=64 the order-y terms cancel and different order-y² terms
    // separate every positive height. Increasing B by 1/2048 produces
    // another contact at (0.05103045...,0.00032552...) relative to the join.
    {name:'fourth-order tangent ellipse terminals',pair:[quarterEllipse(8,16),quarterEllipse(16,64)],reject:false,terminalOnly:true},
    {name:'equal ellipse tangents with a second interior contact',pair:[quarterEllipse(8,16),quarterEllipse(16,64+1/2048)],reject:true},
    // Perturb exactly one emitted value. The radial order on two nearby
    // rays through the join reverses; the second local x is respectively
    // in (0.00010,0.00011), (0.00051,0.00053) and (0.00101,0.00103).
    {name:'nearby rotation crosses',pair:[rotated,endpointEllipse(240,128,320,256,23-1/128)],reject:true},
    {name:'nearby aspect crosses',pair:[rotated,endpointEllipse(240,128,320,256-1/128,23)],reject:true},
    {name:'nearby ellipse endpoint crosses',pair:[rotated,endpointEllipse(240,128+1/128,320,256,23)],reject:true},
    // The binary64 degree difference rounds to 90 although the rotations
    // differ from an exact axis swap. The second local x is about 1.56e-16.
    {name:'rounded quarter turn cannot prove equal axes',pair:[endpointEllipse(15,8,20,16,-(2**-50)),endpointEllipse(240,128,256,320,90)],reject:true},
    {name:'ellipse center choice changes near a diameter',pair:[endpointEllipse(almostDiameter,0,16,8,0,1,1),
        endpointEllipse(2*almostDiameter,0,32,16)],reject:true},
];
// The same-curvature terminal has a separate nonincident chord-proximity
// warning in the supplied graph validator at both precisions.
cases.push(...ellipseCases.filter(test=>!test.terminalOnly));
// The analytic metadata here describes a tangent circle, while the
// endpoint-defined path still describes the tilted one and crosses y=0.
cases.push({name:'endpoint arc disagrees with stored initial tangent',reject:true,pair:[
    line(origin,p(3,0)),{...tilted,cx:tangent.cx,cy:tangent.cy,start:tangent.start}]});
// The chord is longer than either input diameter. SVG scales the radii,
// putting the center at (0,2). At 45 degrees the quadratic form for a 2:1
// ellipse is proportional to 5x²-6xy+5y²+12x-20y. The ray y=155x/256
// has a second positive root; the ray y=x/2 has none.
const corrected={type:'A',a:origin,b:p(0,4),cx:16,cy:18,rx:1.5,ry:.75,angle:Math.PI/4,
    start:Math.atan2(-Math.SQRT2/.75,-Math.SQRT2/1.5),delta:Math.PI,sweep:1,large:0};
cases.push({name:'rotated endpoint ellipse with radius correction',reject:true,pair:[line(origin,p(3,3*155/256)),corrected]},
    {name:'ray outside a corrected rotated ellipse',reject:false,pair:[line(origin,p(3,1.5)),corrected]});
for(const slope of [2**-12,0]) {
    // On y=slope*x+x²/1024, x²+y²-32y changes sign inside
    // (1/256,1/64) for slope=2^-12 and is strictly positive when slope=0.
    const k=2**-10;
    cases.push({name:slope?'cubic/circle crossing':'cubic/circle tangent only at origin',reject:!!slope,
        pair:[tangent,byHeight([slope,2*slope+3*k,3*slope+9*k])]});
}
function chain(id,segments,tolerance,a={},b={},closed=false) {
    const flat=api.flatten(segments,tolerance);
    return {id,segments,flat,raw:flat,flatTolerance:tolerance,a,b,closed};
}
const graph=chains=>({w:2050,h:2050,chains});
const badIds=r=>[...r.bad].sort((a,b)=>a-b);
function assertModes(chains,reject,label) {
    const edits=new Map(chains.map(c=>[c.id,c])),expected=reject?chains.map(c=>c.id):[];
    const full=api.validateIntersections(graph(chains));
    const together=api.createIntersectionValidator(graph([])).validate(edits);
    const indexed=api.createIntersectionValidator(graph([chains[0]])).validate(new Map([[chains[1].id,chains[1]]]));
    for(const result of [full,together,indexed]) {
        assert.deepEqual(badIds(result),expected,label);
        assert.equal(result.checkedSegments,full.checkedSegments,label);
    }
}
function arcTerminal(segment,atStart,epsilon) {
    const s=atStart?segment:api.reverse(segment);
    const geometry=api.intersectionGeometry(chain(0,[s],epsilon));
    return atStart?geometry.starts.get(geometry.first):geometry.ends.get(geometry.last);
}
// A coincident chord or an unrelated distant warning could also reject a
// complete graph. Check the near-tangent endpoint decision in isolation.
for(const {name,pair,reject} of [...circleContacts,...ellipseCases])for(const epsilon of [.0125,.001]) {
    const [a,b]=pair.map(s=>arcTerminal(s,true,epsilon));
    assert.equal(api.endpointContactIsolated(a,b,false),!reject,name+' terminal portions at '+epsilon);
}
// Each row specifies a first chord/radius and an independently chosen
// second chord/radius before scaling. Their selected centers coincide.
// Multiplying the second chord by k and its radius by |k| gives exact
// inside/outside tangencies for both center signs and unequal extents.
// At k=1 the supporting circles coincide. Opposite sweeps separate their
// local open arcs, and equal sweeps overlap for an interval.
const circleFamilies=[
    [[12,8,16],[12,8,16]],               // irrational centers
    [[7,7,5],[8,4,5]],                   // integer centers, nonparallel chords
    [[-56,42,37],[-13,41,37]],           // nondyadic center (-176/5,57/5)
    [[6,8,5],[8,4,5]],                   // diameter on the first circle
    [[6,8,4.75],[8,4,5]],                // only the first radius is corrected
    [[2,4,2],[2,4,1.5]],                 // both corrected, effective radius sqrt(5)
];
let circleMatrix=0;
for(const [first,second] of circleFamilies)for(const k of [-64,-1.5,-1,-.5,.5,1,1.5,64]) {
    for(const leftSweep of [0,1])for(const rightSweep of [0,1])for(const eps of [.0125,.001]) {
        const [ax,ay,r]=first,[bx,by,s]=second;
        const a=arcTerminal(atReview(ax,ay,r,1-leftSweep,leftSweep),!!leftSweep,eps);
        const b=arcTerminal(atReview(k*bx,k*by,Math.abs(k)*s,1-rightSweep,rightSweep),!!rightSweep,eps);
        const clear=k!==1||leftSweep!==rightSweep;
        assert.equal(api.endpointContactIsolated(a,b,false),clear,'circle family '+[first,second,k,leftSweep,rightSweep,eps]);
        assert.equal(api.endpointContactIsolated(b,a,false),clear,'exchanging the two circle parameters');
        circleMatrix+=2;
    }
}
// A linear change of axes maps each family to circles. Scale +1 gives
// coincidence; other signed scales always give isolated tangency. The
// third family has an outward chord longer than the supplied diameter.
let ellipseMatrixCases=0;
for(const [x,y,rx,ry,degrees] of [[15,8,20,16,23],[-13,41,74,37,0],[16+2**-18,0,8,6,0]]) {
    for(const k of [-8,-1.5,-1,.5,1,1.5,16])for(const u of [0,1])for(const v of [0,1])for(const eps of [.0125,.001]) {
        const a=arcTerminal(endpointEllipse(x,y,rx,ry,degrees,1-u,u),!!u,eps);
        const b=arcTerminal(endpointEllipse(k*x,k*y,Math.abs(k)*rx,Math.abs(k)*ry,degrees,1-v,v),!!v,eps);
        const clear=k!==1||u!==v;
        assert.equal(api.endpointContactIsolated(a,b,false),clear,'ellipse scaling '+[k,u,v,eps]);
        assert.equal(api.endpointContactIsolated(b,a,false),clear,'exchanging the two ellipse parameters');
        ellipseMatrixCases+=2;
    }
}
let pairRuns=0;
for(const {name,pair,reject} of cases)for(const epsilon of [.0125,.001]) {
    for(const swapped of [false,true])for(const mask of [0,1,2,3]) {
        const shared={},ordered=swapped?pair.slice().reverse():pair;
        const chains=ordered.map((s,id)=>mask&(1<<id)?chain(id,[api.reverse(s)],epsilon,{},shared):chain(id,[s],epsilon,shared,{}));
        assertModes(chains,reject,name+' order '+swapped+' winding '+mask+' epsilon '+epsilon);pairRuns++;
    }
    const joined=chain(0,[api.reverse(pair[0]),pair[1]],epsilon);
    assert.deepEqual(badIds(api.validateIntersections(graph([joined]))),reject?[0]:[],name+' internal join');
    // A straight connector between the distant ends adds another independent
    // edge; in these polynomial controls it meets neither open branch.
    if(pair.every(s=>s.type!=='A')) {
        const loop=chain(0,[pair[0],line(pair[0].b,pair[1].b),api.reverse(pair[1])],epsilon,{},{},true);
        assert.deepEqual(badIds(api.validateIntersections(graph([loop]))),reject?[0]:[],name+' closed seam');
    }
}
for(const eps of [.0125,.001]) {
    const a={},b={},end=p(3,0),bend=h=>({type:'C',a:origin,c1:p(1,h),c2:p(2,h),b:end});
    // Each shallow cubic flattens to the very same chord. Both graph nodes
    // authorize contacts; the positive and negative interiors are disjoint.
    const up=chain(0,[bend(2**-13)],eps,a,b),down=chain(1,[bend(-(2**-13))],eps,a,b);
    assertModes([up,down],false,'two authorized ends');
    assertModes([up,{...down,b:{}}],true,'coincident far ends belong to different nodes');
    assertModes([up,{...up,id:1}],true,'distinct occurrences sharing both arrays retrace an interval');
    const persistent=api.createIntersectionValidator(graph([up]));
    const moved=chain(0,[bend(2**-12)],eps,a,b);
    assert.deepEqual(badIds(persistent.validate(new Map([[0,moved]]))),[]);
    persistent.commit(new Map([[0,moved]]));
    assert.deepEqual(badIds(persistent.validate(new Map([[1,{...moved,id:1}]]))),[0,1]);
    assert.deepEqual(badIds(persistent.validate(new Map([[1,down]]))),[],'failed proposal did not alter committed geometry');

    const revisit=chain(0,[line(origin,p(4,0)),line(p(4,0),p(4,4)),line(p(4,4),origin),line(origin,p(-2,1))],eps,a,{});
    const arm=chain(1,[line(origin,p(0,-4))],eps,a,{});
    assertModes([revisit,arm],true,'interior coordinate revisit lacks graph incidence');

    const mixed=chain(0,[cubic([1,1],[2,1],[3,0]),line(p(3,0),p(5,0))],eps,{},a);
    const adjacent=chain(1,[line(p(5,0),p(8,0))],eps,a,{});
    assertModes([mixed,adjacent],false,'straight end of a mixed curved path');

    const hidden=chain(0,[cubic([2**-15,0],[0,2**-15],[0,0])],eps,a,a,true);
    assert.deepEqual(badIds(api.validateIntersections(graph([hidden]))),[0],'nonconstant curve hidden in a zero chord');
    const constant=chain(0,[line(origin,origin),line(origin,p(1,0))],eps,a,{});
    assertModes([constant,arm],false,'a zero line preceding a genuine endpoint');
}
// The true source samples turn above the line. The injected cubic crosses
// it below the normal flattening budget. Span repair can use these local
// sample intervals without waiting for a later whole-chain graph retry.
const folded=cases[0].pair,inside=p(1.5,.015625),tail=line(folded[1].b,p(4,2));
const spans=[api.reverse(folded[0]),folded[1],tail];
const repaired=api.repairSpanCrossings([folded[0].b,p(4,0),origin,inside,folded[1].b,tail.b],spans,.25);
assert(!repaired.includes(folded[1]),'repair the implicated fitted command');
assert(repaired.includes(tail),'retain the remote source span');
// A real three-face graph, with only the trial fit substituted. The
// nonzero root of its outgoing cubic's y(t)-8 is t=1/2, x=9.5.
const width=24,height=16,data=new Uint8ClampedArray(width*height*4),paint=[[245,236,231],[8,120,200],[229,56,48]];
for(let y=0;y<height;y++)for(let x=0;x<width;x++) {
    const color=y<8?0:x>=8&&y<8+Math.ceil((x-7)*6/16)?1:2;
    data.set([...paint[color],255],4*(x+y*width));
}
const source=api.trace({width,height,data},{colors:3,noise:0,minArea:0,smoothJunctions:false}).graph;
const at=(q,x,y)=>q.x===x&&q.y===y;
const armTo=y=>source.chains.find(c=>(at(c.a,8,8)&&at(c.b,24,y))||(at(c.b,8,8)&&at(c.a,24,y)));
const horizontal=armTo(8),target=armTo(14),end={x:11,y:8+9/512};
const proposed=[{type:'C',a:{x:8,y:8},c1:{x:9,y:8-3/512},c2:{x:10,y:8},b:end},line(end,{x:24,y:14})];
for(const epsilon of [.0125,.001])for(const mask of [0,1,2,3])for(const reversed of [false,true]) {
    const make=(c,segments,flip)=>chain(c.id,flip?segments.slice().reverse().map(api.reverse):segments,epsilon,
        flip?c.b:c.a,flip?c.a:c.b,c.closed);
    const flip=c=>(c===target&&!!(mask&1))||(c===horizontal&&!!(mask&2));
    const accepted=source.chains.map(c=>make(c,api.rawSegments(c.raw),flip(c)));
    if(reversed)accepted.reverse();
    const trial=make(target,at(target.a,8,8)?proposed:proposed.slice().reverse().map(api.reverse),flip(target));
    const candidate=accepted.map(c=>c.id===trial.id?trial:c),g={w:width,h:height,chains:accepted};
    const complete=api.validateIntersections({...g,chains:candidate}),expected=badIds(complete);
    assert(expected.includes(target.id)&&expected.includes(horizontal.id),'both arms of the exact second crossing');
    const index=api.createIntersectionValidator(g),unchanged=accepted.find(c=>c.id===horizontal.id);
    for(const edits of [new Map([[trial.id,trial]]),new Map([[unchanged.id,unchanged],[trial.id,trial]])])
        assert.deepEqual(badIds(index.validate(edits)),expected,'replacement/index and replacement/replacement must agree');
}
console.log(JSON.stringify({test:'true curve contacts at authorized endpoints',passed:true,pairs:cases.length,orderedPrecisionRuns:pairRuns,circleMatrix,ellipseMatrix:ellipseMatrixCases}));
