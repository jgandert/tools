// Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0
/* Dependency-free, topology-aware flat-color raster vectorizer.
 * createTracer() is self-contained so it can also run inside a Blob Worker.
 * Coordinates/tolerances use WORKING raster pixels, not the original image size.
 */
function createTracer() {
  'use strict';
  const TAU = 2 * Math.PI, EPS = 1e-8;
  const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
  const typedArrayKind = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag).get;
  const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length').get;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const sq = v => v * v;
  const dist2 = (a, b) => sq(a.x - b.x) + sq(a.y - b.y);
  const dist = (a, b) => Math.sqrt(dist2(a, b));
  const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const equalCoordinates = (a,b) => a.x===b.x&&a.y===b.y;
  const same = (a, b) => dist2(a, b) < 1e-16;
  // Snap fitted points to a common binary lattice.
  const snap = x => Math.round(x * 65536) / 65536;
  const point = (x, y) => ({x: snap(x), y: snap(y)});
  function fmt(x) {
    if(Number.isInteger(x)||!Number.isSafeInteger(x*65536))return String(x);
    // A fractional value with a safe integer lattice index needs at most 16
    // decimal places. Keep endpoints and tangent handles on their supporting line.
    return x.toFixed(16).replace(/0+$/,'');
  }
  const xy = p => `${fmt(p.x)} ${fmt(p.y)}`;
  const area = p => { let a = 0; for (let i = 0; i < p.length - 1; i++) a += p[i].x*p[i+1].y - p[i+1].x*p[i].y; return a / 2; };
  const line = (a, b) => ({type: 'L', a, b});
  const reverse = s => s.type === 'L' ? line(s.b, s.a) : s.type === 'C' ?
    {type: 'C', a: s.b, c1: s.c2, c2: s.c1, b: s.a} :
    {...s, a: s.b, b: s.a, sweep: 1 - s.sweep, start: s.start + s.delta, delta: -s.delta};
  function segmentDistance(p,a,b,projection=null) {
    const dx=b.x-a.x,dy=b.y-a.y,den=dx*dx+dy*dy;
    const t=den?clamp(((p.x-a.x)*dx+(p.y-a.y)*dy)/den,0,1):0;
    // Returning b exactly also keeps this projection inside its segment bounds.
    const x=t===1?b.x:a.x+t*dx,y=t===1?b.y:a.y+t*dy;
    if(projection){projection.q.x=x;projection.q.y=y;projection.t=t;}
    return Math.sqrt(sq(p.x-x)+sq(p.y-y));
  }
  function project(p,a,b) {
    const result={q:{}};result.d=segmentDistance(p,a,b,result);return result;
  }
  function solve(A, b) {
    const n=b.length, m=A.map((r,i)=>[...r,b[i]]);
    for(let j=0;j<n;j++) {
      let k=j; for(let i=j+1;i<n;i++) if(Math.abs(m[i][j])>Math.abs(m[k][j])) k=i;
      if(Math.abs(m[k][j])<1e-12) return null;
      [m[j],m[k]]=[m[k],m[j]];
      const z=m[j][j]; for(let c=j;c<=n;c++) m[j][c]/=z;
      for(let i=0;i<n;i++) if(i!==j) { const f=m[i][j]; for(let c=j;c<=n;c++) m[i][c]-=f*m[j][c]; }
    }
    return m.map(r=>r[n]);
  }
  function normalEquations(n) {
    const A=Array.from({length:n},()=>Array(n).fill(0)), b=Array(n).fill(0);
    return {
      add(row,value) {
        for(let i=0;i<n;i++) {
          b[i]+=row[i]*value;
          for(let j=0;j<n;j++)A[i][j]+=row[i]*row[j];
        }
      },
      solution:()=>solve(A,b)
    };
  }
  function leastSquares(rows,values,n) {
    const equations=normalEquations(n);
    for(let i=0;i<rows.length;i++)equations.add(rows[i],values[i]);
    return equations.solution();
  }
  const linear = Float64Array.from({length:256},(_,i)=>i/255<=.04045 ? i/255/12.92 : ((i/255+.055)/1.055)**2.4);
  function lab(r,g,b) {
    r=linear[r];g=linear[g];b=linear[b];
    const l=Math.cbrt(.4122214708*r+.5363325363*g+.0514459929*b);
    const m=Math.cbrt(.2119034982*r+.6806995451*g+.1073969566*b);
    const s=Math.cbrt(.0883024619*r+.2817188376*g+.6299787005*b);
    return [.2104542553*l+.793617785*m-.0040720468*s,
      1.9779984951*l-2.428592205*m+.4505937099*s,
      .0259040371*l+.7827717662*m-.808675766*s];
  }
  const cd = (a,b) => sq(a[0]-b[0])+sq(a[1]-b[1])+sq(a[2]-b[2]);
  const hex = rgb => '#'+rgb.map(v=>clamp(Math.round(v),0,255).toString(16).padStart(2,'0')).join('');
  const normalizePaint = rgb => {
    if(rgb.every(value=>value<=3))rgb.fill(0);
    if(rgb.every(value=>value>=252))rgb.fill(255);
    return rgb;
  };

  function prepare(data,w,h,noise) {
    const n=w*h, rgb=new Uint8Array(n*3), opaque=new Uint8Array(n), alpha=new Uint8Array(n);
    for(let p=0;p<n;p++) { alpha[p]=data[4*p+3];opaque[p]=alpha[p]>=128?1:0; for(let c=0;c<3;c++) rgb[3*p+c]=data[4*p+c]; }
    const sigma=6*noise*noise;
    // A positive finite noise value can still square to zero. Equal neighbors
    // would otherwise receive a NaN weight and silently turn their paint black.
    if(sigma===0) return {rgb,opaque,alpha};
    // A range-gated local average, not a spatial blur across contrasting fills.
    const out=new Uint8Array(rgb);
    // Squared byte distances are integers, and accepted weights are positive.
    // Lazily cache only observed distances when the available neighborhood
    // work can amortize the table, including at the largest noise setting.
    const rangeWeights=n>=64&&sigma*4<=8*n?new Float64Array(Math.min(195075,Math.floor(sigma*4))+1):null;
    for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
      const p=y*w+x,i=p*3; if(!opaque[p]) continue;
      let sr=rgb[i],sg=rgb[i+1],sb=rgb[i+2],sw=1;
      for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++) {
        if((!dx&&!dy)||x+dx<0||x+dx>=w||y+dy<0||y+dy>=h) continue;
        const q=p+dy*w+dx,j=q*3; if(!opaque[q]) continue;
        const d=sq(rgb[j]-rgb[i])+sq(rgb[j+1]-rgb[i+1])+sq(rgb[j+2]-rgb[i+2]);
        if(d>sigma*4) continue;
        const rangeWeight=rangeWeights?(rangeWeights[d]||(rangeWeights[d]=Math.exp(-d/sigma))):Math.exp(-d/sigma);
        const wt=rangeWeight*(dx&&dy?.5:.75);
        sr+=wt*rgb[j];sg+=wt*rgb[j+1];sb+=wt*rgb[j+2];sw+=wt;
      }
      out[i]=Math.round(sr/sw);out[i+1]=Math.round(sg/sw);out[i+2]=Math.round(sb/sw);
    }
    return {rgb:out,opaque,alpha};
  }
  function quantize(rgb,opaque,w,h,kWanted,noise,preserveDetails,alpha=null,sourceData=null) {
    const n=w*h, bins=new Map();
    // Prefer flat interior samples. Edge mixtures should not become extra paints.
    // Auto needs stricter flat-core evidence; explicit counts admit more of
    // the tiny or low-contrast paints before applying the requested count.
    const threshold=kWanted?Math.max(18,noise*2.2):Math.max(8,Math.min(16,noise*1.2));
    function sampleWeight(p) {
      const i=p*3,x=p%w,y=Math.floor(p/w); let variation=0;
      for(const [dx,dy] of [[-2,0],[2,0],[0,-2],[0,2]]) {
        if(x+dx<0||x+dx>=w||y+dy<0||y+dy>=h) continue;
        const q=p+dy*w+dx; if(!opaque[q]) { variation=255;continue; }
        const j=q*3; variation=Math.max(variation,Math.abs(rgb[i]-rgb[j]),Math.abs(rgb[i+1]-rgb[j+1]),Math.abs(rgb[i+2]-rgb[j+2]));
      }
      return variation<=threshold?1:(kWanted?.015:.005);
    }
    for(let p=0;p<n;p++) if(opaque[p]) {
      const i=p*3,wt=sampleWeight(p);
      const key=(rgb[i]>>3)*1024+(rgb[i+1]>>3)*32+(rgb[i+2]>>3);
      let b=bins.get(key); if(!b) {b={w:0,s:[0,0,0],localMean:kWanted?[0,0,0]:null,spread:0};bins.set(key,b);}
      b.w+=wt;for(let c=0;c<3;c++) b.s[c]+=wt*rgb[i+c];
      if(kWanted) {
        // Weighted Welford updates keep a tiny explicit paint's variance
        // without subtracting large moments, even in a four-million-pixel bin.
        const fraction=wt/b.w;
        for(let c=0;c<3;c++) {
          const offset=rgb[i+c]&7,delta=offset-b.localMean[c];
          b.localMean[c]+=fraction*delta;
          b.spread+=wt*delta*(offset-b.localMean[c]);
        }
      }
    }
    if(!bins.size) return {palette:[],labels:new Int16Array(n).fill(-1),sourceCoverageVerified:false};
    if(kWanted) {
      // Refine only the strongest varying buckets. Each contains at most 512
      // exact RGB values, so 64 requested paints add at most 32,768 samples.
      const varying=[...bins.values()];
      varying.sort((a,b)=>b.spread-a.spread);
      const refined=varying.slice(0,kWanted).filter(({spread})=>spread>.001);
      for(const b of refined)b.fine=new Map();
      if(refined.length)for(let p=0;p<n;p++)if(opaque[p]) {
        const i=p*3,key=(rgb[i]>>3)*1024+(rgb[i+1]>>3)*32+(rgb[i+2]>>3),fine=bins.get(key).fine;
        if(!fine)continue;
        const exact=rgb[i]*65536+rgb[i+1]*256+rgb[i+2],wt=sampleWeight(p);
        let b=fine.get(exact);if(!b){b={w:0,s:[0,0,0]};fine.set(exact,b);}
        b.w+=wt;for(let c=0;c<3;c++)b.s[c]+=wt*rgb[i+c];
      }
    }
    const samples=[...bins.values()].flatMap(b=>b.fine?[...b.fine.values()]:[b]).map(b=>{const rgb=b.s.map(x=>Math.round(x/b.w));return {w:b.w,rgb,v:lab(...rgb),err:0};});
    samples.sort((a,b)=>b.w-a.w);
    const total=samples.reduce((s,b)=>s+b.w,0), maxK=Math.min(kWanted||16,samples.length);
    let centers=[samples[0].v.slice()], best=null;
    for(let k=1;k<=maxK;k++) {
      for(let it=0;it<18;it++) {
        const sums=centers.map(()=>[0,0,0,0]);let movement=0;
        for(const s of samples) {
          let j=0,d=Infinity;for(let c=0;c<centers.length;c++) {const e=cd(s.v,centers[c]);if(e<d){d=e;j=c;}}
          const t=sums[j];t[3]+=s.w;for(let c=0;c<3;c++)t[c]+=s.w*s.v[c];
        }
        centers=centers.map((c,j)=>{
          if(!sums[j][3])return c;const v=sums[j].slice(0,3).map(t=>t/sums[j][3]);movement+=cd(c,v);return v;
        });
        if(movement<1e-10)break;
      }
      let error=0;const mass=centers.map(()=>0);
      for(const s of samples) {let j=0,d=Infinity;for(let c=0;c<centers.length;c++){const e=cd(s.v,centers[c]);if(e<d){d=e;j=c;}}
        s.err=d;error+=s.w*d;mass[j]+=s.w;}
      // Explicit model-size penalty, deliberately conservative about tiny accents.
      const objective=error+total*.000055*k+mass.reduce((v,m)=>v+(m<total*.0008?total*.0001:0),0);
      if(!best||objective<best.score||kWanted) best={centers:centers.map(c=>c.slice()),score:objective};
      if(k===maxK)break;
      let seed=null,score=-1;
      for(const s of samples){const v=s.err*Math.sqrt(s.w);if(v>score){score=v;seed=s.v;}}
      if(score<1e-12)break;
      centers.push(seed.slice());
    }
    centers=best.centers;
    // Robust channel medians of inlier interiors resist JPEG halos and ringing.
    const hist=centers.map(()=>Array.from({length:3},()=>new Float64Array(256))), weights=centers.map(()=>0);
    for(const s of samples) {
      let j=0,d=Infinity;for(let c=0;c<centers.length;c++){const e=cd(s.v,centers[c]);if(e<d){d=e;j=c;}}
      if(d>.0036)continue;weights[j]+=s.w;for(let c=0;c<3;c++)hist[j][c][s.rgb[c]]+=s.w;
    }
    const palette=centers.map((v,j)=>{
      const rgb=hist[j].map(arr=>{let acc=0;for(let i=0;i<256;i++){acc+=arr[i];if(acc>=weights[j]/2)return i;}return 0;});
      if(!weights[j]) {let s=samples.reduce((a,b)=>cd(a.v,v)<cd(b.v,v)?a:b);rgb.splice(0,3,...s.rgb);}
      normalizePaint(rgb);
      return {rgb,lab:lab(...rgb),hex:hex(rgb)};
    });
    // Merge numerically identical paints, even if an excessive count was requested.
    for(let i=palette.length-1;i>=0;i--)if(palette.findIndex(p=>p.hex===palette[i].hex)!==i)palette.splice(i,1);
    // A small paint or a one-pixel outline may have no 5-by-5 flat core.
    // Recover coherent local evidence separately, rather than lowering the
    // global color-count penalty and promoting every JPEG fringe to a paint.
    const sourceAliases=[];
    let recoveredPaints=preserveDetails?recoverDetailPaints(rgb,opaque,w,h,palette,noise,!kWanted,alpha,sourceData,sourceAliases):0;
    // Repeated source colors can support one coverage triangle under a bounded
    // aggregate RGB residual. Admission does not prove per-channel roundability.
    // The model supplies ownership and mixture records; its flag also selects
    // original RGB for boundary projection fallbacks, even with positive noise.
    // Ineligible sources retain spatial decoding; two-paint requests stay capped.
    const coverageModel=preserveDetails&&(!kWanted||kWanted===3)&&palette.length<=3?
      sourceCoverageModel(rgb,alpha,sourceData,w,h,palette):null;
    if(coverageModel) {
      recoveredPaints+=Math.max(0,coverageModel.palette.length-palette.length);
      palette.splice(0,palette.length,...coverageModel.palette);
      sourceAliases.length=0;
    }
    const labels=new Int16Array(n).fill(-1);
    let previousRGB=-1,previousLabel=-1;
    for(let p=0;p<n;p++)if(opaque[p]) {
      const key=rgb[3*p]*65536+rgb[3*p+1]*256+rgb[3*p+2];
      if(key===previousRGB){labels[p]=previousLabel;continue;}
      const v=lab(rgb[3*p],rgb[3*p+1],rgb[3*p+2]);
      let d=Infinity,j=0;for(let c=0;c<palette.length;c++){const e=cd(v,palette[c].lab);if(e<d){d=e;j=c;}}
      labels[p]=j;
      previousRGB=key;previousLabel=j;
    }
    // Perceptual nearest paint is NOT a valid antialias decoder. A black/white
    // mixture can be closer to blue in Oklab than to either endpoint. Resolve
    // uncertain pixels using only paints supported by nearby confident pixels.
    const correction=resolveMixtures(rgb,opaque,labels,palette,w,h,noise,coverageModel);
    const folded=foldSourceAliases(rgb,labels,palette,correction,sourceAliases,w);
    recoveredPaints-=folded.removed;
    return {palette:folded.palette,labels,recoveredPaints,sourceCoverageVerified:!!coverageModel,...correction};
  }
  function sourceCoverageModel(rgb,alpha,sourceData,w,h,palette) {
    const data=sourceData||rgb,stride=sourceData?4:3,n=w*h,observations=new Map();
    const keyAt=p=>data[p*stride]*65536+data[p*stride+1]*256+data[p*stride+2];
    for(let p=0;p<n;p++) {
      if((sourceData?data[p*4+3]:alpha?.[p])!==255)return null;
      const key=keyAt(p);
      let sample=observations.get(key);
      if(sample)sample.count++;
      else {
        // Bound discovery work independently of the working image size. A
        // photograph with many source colors is not an exact coverage model.
        if(observations.size===4096)return null;
        observations.set(key,{key,count:1,rgb:[key>>16,(key>>8)&255,key&255]});
      }
    }
    const candidates=[...observations.values()].filter(sample=>sample.count>=16).sort((a,b)=>b.count-a.count).slice(0,12);
    if(candidates.length<3)return null;
    // Flat 2x2 source patches are paint evidence, even when their colors lie
    // inside another paint triangle. Never reinterpret a fourth accent as AA.
    const paintEvidence=new Set();
    // Three observed colors are already the three candidate paints.
    if(observations.size>3)for(let y=0;y<h-1;y++)for(let x=0;x<w-1;x++) {
      const p=y*w+x,key=keyAt(p);
      if(paintEvidence.has(key))continue;
      if(keyAt(p+1)===key&&keyAt(p+w)===key&&keyAt(p+w+1)===key)paintEvidence.add(key);
      if(paintEvidence.size>3)return null;
    }
    // A one-pixel mark has no square core. Three repeated source pixels with
    // the same paint on both parallel flanks still identify an isolated mark;
    // an ordinary antialiased boundary has different paints on its two sides.
    const directions=[[1,0],[0,1],[1,1],[1,-1]];
    if(observations.size>3)for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++) {
      const p=y*w+x,key=keyAt(p);
      if(paintEvidence.has(key)||observations.get(key).count<3)continue;
      for(const [dx,dy] of directions) {
        const reach=Math.abs(dx)+Math.abs(dy);
        if(x<reach||y<reach||x+reach>=w||y+reach>=h)continue;
        const along=dy*w+dx,across=dx*w-dy;
        if(keyAt(p-along)!==key||keyAt(p+along)!==key)continue;
        const flank=keyAt(p+across);
        if(flank===key)continue;
        let isolated=true;
        for(let offset=-1;offset<=1;offset++) {
          if(keyAt(p+offset*along-across)!==flank||keyAt(p+offset*along+across)!==flank){isolated=false;break;}
        }
        if(!isolated)continue;
        paintEvidence.add(key);
        if(paintEvidence.size>3)return null;
        break;
      }
    }
    // Squared RGB error from rounding three independent channels is at most
    // 3 * (1/2)^2. This is a source-format bound, not a noise tolerance.
    // It is necessary, but not sufficient, for a channel-rounding witness.
    const roundingError=.750001;
    for(let i=0;i<candidates.length;i++)for(let j=i+1;j<candidates.length;j++)for(let k=j+1;k<candidates.length;k++) {
      const paints=[candidates[i],candidates[j],candidates[k]];
      if([...paintEvidence].some(key=>!paints.some(paint=>paint.key===key)))continue;
      const [A,B,C]=paints.map(paint=>paint.rgb),u=B.map((v,c)=>v-A[c]),v=C.map((value,c)=>value-A[c]);
      const dot=(a,b)=>a.reduce((sum,value,c)=>sum+value*b[c],0);
      const uu=dot(u,u),vv=dot(v,v),uv=dot(u,v),det=uu*vv-uv*uv;
      const longest=Math.max(uu,vv,B.reduce((sum,value,c)=>sum+sq(value-C[c]),0));
      // The shortest altitude bounds how much channel rounding can perturb
      // coverage. Nearly collinear paints cannot determine three weights.
      if(det<longest*16)continue;
      const pairs=[[0,1],[0,2],[1,2]].map(([a,b])=>{
        const start=paints[a].rgb,direction=paints[b].rgb.map((value,c)=>value-start[c]);
        return {a,b,start,direction,den:dot(direction,direction)};
      });
      const coverages=new Map();let valid=true;
      for(const sample of observations.values()) {
        let best=null;
        for(const pair of pairs) {
          const {a,b,start,direction,den}=pair;
          const t=clamp(sample.rgb.reduce((sum,value,c)=>sum+(value-start[c])*direction[c],0)/den,0,1);
          const residual=sample.rgb.reduce((sum,value,c)=>sum+sq(value-start[c]-t*direction[c]),0);
          if(!best||residual<best.residual) {
            const weights=[0,0,0];weights[a]=1-t;weights[b]=t;best={weights,residual};
          }
        }
        // Prefer a source-consistent pair. Otherwise rounding along a genuine
        // two-paint edge can manufacture a tiny third-paint weight.
        if(best.residual>roundingError) {
          const q=sample.rgb.map((value,c)=>value-A[c]),qu=dot(q,u),qv=dot(q,v);
          const b=(qu*vv-qv*uv)/det,c=(qv*uu-qu*uv)/det,a=1-b-c;
          if(a>=0&&b>=0&&c>=0) {
            const residual=q.reduce((sum,value,j)=>sum+sq(value-b*u[j]-c*v[j]),0);
            if(residual<best.residual)best={weights:[a,b,c],residual};
          }
        }
        if(best.residual>roundingError){valid=false;break;}
        coverages.set(sample.key,best);
      }
      if(!valid)continue;
      // Retain existing palette order where possible; replacing an unsupported
      // antialias center must not needlessly reorder already recovered paints.
      const order=[...new Set(palette.map(paint=>paints.findIndex(candidate=>candidate.rgb.every((value,c)=>value===paint.rgb[c]))).filter(index=>index>=0))];
      for(let color=0;color<3;color++)if(!order.includes(color))order.push(color);
      const ordered=order.map(index=>{const rgb=paints[index].rgb;return {rgb,lab:lab(...rgb),hex:hex(rgb)};});
      for(const fit of coverages.values()) {
        fit.weights=order.map(index=>fit.weights[index]);
        fit.winner=fit.weights.indexOf(Math.max(...fit.weights));
        fit.paints=fit.weights.map((weight,color)=>({color,weight})).filter(paint=>paint.weight>1e-6);
      }
      return {palette:ordered,coverages,keyAt};
    }
    return null;
  }
  function recoverDetailPaints(rgb,opaque,w,h,palette,noise,allowNew=true,alpha=null,sourceData=null,sourceAliases=[]) {
    const startingPaints=palette.length,sourceEstimates=[];
    const bins=new Map(),gate=Math.max(4,Math.min(14,noise*.8)),minSeparation=.0008;
    const nearPaint=Math.max(7,Math.min(16,noise*1.2));
    const similar=(p,q)=>opaque[q]&&Math.max(Math.abs(rgb[p*3]-rgb[q*3]),Math.abs(rgb[p*3+1]-rgb[q*3+1]),Math.abs(rgb[p*3+2]-rgb[q*3+2]))<=gate;
    for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++) {
      const p=y*w+x;if(!opaque[p])continue;
      const horizontal=similar(p,p-1)&&similar(p,p+1),vertical=similar(p,p-w)&&similar(p,p+w);
      const diagonal=similar(p,p-w-1)&&similar(p,p+w+1),other=similar(p,p-w+1)&&similar(p,p+w-1);
      if(!horizontal&&!vertical&&!diagonal&&!other)continue;
      const core=horizontal&&vertical&&diagonal&&other;
      const r=rgb[p*3],g=rgb[p*3+1],b=rgb[p*3+2],key=(r>>3)*1024+(g>>3)*32+(b>>3);
      let bin=bins.get(key);
      if(!bin) {
        bin={count:0,core:0,footprintSupport:0,alphaSupport:0,s:[0,0,0]};
        bins.set(key,bin);
      }
      if(allowNew&&bin.footprintSupport<6) {
        let interior=true;
        let isolated=true;
        for(let dy=-3;dy<=3;dy++) {
          for(let dx=-3;dx<=3;dx++) {
            if(x+dx<0||x+dx>=w||y+dy<0||y+dy>=h||!opaque[p+dy*w+dx])interior=false;
            else if(!similar(p,p+dy*w+dx))isolated=false;
            if(!interior&&!isolated)break;
          }
          if(!interior&&!isolated)break;
        }
        if(interior||isolated)bin.footprintSupport++;
      }
      if(allowNew&&sourceData) {
        bin.sourceSum||=[0,0,0];
        bin.sourceCoreSum||=[0,0,0];
        for(let c=0;c<3;c++) {
          bin.sourceSum[c]+=sourceData[p*4+c];
          if(core)bin.sourceCoreSum[c]+=sourceData[p*4+c];
        }
      }
      bin.count++;
      bin.core+=core?1:0;
      bin.s[0]+=r;
      bin.s[1]+=g;
      bin.s[2]+=b;
    }
    // Real silhouette strokes also supply their paint through the alpha ramp.
    // An opaque matte fringe lacks that independent evidence. Very low alpha
    // has unstable unpremultiplied RGB and is deliberately excluded.
    if(allowNew&&alpha)for(let p=0;p<opaque.length;p++)if(!opaque[p]&&alpha[p]>=32) {
      const key=(rgb[p*3]>>3)*1024+(rgb[p*3+1]>>3)*32+(rgb[p*3+2]>>3);
      const bin=bins.get(key);
      if(bin)bin.alphaSupport++;
    }
    let recovered=0;
    const candidates=[...bins.values()].filter(b=>b.core>=1&&b.count>=6||b.count>=18).sort((a,b)=>(b.core*4+b.count)-(a.core*4+a.count));
    // Modal directional samples also improve an already discovered stroke
    // paint: averaging many partially covered outline pixels makes it too light.
    const modes=palette.map(()=>null);
    const paintBins=new Set(),sharedPaintBins=new Set();
    if(!allowNew)for(const {rgb} of palette) {
      const key=(rgb[0]>>3)*1024+(rgb[1]>>3)*32+(rgb[2]>>3);
      if(paintBins.has(key))sharedPaintBins.add(key);
      paintBins.add(key);
    }
    const protectedPaints=palette.map(({rgb})=>sharedPaintBins.has((rgb[0]>>3)*1024+(rgb[1]>>3)*32+(rgb[2]>>3)));
    for(const bin of candidates) {
      // Compare canonical inferred colors, so a near-black/white mode cannot
      // claim a distinct neighboring paint before snapping to an endpoint.
      const rgb=normalizePaint(bin.s.map(v=>Math.round(v/bin.count))),v=lab(...rgb);let best=Infinity,id=-1;
      // A coarse modal average cannot replace either of two distinct paints
      // that an explicit count has already separated inside that bucket.
      const key=(rgb[0]>>3)*1024+(rgb[1]>>3)*32+(rgb[2]>>3);
      if(sharedPaintBins.has(key))continue;
      for(let j=0;j<palette.length;j++){const d=cd(v,palette[j].lab);if(d<best){best=d;id=j;}}
      // A fringe in another bucket must not overwrite a separated target either.
      if(id<0||best>.0081||protectedPaints[id])continue;
      const score=bin.core*2+bin.count;
      if(!modes[id]||score>modes[id].score)modes[id]={rgb,score};
    }
    for(let i=0;i<palette.length;i++)if(modes[i]) {
      const rgb=modes[i].rgb;
      palette[i]={rgb,lab:lab(...rgb),hex:hex(rgb)};
    }
    if(!allowNew)return 0;
    // A small true paint core outranks a longer coreless JPEG color fringe.
    for(const bin of [...candidates].sort((a,b)=>!!b.core-!!a.core||(b.core*4+b.count)-(a.core*4+a.count))) {
      if(palette.length>=32)break;
      // Directional plateaus at a transparent silhouette can be opaque RGB
      // fringes left by prior compositing. Require evidence inside the opaque
      // footprint or in an isolated mark before promoting additional paints.
      // Internal narrow outlines still qualify without a flat color core.
      if(bin.footprintSupport<6&&bin.alphaSupport<6)continue;
      const rgb=bin.s.map(v=>Math.round(v/bin.count));
      // Normalize before checking separation so near-black cores cannot add a
      // second black paint after the palette already contains black.
      normalizePaint(rgb);
      const v=lab(...rgb);
      if(palette.some(p=>cd(p.lab,v)<minSeparation||rgb.every((value,channel)=>Math.abs(value-p.rgb[channel])<=nearPaint)))continue;
      if(bin.core<4) {
        const threshold=3*sq(bin.core<1?Math.max(14,noise*2.5):Math.max(7,noise));
        let explained=false;
        for(let i=0;i<palette.length&&!explained;i++)for(let j=i+1;j<palette.length;j++) {
          const a=palette[i].rgb,b=palette[j].rgb,d=b.map((x,c)=>x-a[c]),den=d.reduce((s,x)=>s+x*x,0);
          if(!den)continue;const t=clamp(rgb.reduce((s,x,c)=>s+(x-a[c])*d[c],0)/den,0,1);
          if(rgb.reduce((s,x,c)=>s+sq(x-a[c]-t*d[c]),0)<threshold){explained=true;break;}
        }
        if(explained)continue;
      }
      // A directional plateau alone is not sufficient evidence: edge mixtures
      // must remain mixtures. A genuine compact flat core can disambiguate it.
      if(bin.sourceSum) {
        const sum=bin.core>=4?bin.sourceCoreSum:bin.sourceSum;
        const mass=bin.core>=4?bin.core:bin.count;
        sourceEstimates[palette.length]=sum.map(value=>Math.round(value/mass));
      }
      palette.push({rgb,lab:lab(...rgb),hex:hex(rgb)});
      recovered++;
    }

    // Verify filtered support against the original pixels, but keep each new
    // shade through mixture resolution so removing it cannot change unrelated
    // pixels' decoding.
    // Fold qualifying shades into their source-supported base paint afterward.
    // Match the range scale used by prepare(), with a cap to keep distinct
    // accents recoverable even at the highest cleanup settings. Both channel
    // range and perceptual proximity must agree before widening the match.
    const sourceTolerance=Math.max(nearPaint,Math.min(32,noise*Math.sqrt(6)));
    const sourceDistanceLimit=.0015;
    const basePaints=palette.slice(0,startingPaints);
    for(let i=palette.length-1;i>=startingPaints;i--) {
      const source=sourceEstimates[i];
      if(!source)continue;
      normalizePaint(source);
      const sourceLab=lab(...source);let target=-1,nearest=Infinity;
      for(let j=0;j<startingPaints;j++) {
        const distance=cd(basePaints[j].lab,sourceLab);
        const channelDistance=Math.max(...source.map((value,channel)=>Math.abs(value-basePaints[j].rgb[channel])));
        if((distance<minSeparation||channelDistance<=nearPaint||distance<sourceDistanceLimit&&channelDistance<=sourceTolerance)&&distance<nearest){target=j;nearest=distance;}
      }
      if(target>=0)sourceAliases.push({index:i,target});
    }
    return recovered;
  }

  function resolveMixtures(rgb,opaque,labels,palette,w,h,noise,coverageModel=null) {
    if(coverageModel)return resolveSourceCoverage(labels,w,h,coverageModel);
    // Public palettes have at most 64 paints, so signed bytes retain -1..63.
    const n=w*h,k=palette.length,seed=new Int8Array(n).fill(-1),direct=new Int8Array(n).fill(-1),directError=new Float32Array(n),interiorSeed=new Uint8Array(n),interiorCore=new Uint8Array(n);
    const separation=palette.map((a,i)=>{
      let d=Infinity;for(let j=0;j<k;j++)if(j!==i)d=Math.min(d,a.rgb.reduce((s,v,c)=>s+sq(v-palette[j].rgb[c]),0));
      return d;
    });
    const radius2=3*sq(Math.max(10,noise*1.6)),uncertain=[],mixtures=new Map();
    const interiorRange=Math.max(8,Math.min(16,noise*1.2));
    for(let p=0;p<n;p++)if(opaque[p]) {
      let best=Infinity,win=0;
      for(let j=0;j<k;j++) {
        const c=palette[j].rgb,d=sq(rgb[3*p]-c[0])+sq(rgb[3*p+1]-c[1])+sq(rgb[3*p+2]-c[2]);
        if(d<best){best=d;win=j;if(d===0)break;}
      }
      direct[p]=win;directError[p]=best;
      const pure=best<=Math.min(radius2,separation[win]*.04);
      let interior=true;

      // Gradients can have no palette-pure seed near an edge. Require a full
      // opaque five-pixel stencil, matching discovery's two-pixel reach, so a
      // narrow antialias or sharpening fringe cannot supply interior evidence.

      {
        const x=p%w,y=Math.floor(p/w);
        for(let dy=-2;dy<=2&&interior;dy++)for(let dx=-2;dx<=2;dx++) {
          if(x+dx<0||y+dy<0||x+dx>=w||y+dy>=h) {
            interior=false;
            break;
          }
          const q=p+dy*w+dx;
          if(!opaque[q]||Math.abs(rgb[3*q]-rgb[3*p])>interiorRange||
            Math.abs(rgb[3*q+1]-rgb[3*p+1])>interiorRange||Math.abs(rgb[3*q+2]-rgb[3*p+2])>interiorRange) {
            interior=false;
            break;
          }
        }
      }
      if(interior||pure) {
        interiorCore[p]=interior?1:0;
        interiorSeed[p]=pure?0:1;
        seed[p]=win;
      } else uncertain.push(p);
    }
    // A palette match alone can be an AA mixture of two other local paints.
    // Keep compact cores and exact RGB matches: a local mixture cannot disprove
    // a real collinear thin paint. Send other unsupported intermediate colors
    // back through unmixing when opposing interior samples explain them. With cleanup off,
    // accept only the three-channel byte-rounding residual.

    const aliasResidualLimit=noise>0?radius2:.750001;
    if(k>2)for(let p=0;p<n;p++)if(seed[p]>=0&&!interiorCore[p]&&directError[p]>0) {
      const color=seed[p],x=p%w,y=Math.floor(p/w);
      let core=x>0&&y>0&&x<w-1&&y<h-1;
      for(let dy=-1;dy<=1&&core;dy++)for(let dx=-1;dx<=1;dx++)if(direct[p+dy*w+dx]!==color) {
        core=false;
        break;
      }
      if(core)continue;
      const local=new Map();
      for(let dy=-6;dy<=6;dy++)for(let dx=-6;dx<=6;dx++) {
        if(x+dx<0||y+dy<0||x+dx>=w||y+dy>=h)continue;
        const q=p+dy*w+dx,c=seed[q];
        if(c<0||c===color||!interiorCore[q])continue;
        const distance=dx*dx+dy*dy,old=local.get(c);
        if(!old||distance<old.distance)local.set(c,{q,dx,dy,distance,rgb:interiorSeed[q]?[rgb[3*q],rgb[3*q+1],rgb[3*q+2]]:palette[c].rgb});
      }
      const candidates=[...local.values()];
      let alias=false;
      for(let a=0;a<candidates.length&&!alias;a++)for(let b=a+1;b<candidates.length;b++) {
        const A=candidates[a],B=candidates[b];
        if(A.dx*B.dx+A.dy*B.dy>=0)continue;
        const D=B.rgb.map((v,c)=>v-A.rgb[c]),den=D.reduce((s,v)=>s+v*v,0);
        if(den<sq(80))continue;
        const t=D.reduce((s,v,c)=>s+(rgb[3*p+c]-A.rgb[c])*v,0)/den;
        if(t<=.05||t>=.95)continue;
        const error=D.reduce((s,v,c)=>s+sq(rgb[3*p+c]-A.rgb[c]-t*v),0);
        if(error<=aliasResidualLimit) {
          alias=true;
          break;
        }
      }
      if(alias) {
        seed[p]=-1;
        uncertain.push(p);
      }
    }
    // Count each decoder decision against the pixel's original perceptual label.
    let relabeledPixels=0;
    for(let p=0;p<n;p++)if(seed[p]>=0&&seed[p]!==labels[p]) {
      labels[p]=seed[p];
      relabeledPixels++;
    }
    if(k===1)return {relabeledPixels,uncertainPixels:uncertain.length,weakPaintPixels:0,mixtures};
    const near=new Float64Array(k),nearPixel=new Int32Array(k);let weakPaintPixels=0;
    for(const p of uncertain) {
      const x=p%w,y=Math.floor(p/w);near.fill(Infinity);nearPixel.fill(-1);
      let found=0;
      for(const radius of [3,6,12]) {
        for(let dy=-radius;dy<=radius;dy++)for(let dx=-radius;dx<=radius;dx++) {
          if(x+dx<0||x+dx>=w||y+dy<0||y+dy>=h)continue;
          const j=seed[p+dy*w+dx];if(j<0)continue;
          const dd=dx*dx+dy*dy;if(dd<near[j]){if(!Number.isFinite(near[j]))found++;near[j]=dd;nearPixel[j]=p+dy*w+dx;}
        }
        if(found>=2)break;
      }
      const candidates=[];for(let j=0;j<k;j++)if(Number.isFinite(near[j]))candidates.push(j);
      if(!candidates.length)continue;
      let score=Infinity,bestResidual=Infinity,win=labels[p],mixture=null;

      // A gradient's nearest interior sample supplies its local RGB endpoint;
      // the palette representative can be too far away to explain its AA ramp.

      const localRGB=color=>{
        const pixel=nearPixel[color];
        return interiorSeed[pixel]?[rgb[3*pixel],rgb[3*pixel+1],rgb[3*pixel+2]]:palette[color].rgb;
      };
      const v=[rgb[3*p],rgb[3*p+1],rgb[3*p+2]];
      for(let u=0;u<candidates.length;u++) {
        const a=candidates[u],A=localRGB(a);
        const single=v.reduce((s,x,c)=>s+sq(x-A[c]),0)+near[a]*3;
        if(single<score) {
          score=single;
          bestResidual=single-near[a]*3;
          win=a;
          mixture=null;
        }
        for(let z=u+1;z<candidates.length;z++) {
          const b=candidates[z],B=localRGB(b),d=B.map((x,c)=>x-A[c]);
          const den=d.reduce((s,x)=>s+x*x,0);if(!den)continue;
          const t=clamp(v.reduce((s,x,c)=>s+(x-A[c])*d[c],0)/den,0,1);
          const e=v.reduce((s,x,c)=>s+sq(x-A[c]-t*d[c]),0)+3*(near[a]+near[b]);
          if(e<score){
            score=e;
            bestResidual=e-3*(near[a]+near[b]);
            win=t<.5?a:b;

            // Preserve locally calibrated coverage for the boundary sampler.

            mixture=interiorSeed[nearPixel[a]]||interiorSeed[nearPixel[b]]?
              {paints:[{color:a,weight:1-t,seed:nearPixel[a]},{color:b,weight:t,seed:nearPixel[b]}],residual:e-3*(near[a]+near[b])}:null;
          }
        }
      }
      // Thin outlines and T-junctions can put three real paints in ONE pixel.
      // A two-paint-only decoder can erase that outline even with a good palette.
      // Admit an interior barycentric solution only when nearby paint evidence
      // and the RGB residual support it; do not extrapolate outside the triangle.
      const local=candidates.slice().sort((a,b)=>near[a]-near[b]).slice(0,5);
      for(let i=0;i<local.length;i++)for(let j=i+1;j<local.length;j++)for(let z=j+1;z<local.length;z++) {
        const ids=[local[i],local[j],local[z]],A=localRGB(ids[0]),B=localRGB(ids[1]),C=localRGB(ids[2]);
        const u=B.map((x,c)=>x-A[c]),d=C.map((x,c)=>x-A[c]),q=v.map((x,c)=>x-A[c]);
        let uu=0,dd=0,ud=0,uq=0,dq=0;
        for(let c=0;c<3;c++){uu+=u[c]*u[c];dd+=d[c]*d[c];ud+=u[c]*d[c];uq+=u[c]*q[c];dq+=d[c]*q[c];}
        const det=uu*dd-ud*ud;if(det<uu*dd*.003)continue;
        const b=(uq*dd-dq*ud)/det,c=(dq*uu-uq*ud)/det,a=1-b-c,weights=[a,b,c];
        if(weights.some(t=>t<.025||t>.95))continue;
        const residual=q.reduce((s,x,i)=>s+sq(x-b*u[i]-c*d[i]),0);
        const sorted=ids.map(id=>near[id]).sort((a,b)=>a-b);
        const error=residual+3*sorted[0]+1.5*sorted[1]+sorted[2]+12;
        if(error>=score)continue;
        const dominant=weights.indexOf(Math.max(...weights));
        score=error;
        bestResidual=residual;
        win=ids[dominant];
        mixture={paints:ids.map((color,i)=>({color,weight:weights[i],seed:nearPixel[color]})),residual};
      }
      // A narrow stroke can have no nearly pure seed within the search radius.
      // Do not force its pixels into a demonstrably worse mixture of unrelated
      // neighbors. Require coherent local RGB-nearest evidence AND a substantial
      // residual advantage. Black/white mixtures still beat a spurious blue
      // assignment, even when perceptual nearest-color happens to prefer blue.
      // Compare RGB residuals alone: seed distance must not manufacture a color
      // advantage that promotes an otherwise well-explained antialias fringe.

      const candidate=direct[p];
      if(!Number.isFinite(near[candidate])&&directError[p]+3*sq(Math.max(9,noise))<bestResidual) {
        let support=0;
        for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++)if((dx||dy)&&x+dx>=0&&x+dx<w&&y+dy>=0&&y+dy<h&&direct[p+dy*w+dx]===candidate)support++;
        if(support>=2){win=candidate;mixture=null;weakPaintPixels++;}
      }
      if(mixture)mixtures.set(p,mixture);
      if(win!==labels[p]){labels[p]=win;relabeledPixels++;}
    }
    return {relabeledPixels,uncertainPixels:uncertain.length,weakPaintPixels,mixtures};
  }

  function resolveSourceCoverage(labels,w,h,model) {
    const n=labels.length,sourceSeeds=new Int8Array(n).fill(-1),mixtures=new Map();
    const near=new Float64Array(3),nearPixel=new Int32Array(3),fits=model.coverages;
    let relabeledPixels=0,uncertainPixels=0;
    for(let p=0;p<n;p++) {
      const {weights,winner:win}=fits.get(model.keyAt(p));
      if(weights[win]>=.95)sourceSeeds[p]=win;
      else uncertainPixels++;
      if(labels[p]!==win){labels[p]=win;relabeledPixels++;}
    }
    for(let p=0;p<n;p++) {
      const fit=fits.get(model.keyAt(p)),colors=fit.paints;
      if(colors.length<2)continue;
      const x=p%w,y=Math.floor(p/w);near.fill(Infinity);nearPixel.fill(-1);
      // Seeds locate the side of a third paint for boundary sampling. The
      // verified coverage determines ownership; distance is not allowed to
      // erase a low-contrast narrow paint in favor of a worse RGB fit.
      for(const radius of [1,3,6,12]) {
        for(let dy=-radius;dy<=radius;dy++)for(let dx=-radius;dx<=radius;dx++) {
          if(x+dx<0||x+dx>=w||y+dy<0||y+dy>=h)continue;
          const q=p+dy*w+dx,color=sourceSeeds[q];if(color<0)continue;
          const distance=dx*dx+dy*dy;if(distance<near[color]){near[color]=distance;nearPixel[color]=q;}
        }
        if(colors.every(paint=>nearPixel[paint.color]>=0))break;
      }
      // The current owner is on this pixel's side of every incident boundary.
      // It can locate itself when a narrow paint has no nearly pure seed nearby,
      // but must not become a seed lent to other pixels or other paint sides.
      if(nearPixel[fit.winner]<0)nearPixel[fit.winner]=p;
      if(colors.some(paint=>nearPixel[paint.color]<0))continue;
      mixtures.set(p,{paints:colors.map(paint=>({...paint,seed:nearPixel[paint.color]})),residual:fit.residual});
    }
    return {relabeledPixels,uncertainPixels,weakPaintPixels:0,mixtures};
  }

  function foldSourceAliases(rgb,labels,palette,correction,aliases,w) {
    const targets=new Map(aliases.map(({index,target})=>[index,target]));
    if(!targets.size)return {palette,removed:0};
    const remap=new Int16Array(palette.length),compacted=[];
    for(let old=0;old<palette.length;old++) {
      const target=targets.get(old);
      if(target!==undefined)remap[old]=remap[target];
      else {remap[old]=compacted.length;compacted.push(palette[old]);}
    }
    // Palette folding is separate from the local decoder's reassignment count.
    for(let p=0;p<labels.length;p++)if(labels[p]>=0)labels[p]=remap[labels[p]];
    const mixtures=new Map();
    for(const [p,mix] of correction.mixtures) {
      if(!mix.paints.some(item=>targets.has(item.color))) {
        // These endpoints keep their local RGB fit through palette compaction.
        const paints=mix.paints.map(item=>({...item,color:remap[item.color]}));
        mixtures.set(p,{paints,residual:mix.residual});
        continue;
      }
      const byColor=new Map();
      for(const item of mix.paints) {
        const color=remap[item.color],previous=byColor.get(color);
        if(previous) {
          previous.weight+=item.weight;
          const oldDx=previous.seed%w-p%w,oldDy=Math.floor(previous.seed/w)-Math.floor(p/w);
          const newDx=item.seed%w-p%w,newDy=Math.floor(item.seed/w)-Math.floor(p/w);
          if(newDx*newDx+newDy*newDy<oldDx*oldDx+oldDy*oldDy)previous.seed=item.seed;
        }
        else byColor.set(color,{color,weight:item.weight,seed:item.seed});
      }
      const paints=[...byColor.values()];
      if(paints.length<2)continue;
      if(paints.length<mix.paints.length) {
        let winner=byColor.get(labels[p]);
        for(const item of paints)if(item.weight>winner.weight)winner=item;
        labels[p]=winner.color;
      }
      const weight=paints.reduce((sum,item)=>sum+item.weight,0);
      for(const item of paints)item.weight/=weight;
      let residual=0;
      for(let c=0;c<3;c++) {
        let predicted=0;
        for(const item of paints)predicted+=item.weight*compacted[item.color].rgb[c];
        residual+=sq(rgb[3*p+c]-predicted);
      }
      mixtures.set(p,{paints,residual});
    }
    correction.mixtures=mixtures;
    return {palette:compacted,removed:targets.size};
  }

  function refineSourceOwnership(data, labels, ids, faces, palette, width, height, noise, mixtures) {
    if (noise <= 0 || palette.length < 3) return 0;

    const largest = new Map();
    for (const face of faces) largest.set(face.color, Math.max(largest.get(face.color) || 0, face.size));
    const candidates = faces.map((face) =>
      face.color >= 0 && face.size < largest.get(face.color) ? {face, groups: new Map()} : null,
    );
    if (!candidates.some(Boolean)) return 0;
    for (let pixel = 0; pixel < labels.length; pixel++) {
      if (data[4 * pixel + 3] !== 255) candidates[ids[pixel]] = null;
    }
    for (let pixel = 0; pixel < labels.length; pixel++) {
      const candidate = candidates[ids[pixel]];
      if (!candidate) continue;
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      const neighbors = new Map();
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if ((!dx && !dy) || x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue;
          const q = pixel + dy * width + dx, color = labels[q];
          if (color === candidate.face.color) continue;
          // A diagonal sample must be reachable inside this 3-by-3 opaque patch.
          const reachable = data[4 * q + 3] === 255 && (!dx || !dy ||
            data[4 * (pixel + dx) + 3] === 255 || data[4 * (pixel + dy * width) + 3] === 255);
          neighbors.set(color, neighbors.get(color) || reachable);
        }
      }
      if (neighbors.size !== 2 || [...neighbors].some(([color, reachable]) => color < 0 || !reachable)) continue;
      const pair = [...neighbors.keys()].sort((a, b) => a - b);
      const key = pair.join(",");
      let group = candidate.groups.get(key);
      if (!group) {
        group = {pair, pixels: []};
        candidate.groups.set(key, group);
      }
      group.pixels.push(pixel);
    }
    const active = candidates.filter((candidate) => candidate?.groups.size);
    if (!active.length) return 0;

    const errors = palette.map(() => new Map());
    const exactSamples = new Uint32Array(palette.length);
    for (const candidate of active) candidate.errors = new Map();
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const pixel = y * width + x;
        const id = ids[pixel];
        const color = labels[pixel];
        if (
          color < 0 ||
          data[pixel * 4 + 3] !== 255 ||
          ids[pixel - 1] !== id ||
          ids[pixel + 1] !== id ||
          ids[pixel - width] !== id ||
          ids[pixel + width] !== id
        )
          continue;
        const rgb = palette[color].rgb;
        const error = sq(data[pixel * 4] - rgb[0]) + sq(data[pixel * 4 + 1] - rgb[1]) + sq(data[pixel * 4 + 2] - rgb[2]);
        if (error === 0) exactSamples[color]++;
        else errors[color].set(error, (errors[color].get(error) || 0) + 1);
        const local = candidates[id]?.errors;
        if (local) local.set(error, (local.get(error) || 0) + 1);
      }
    }
    for (let color = 0; color < palette.length; color++) if (exactSamples[color]) errors[color].set(0, exactSamples[color]);

    // Estimate each paint separately so abundant backgrounds cannot swamp a rare paint.
    // Trimming the upper tail is empirical noise handling, not an error bound.
    function referenceTail(histogram, exclude) {
      const bins = [];
      let total = 0;
      for (const [error, count] of histogram) {
        const weight = count - (exclude?.get(error) || 0);
        if (weight <= 0) continue;
        total += weight;
        bins.push([error, weight]);
      }
      if (total < 20) return null;
      bins.sort((a, b) => a[0] - b[0]);
      let weight = 0;
      for (const [error, count] of bins) {
        weight += count;
        if (weight >= Math.ceil(total * 0.95)) return error;
      }
    }
    const tails = errors.map((histogram) => referenceTail(histogram));
    const rgbError = (a, b) => a.reduce((sum, value, channel) => sum + sq(value - b[channel]), 0);
    const product = (a, b) => a.reduce((sum, value, channel) => sum + value * b[channel], 0);
    function segmentFit(point, a, b) {
      const direction = b.map((value, channel) => value - a[channel]);
      const denominator = product(direction, direction);
      const t = denominator
        ? clamp(
            product(
              point.map((value, channel) => value - a[channel]),
              direction,
            ) / denominator,
            0,
            1,
          )
        : 0;
      return {
        t,
        error: rgbError(
          point,
          a.map((value, channel) => value + t * direction[channel]),
        ),
      };
    }
    function triangleError(point, a, b, c) {
      const u = b.map((value, channel) => value - a[channel]);
      const v = c.map((value, channel) => value - a[channel]);
      const q = point.map((value, channel) => value - a[channel]);
      const uu = product(u, u);
      const vv = product(v, v);
      const uv = product(u, v);
      const uq = product(u, q);
      const vq = product(v, q);
      const determinant = uu * vv - uv * uv;
      let error = Math.min(segmentFit(point, a, b).error, segmentFit(point, a, c).error, segmentFit(point, b, c).error);
      if (determinant > 1e-10) {
        const x = (uq * vv - vq * uv) / determinant;
        const y = (vq * uu - uq * uv) / determinant;
        if (x >= 0 && y >= 0 && x + y <= 1)
          error = Math.min(
            error,
            rgbError(
              point,
              a.map((value, channel) => value + x * u[channel] + y * v[channel]),
            ),
          );
      }
      return error;
    }
    const changes = [];
    for (const candidate of active) {
      const color = candidate.face.color;
      const tailC = candidate.errors.size ? referenceTail(errors[color], candidate.errors) : tails[color];
      if (tailC === null) continue;
      const C = palette[color].rgb;
      for (const group of candidate.groups.values()) {
        const [a, b] = group.pair;
        if (tails[a] === null || tails[b] === null) continue;
        const A = palette[a].rgb;
        const B = palette[b].rgb;
        const quality = Math.max(3, tails[a], tails[b]);
        const advantage = Math.max(quality, tailC);
        // C can own a three-paint pixel with only one third of its coverage.
        // Keep ties and compare against every mixture where C has the largest weight.
        const midA = C.map((value, channel) => (value + A[channel]) / 2);
        const midB = C.map((value, channel) => (value + B[channel]) / 2);
        const center = C.map((value, channel) => (value + A[channel] + B[channel]) / 3);
        for (const pixel of group.pixels) {
          const point = [data[4 * pixel], data[4 * pixel + 1], data[4 * pixel + 2]];
          const fit = segmentFit(point, A, B);
          if (fit.error > quality) continue;
          const retainedError = Math.min(triangleError(point, C, midA, midB), triangleError(point, midA, center, midB));
          if (retainedError - fit.error <= advantage) continue;
          changes.push([pixel, fit.t < 0.5 ? a : b]);
        }
      }
    }
    if (!changes.length) return 0;
    const changed = new Set();
    for (const [pixel, color] of changes) {
      labels[pixel] = color;
      changed.add(pixel);
    }
    for (const [pixel, mixture] of mixtures) {
      if (changed.has(pixel) || mixture.paints.some((paint) => changed.has(paint.seed))) mixtures.delete(pixel);
    }
    return changes.length;
  }
  function recoverAutoFragments(data, labels, ids, faces, palette, w, h, noise, mixtures) {
    const none = {pixels: 0, fragments: 0};
    if (palette.length < 3) return none;
    const mixtureError = 3 * sq(Math.max(2, noise * .5)), sourceError = 3 * sq(Math.max(7, noise));
    const ownAllowance = 3 * sq(Math.max(7, noise * 1.2));
    const pairs = palette.map((paint, color) => {
      const matches = [];
      for (let a = 0; a < palette.length; a++) for (let b = a + 1; b < palette.length; b++) {
        if (a === color || b === color) continue;
        const A = palette[a].rgb, D = palette[b].rgb.map((v, c) => v - A[c]);
        const den = D.reduce((sum, v) => sum + v * v, 0);
        if (!den) continue;
        const t = D.reduce((sum, v, c) => sum + (paint.rgb[c] - A[c]) * v, 0) / den;
        if (t <= .03 || t >= .97) continue;
        const error = D.reduce((sum, v, c) => sum + sq(paint.rgb[c] - A[c] - t * v), 0);
        if (error <= mixtureError) matches.push({a, b, A, D, den, mask: ((1 << a) | (1 << b)) >>> 0});
      }
      return matches.sort((u, v) => v.den - u.den);
    });
    if (!pairs.some(matches => matches.length)) return none;
    const ownError = new Float64Array(faces.length);
    let hasTransparency = false;
    const rgbErrorAt = (p, rgb) => sq(data[4*p] - rgb[0]) + sq(data[4*p+1] - rgb[1]) + sq(data[4*p+2] - rgb[2]);
    for (let p = 0; p < labels.length; p++) {
      const id = ids[p], color = labels[p];
      if (data[4*p+3] !== 255) { hasTransparency = true; ownError[id] = Infinity; }
      else if (color >= 0 && pairs[color].length) ownError[id] += rgbErrorAt(p, palette[color].rgb);
    }
    const members = faces.map(f => f.color >= 0 && pairs[f.color].length &&
      Number.isFinite(ownError[f.id]) && ownError[f.id] > f.size * ownAllowance ? [] : null);
    if (!members.some(Boolean)) return none;
    const directions = [[1, 0], [0, 1], [1, 1], [1, -1]];
    const sourceKey = p => data[4*p+3] === 255 ? data[4*p] * 65536 + data[4*p+1] * 256 + data[4*p+2] : -1;
    function hasSourceSupport(p, id, rgb) {
      const x = p % w, y = Math.floor(p / w);
      if (!x || !y || x + 1 >= w || y + 1 >= h) return false;
      let coreError = 0;
      for (let dy = -1; dy <= 1 && coreError <= 9 * ownAllowance; dy++) for (let dx = -1; dx <= 1; dx++) {
        const q = p + dy*w + dx;
        if (ids[q] !== id) { coreError = Infinity; break; }
        coreError += rgbErrorAt(q, rgb);
      }
      if (coreError <= 9 * ownAllowance) return true;
      if (rgbErrorAt(p, rgb) > ownAllowance) return false;
      // A few off-color tips cannot disprove three repeated source stroke pixels
      // near their inferred paint between a common pair of flanks, even when the face has no square core.
      const key = sourceKey(p);
      for (const [dx, dy] of directions) {
        const reach = Math.abs(dx) + Math.abs(dy);
        if (x < reach || y < reach || x + reach >= w || y + reach >= h) continue;
        const along = dy*w + dx, across = dx*w - dy;
        if (ids[p-along] !== id || ids[p+along] !== id || sourceKey(p-along) !== key || sourceKey(p+along) !== key) continue;
        const flank = sourceKey(p+across);
        if (flank < 0 || flank === key) continue;
        let isolated = true;
        for (let offset = -1; offset <= 1; offset++) {
          if (sourceKey(p+offset*along-across) !== flank || sourceKey(p+offset*along+across) !== flank) { isolated = false; break; }
        }
        if (isolated) return true;
      }
      return false;
    }
    for (let p = 0; p < labels.length; p++) {
      const id = ids[p];
      if (!members[id]) continue;
      if (hasSourceSupport(p, id, palette[labels[p]].rgb)) members[id] = null;
      else members[id].push(p);
    }
    if (!members.some(Boolean)) return none;

    const seedRadius = 3, maxRadius = 12, maxWindow = sq(2 * maxRadius + 1);
    const hasPaints = (colors, wanted) => ((colors & wanted) >>> 0) === wanted;
    const paintMask = (p, excluded) => labels[p] >= 0 && (!excluded || excluded[ids[p]] < 0) ? (1 << labels[p]) >>> 0 : 0;
    const wanted = pairs.map(matches => matches.reduce((mask, pair) => (mask | pair.mask) >>> 0, 0));
    // Opaque windows need no flood fill. A summed-area table locates windows
    // that contain an alpha barrier, including alpha above the decoder cutoff.
    const pitch = w + 1;
    const alphaPrefix = hasTransparency ? new Uint32Array(pitch * (h + 1)) : null;
    if (alphaPrefix) for (let y = 0; y < h; y++) {
      let count = 0;
      for (let x = 0; x < w; x++) {
        if (data[4*(y*w+x)+3] !== 255) count++;
        alphaPrefix[(y+1)*pitch+x+1] = alphaPrefix[y*pitch+x+1] + count;
      }
    }
    const visited = new Uint32Array(maxWindow), queue = new Uint16Array(maxWindow);
    let stamp = 0;
    function localPaints(p, radius, excluded, needed) {
      const x = p % w, y = Math.floor(p/w);
      const left = Math.max(0, x-radius), right = Math.min(w, x+radius+1);
      const top = Math.max(0, y-radius), bottom = Math.min(h, y+radius+1);
      let mask = 0;
      if (!alphaPrefix || alphaPrefix[bottom*pitch+right] - alphaPrefix[top*pitch+right] -
          alphaPrefix[bottom*pitch+left] + alphaPrefix[top*pitch+left] === 0) {
        for (let row = top; row < bottom; row++) {
          const end = row*w + right;
          for (let q = row*w + left; q < end; q++) mask |= paintMask(q, excluded);
          if (hasPaints(mask, needed)) break;
        }
      } else {
        // Only count witnesses in the same four-connected opaque patch of this window.
        const stride = right-left, length = stride*(bottom-top), start = (y-top)*stride+x-left;
        let head = 0, tail = 1;
        stamp++;
        queue[0] = start; visited[start] = stamp;
        function visit(slot, q) {
          if (visited[slot] === stamp || data[4*q+3] !== 255) return;
          visited[slot] = stamp; queue[tail++] = slot;
        }
        while (head < tail) {
          const slot = queue[head++], col = slot % stride, q = (top+Math.floor(slot/stride))*w+left+col;
          mask |= paintMask(q, excluded);
          if (hasPaints(mask, needed)) break;
          if (col) visit(slot-1, q-1);
          if (col+1 < stride) visit(slot+1, q+1);
          if (slot >= stride) visit(slot-stride, q-w);
          if (slot+stride < length) visit(slot+stride, q+w);
        }
      }
      return (mask & needed) >>> 0;
    }
    const near = new Uint32Array(labels.length);
    function targetFor(face, excluded) {
      const pixels = members[face.id];
      let available = 0, common = wanted[face.color], contact = 0;
      for (const p of pixels) {
        const x = p % w, y = Math.floor(p/w);
        if (x && data[4*(p-1)+3] === 255) contact |= paintMask(p-1, excluded);
        if (x+1 < w && data[4*(p+1)+3] === 255) contact |= paintMask(p+1, excluded);
        if (y && data[4*(p-w)+3] === 255) contact |= paintMask(p-w, excluded);
        if (y+1 < h && data[4*(p+w)+3] === 255) contact |= paintMask(p+w, excluded);
        near[p] = localPaints(p, seedRadius, excluded, wanted[face.color]);
        available |= near[p];
        common &= near[p];
      }
      let extended = null;
      for (const pair of pairs[face.color]) {
        if (!(contact & pair.mask) || !hasPaints(available, pair.mask)) continue;
        if (!hasPaints(common, pair.mask)) {
          if (!pixels.some(p => hasPaints(near[p], pair.mask))) continue;
          if (extended === null) {
            extended = available >>> 0;
            for (const p of pixels) {
              if (!hasPaints(near[p], extended)) extended = (extended & localPaints(p, maxRadius, excluded, extended)) >>> 0;
              if (!(extended & (extended - 1))) break;
            }
          }
          if (!hasPaints(extended, pair.mask)) continue;
        }
        const {A, D, den} = pair;
        let coverage = 0;
        for (const p of pixels) {
          const r = data[4*p]-A[0], g = data[4*p+1]-A[1], b = data[4*p+2]-A[2];
          const numerator = clamp(r*D[0]+g*D[1]+b*D[2], 0, den), t = numerator / den;
          if (sq(r-t*D[0]) + sq(g-t*D[1]) + sq(b-t*D[2]) > sourceError) { coverage = -1; break; }
          coverage += numerator;
        }
        // Integer coverage retains exact half-and-half ties in either scan order.
        const total = face.size * den;
        if (coverage < 0 || 2*coverage === total) continue;
        const target = 2*coverage < total ? pair.a : pair.b;
        if (contact & (1 << target)) return target;
      }
      return -1;
    }
    const proposed = new Int16Array(faces.length).fill(-1), targets = new Int16Array(faces.length).fill(-1);
    for (const face of faces) if (members[face.id]) proposed[face.id] = targetFor(face, null);
    // A paint proposed for replacement cannot certify its neighbor's replacement.
    // Reconsider all source-valid alternatives against the frozen survivor set.
    let fragments = 0, pixels = 0;
    for (const face of faces) if (proposed[face.id] >= 0) {
      const target = targetFor(face, proposed);
      if (target < 0) continue;
      targets[face.id] = target;
      fragments++;
      pixels += face.size;
    }
    if (!fragments) return none;
    for (let p = 0; p < labels.length; p++) if (targets[ids[p]] >= 0) labels[p] = targets[ids[p]];
    for (const [p, mixture] of mixtures) {
      if (targets[ids[p]] >= 0 || mixture.paints.some(paint => targets[ids[paint.seed]] >= 0)) mixtures.delete(p);
    }
    return {pixels, fragments};
  }
  function components(labels,w,h,limit=Infinity) {
    const n=w*h,ids=new Int32Array(n).fill(-1),queue=new Int32Array(n),list=[];
    let count=0;
    for(let p=0;p<n;p++)if(ids[p]<0) {
      const id=count++,color=labels[p];let head=0,tail=1;queue[0]=p;ids[p]=id;
      let touch=false;
      while(head<tail) {
        const q=queue[head++],x=q%w,y=Math.floor(q/w);
        if(!x||!y||x===w-1||y===h-1)touch=true;
        const add=r=>{if(ids[r]<0&&labels[r]===color){ids[r]=id;queue[tail++]=r;}};
        if(x)add(q-1);if(x+1<w)add(q+1);if(y)add(q-w);if(y+1<h)add(q+w);
      }
      // The final capacity check still reports the exact component count, but
      // does not retain millions of descriptors for an input it will reject.
      if(id<limit)list.push({id,color,size:tail,touch,seed:p});
    }
    return {ids,list,count};
  }
  function removeSpeckles(labels,w,h,minArea,palette,preserveDetails,mixtures,partition=null) {
    let removed=0;
    if(minArea<=1)return {removed,partition};
    for(let pass=0;pass<3;pass++) {
      partition||=components(labels,w,h);
      const {ids,list}=partition,adj=new Map();
      const extent=new Map();
      if(preserveDetails)for(let p=0;p<labels.length;p++) {
        const c=list[ids[p]];if(c.color<0||c.size>=minArea)continue;
        let box=extent.get(c.id);if(!box){box=[w,h,0,0];extent.set(c.id,box);}
        const x=p%w,y=Math.floor(p/w);box[0]=Math.min(box[0],x);box[1]=Math.min(box[1],y);box[2]=Math.max(box[2],x);box[3]=Math.max(box[3],y);
      }
      for(const c of list)if(c.size<minArea&&c.color>=0) {
        const box=extent.get(c.id),length=box?Math.max(box[2]-box[0]+1,box[3]-box[1]+1):0;
        // An elongated connected mark is less likely to be a compression speck.
        if(preserveDetails&&c.size>=3&&length>=4&&length*length>=c.size*3)continue;
        adj.set(c.id,new Map());
      }
      if(!adj.size)break;
      const meet=(a,b)=>{if(a===b)return;for(const [u,v] of [[a,b],[b,a]])if(adj.has(u)){const m=adj.get(u);m.set(v,(m.get(v)||0)+1);}};
      for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;if(x+1<w)meet(ids[p],ids[p+1]);if(y+1<h)meet(ids[p],ids[p+w]);}
      const replace=new Map();
      for(const [a,m] of adj) {
        let winner=-1,best=-Infinity;
        const recipients=new Map();
        for(const [b,edges] of m) {
          const color=list[b].color,recipient=recipients.get(color);
          if(!recipient)recipients.set(color,{id:b,edges});
          else {
            recipient.edges+=edges;
            const previous=recipient.id,stationary=!adj.has(b),previousStationary=!adj.has(previous);
            if(list[b].size>list[previous].size||list[b].size===list[previous].size&&
              (stationary&&!previousStationary||stationary===previousStationary&&b<previous))recipient.id=b;
          }
        }
        for(const [color,{id:b,edges}] of recipients) {
          // Replacing by a paint joins every adjacent component of that paint.
          // Count its complete boundary support before choosing one uphill
          // component to anchor the acyclic replacement graph.
          // A stationary recipient cannot complete a cycle, even when it has
          // the same area and a later scan ID. Movable peers keep their rank.
          if(list[b].size<list[a].size||(list[b].size===list[a].size&&adj.has(b)&&b>a))continue;
          const delta=color<0?1:cd(palette[list[a].color].lab,palette[color].lab);
          const score=edges/(1+delta*2);if(score>best){winner=b;best=score;}
        }
        if(winner>=0)replace.set(a,winner);
      }
      if(!replace.size)break;
      const targets=new Int16Array(list.length).fill(-2),path=[];
      for(const first of replace.keys()) {
        let id=first;path.length=0;
        while(targets[id]===-2&&replace.has(id)){path.push(id);id=replace.get(id);}
        const color=targets[id]===-2?list[id].color:targets[id];targets[id]=color;
        for(const member of path)targets[member]=color;
      }
      let changed=0;
      for(let p=0;p<labels.length;p++) {
        const color=targets[ids[p]];
        if(color!==-2&&labels[p]!==color){labels[p]=color;changed++;}
      }
      if(!changed)break;
      removed+=changed;
      // Coverage records locate paint sides using seeds from before cleanup.
      // Reuse this pass's component labels to discard changed pixels and seeds.
      for(const [pixel,mixture] of mixtures)if(labels[pixel]!==list[ids[pixel]].color||mixture.paints.some(paint=>labels[paint.seed]!==list[ids[paint.seed]].color))mixtures.delete(pixel);
      partition=null;
    }
    return {removed,partition};
  }
  function graphOf(ids,w,h,faces) {
    const edgeLimit=450000;
    const boundaryError=()=>Error('Too many boundaries. Increase noise cleanup, reduce colors, or reduce the working size.');
    // Dense inputs must exceed the budget before allocating a large rejected
    // graph. Smaller rasters cannot reach this limit and need no extra scan.
    if(2*w*h+w+h>edgeLimit) {
      let count=2*(w+h);
      if(count>edgeLimit)throw boundaryError();
      for(let y=0;y<h;y++)for(let x=0;x<w;x++) {
        const p=y*w+x;
        if(x&&ids[p]!==ids[p-1])count++;
        if(y&&ids[p]!==ids[p-w])count++;
        if(count>edgeLimit)throw boundaryError();
      }
    }
    const nodes=new Map(),edges=[];
    const node=(x,y)=>{const id=y*(w+1)+x;let n=nodes.get(id);if(!n){n={id,x,y,original:point(x,y),p:point(x,y),out:[]};nodes.set(id,n);}return n;};
    const add=(x1,y1,x2,y2,right,left)=>{
      if(right===left)return;
      const a=node(x1,y1),b=node(x2,y2),id=edges.length;
      const e={a,b,right,left};edges.push(e);a.out.push(id*2);b.out.push(id*2+1);
    };
    for(let y=0;y<=h;y++)for(let x=0;x<w;x++)add(x,y,x+1,y,y<h?ids[y*w+x]:-1,y?ids[(y-1)*w+x]:-1);
    for(let x=0;x<=w;x++)for(let y=0;y<h;y++)add(x,y,x,y+1,x?ids[y*w+x-1]:-1,x<w?ids[y*w+x]:-1);
    const start=h=>h&1?edges[h>>1].b:edges[h>>1].a;
    const end=h=>h&1?edges[h>>1].a:edges[h>>1].b;
    const right=h=>h&1?edges[h>>1].left:edges[h>>1].right;
    for(const n of nodes.values())n.out.sort((a,b)=>{
      const p=end(a),q=end(b);return Math.atan2(p.y-n.y,p.x-n.x)-Math.atan2(q.y-n.y,q.x-n.x);
    });
    const next=h=>{const v=end(h),i=v.out.indexOf(h^1);return v.out[(i+v.out.length-1)%v.out.length];};
    const isAnchor=n=>n.out.length!==2||((n.x===0||n.x===w)&&(n.y===0||n.y===h));
    const used=new Uint8Array(edges.length),map=new Int32Array(edges.length*2).fill(-1),chains=[];
    function walk(h0) {
      const cid=chains.length,hs=[],raw=[start(h0).original];let he=h0;
      do {
        if(used[he>>1])break;used[he>>1]=1;hs.push(he);raw.push(end(he).original);
        const n=end(he);if(isAnchor(n))break;
        he=n.out[0]===(he^1)?n.out[1]:n.out[0];
      }while(he!==h0);
      const first=hs[0],last=hs[hs.length-1],a=start(first),b=end(last),r=right(first),l=right(first^1);
      const c={id:cid,raw,a,b,closed:a===b,freeLoop:a===b&&!isAnchor(a),first,last,right:r,left:l,guide:null,primitive:null,segments:null};
      for(const hh of hs){map[hh]=cid*2;map[hh^1]=cid*2+1;}
      chains.push(c);
    }
    for(const n of nodes.values())if(isAnchor(n))for(const hh of n.out)if(!used[hh>>1])walk(hh);
    for(let e=0;e<edges.length;e++)if(!used[e])walk(2*e);
    const successor=new Int32Array(chains.length*2);
    for(const c of chains){successor[2*c.id]=map[next(c.last)];successor[2*c.id+1]=map[next(c.first^1)];}
    const seen=new Uint8Array(chains.length*2),loops=Array.from({length:faces.length},()=>[]);
    for(let h0=0;h0<seen.length;h0++)if(!seen[h0]) {
      const c=chains[h0>>1],face=h0&1?c.left:c.right,ring=[];let he=h0;
      do {
        if(he<0||seen[he])throw Error('Boundary graph is not a closed planar subdivision.');
        seen[he]=1;ring.push(he);he=successor[he];
      }while(he!==h0);
      if(face>=0)loops[face].push(ring);
    }
    // Only junctions and chain starts remain useful after graph construction.
    // Raw contours retain their immutable points, without retaining every
    // lattice node, its incident-edge list, and the full edge objects.
    const endpoints=new Map();
    for(const c of chains){endpoints.set(c.a.id,c.a);endpoints.set(c.b.id,c.b);}
    return {nodes:endpoints,edgeCount:edges.length,chains,loops,w,h};
  }
  function sampleBoundaries(g,rgb,faces,palette,alpha,mixtures=new Map(),sourceData=null,componentIds=null,rgbStride=3) {
    // The integer-grid contour determines topology, not the curve's control
    // points. Locate the half-coverage crossing between adjacent pixel centers.
    // Initial consecutive samples lie in a common dual-grid cell. Source-based
    // junction recovery below keeps one endpoint shared by every incident chain;
    // the assembled geometry still passes all topology and ownership checks.
    for(const c of g.chains) {
      if(c.right<0||c.left<0||c.raw.length<4&&(!g.preserveDetails||!g.smoothJunctions)) {c.samples=c.raw;continue;}
      const cr=faces[c.right].color,cl=faces[c.left].color;
      const transparent=cr<0||cl<0;
      if(cr===cl) {c.samples=c.raw;continue;}
      const R=cr<0?[0,0,0]:palette[cr].rgb,L=cl<0?[0,0,0]:palette[cl].rgb,D=R.map((v,i)=>v-L[i]),den=D.reduce((s,v)=>s+v*v,0);
      const compatibleMix=p=>{
        const mix=transparent?null:mixtures.get(p);
        return mix&&mix.paints.some(q=>q.color===cr)&&mix.paints.some(q=>q.color===cl)?mix:null;
      };
      const samples=[];let mixedSamples=0;
      for(let i=1;i<c.raw.length;i++) {
        const a=c.raw[i-1],b=c.raw[i],mx=(a.x+b.x)/2,my=(a.y+b.y)/2,nx=a.y-b.y,ny=b.x-a.x;
        const r=Math.floor(my+.5*ny)*g.w+Math.floor(mx+.5*nx),l=Math.floor(my-.5*ny)*g.w+Math.floor(mx-.5*nx);
        const rightMix=compatibleMix(r),leftMix=compatibleMix(l);
        const coverage=(p,mix)=>{
          if(transparent)return cr<0?1-alpha[p]/255:alpha[p]/255;
          if(mix) {
            let value=0;
            for(const q of mix.paints) {
              // The third paint can lie beyond a narrow outline on either side
              // of this interface. Its reliable local sample determines that
              // side; count its coverage there rather than treating it as noise.
              const side=q.color===cr?1:q.color===cl?-1:((q.seed%g.w+.5-mx)*nx+(Math.floor(q.seed/g.w)+.5-my)*ny);
              if(side>0)value+=q.weight;
            }
            return value;
          }
          return D.reduce((s,v,j)=>s+(rgb[rgbStride*p+j]-L[j])*v,0)/den;
        };
        const ar=coverage(r,rightMix),al=coverage(l,leftMix);
        const fractional=ar>.025&&ar<.975||al>.025&&al<.975;
        if(fractional)mixedSamples++;
        // Bad unmixing or a multi-color junction must not move a crossing out
        // of its cell. Those ambiguous cases stay on the integer-grid border.
        let t=ar>al+.05?clamp((.5-al)/(ar-al),.02,.98):.5;
        // Antialias values describe pixel AREA coverage, not point samples.
        // Invert a square-pixel/straight-edge model near reliable edges. In
        // particular, a single partially covered pixel locates an axis-aligned
        // edge without the systematic bias of interpolating two pixel centers.
        // Alpha supplies the coverage at transparent edges; RGB there is not
        // interpreted as a mixture with an imaginary black background.
        if(fractional&&ar>al+.05) {
          const pa=sampleOffset(c.raw,i-1,-3,c.freeLoop),pb=sampleOffset(c.raw,i,3,c.freeLoop),tangent=unit(pb.x-pa.x,pb.y-pa.y);
          let normal={x:-tangent.y,y:tangent.x},alignment=normal.x*nx+normal.y*ny;
          if(alignment<0){normal={x:-normal.x,y:-normal.y};alignment=-alignment;}
          let sum=0,weight=0;
          const incoming=unit(mx-pa.x,my-pa.y),outgoing=unit(pb.x-mx,pb.y-my);
          if(alignment>.38&&incoming.x*outgoing.x+incoming.y*outgoing.y>.86)for(const [p,a,offset,mix] of [[r,ar,.5,rightMix],[l,al,-.5,leftMix]])if(a>.025&&a<.975) {
            // Coverage and confidence must describe the same boundary paints.
            const residual=transparent?0:mix?mix.residual:D.reduce((s,v,j)=>s+sq(rgb[rgbStride*p+j]-L[j]-a*v),0);
            if(residual>3*sq(Math.max(9,g.noise||0)*1.6))continue;
            const candidate=offset-boxCoverageDistance(a,Math.abs(normal.x),Math.abs(normal.y))/alignment;
            const wt=a*(1-a);sum+=wt*candidate;weight+=wt;
          }
          if(weight)t=clamp(.5+sum/weight,.02,.98);
        }
        samples.push(point(mx+(t-.5)*nx,my+(t-.5)*ny));
        if(transparent)g.alphaSamples=(g.alphaSamples||0)+1;
      }
      if(c.freeLoop)samples.push(samples[0]);
      else {samples.unshift(c.a.original);samples.push(c.b.original);}
      // A genuinely binary, pixel-aligned boundary has no subpixel evidence.
      // Retain its exact lattice corners instead of replacing them by edge
      // midpoints (which rounds tiny rectangles and biases support-line fits).
      c.samples=mixedSamples?samples:c.raw;
    }
    if(sourceData&&componentIds&&g.preserveDetails)recoverJunctionSamples(g,faces,palette,sourceData,componentIds);
    if(g.preserveDetails&&g.smoothJunctions)recoverShortJunctionSamples(g,faces);
  }
  function recoverShortJunctionSamples(g,faces) {
    const border=faces.filter(f=>f.touch&&f.color>=0).sort((a,b)=>b.size-a.size)[0];
    const incident=new Map();
    for(const c of g.chains)if(!c.freeLoop)for(const node of new Set([c.a,c.b])) {
      if(!incident.has(node.id))incident.set(node.id,[]);
      incident.get(node.id).push(c);
    }
    const hasNearbyCoverage=node=>{
      let frontier=[node];
      const seen=new Set([node.id]);
      for(let step=0;step<3;step++) {
        const next=[];
        for(const vertex of frontier)for(const chain of incident.get(vertex.id)||[]) {
          if(chain.samples!==chain.raw)return true;
          for(const neighbor of [chain.a,chain.b])if(!seen.has(neighbor.id)&&dist(neighbor.original,node.original)<=3) {
            seen.add(neighbor.id);
            next.push(neighbor);
          }
        }
        frontier=next;
      }
      return false;
    };
    const crossing=(he,start)=>{
      const c=g.chains[he>>1],forward=start===(he%2===0),p=c.samples;
      if(p!==c.raw)return p[forward?1:p.length-2];
      const a=c.raw[forward?0:c.raw.length-1],b=c.raw[forward?1:c.raw.length-2];
      return point((a.x+b.x)/2,(a.y+b.y)/2);
    };
    // Near-coincident incident observations cannot reliably separate their
    // endpoint tangents. A later topology repair can use the lattice sectors.

    const firstCrossings=new Map();
    for(const node of g.nodes.values()) {
      if(node.out.length<3)continue;
      const observations=[];
      for(const c of incident.get(node.id)||[]) {
        if(c.a===node)observations.push(crossing(c.id*2,true));
        if(c.b===node)observations.push(crossing(c.id*2,false));
      }
      firstCrossings.set(node.id,observations);
      node.crowdedCoverage=observations.some((p,i)=>observations.slice(i+1).some(q=>dist(p,q)<.1));
    }
    // Crossing proximity also guides topology repair inside a transparent frame.
    if(!border)return;
    const positions=new Map();
    for(const face of faces)for(const ring of g.loops[face.id]) {
      if(ring.length<2)continue;
      const points=ringPoints(ring,g.chains,'samples');

      // Use the minimum source-corner stencil, independent of fitting tolerance.

      const corners=findCorners(points,true,0).map(i=>points[i]);
      for(let i=0;i<ring.length;i++) {
        const h=ring[i],previous=ring[(i+ring.length-1)%ring.length],c=g.chains[h>>1],before=g.chains[previous>>1];
        const node=h%2?c.b:c.a;
        const branches=incident.get(node.id);

        // Prefer the complete silhouette, including counters, over an interior
        // shade cut at the same node. All incident branches share its endpoint.

        if(face.color!==border.color&&branches.some(chain=>[chain.left,chain.right].some(id=>id>=0&&faces[id].color===border.color)))continue;
        if(node.evidence||node.out.length<3||node.out.length>4||node.x===0||node.y===0||node.x===g.w||node.y===g.h)continue;
        if(c.raw.length>4&&before.raw.length>4)continue;
        const binary=c.samples===c.raw&&before.samples===before.raw;

        // Cleanup can split a sharpening rim into short binary links beside
        // an antialiased contour. Only positive cleanup and nearby coverage
        // permit their continuation; fully binary artwork keeps its lattice.

        if(binary&&(g.noise<=0||!hasNearbyCoverage(node)))continue;
        if(!binary&&corners.some(p=>dist(p,node.original)<2))continue;
        if(hasSupportedJunctionCorner(g,{c,start:h%2===0},{c:before,start:previous%2!==0},node,face.id))continue;
        const a=crossing(previous,false),b=crossing(h,true),extent=dist(a,b);
        if(extent<=EPS||extent>2)continue;
        const projection=project(node.original,a,b);
        if(projection.d>.85||projection.d<.02)continue;
        // Snapping a projected endpoint onto any incident crossing erases its terminal link.
        const p=point(projection.q.x,projection.q.y);
        if(firstCrossings.get(node.id).some(q=>same(p,q)))continue;
        let score=Infinity;
        if(face.color!==border.color) {
          const aPoints=junctionContourSamples(g,{c,start:h%2===0},face.id,node.original);
          const bPoints=junctionContourSamples(g,{c:before,start:previous%2!==0},face.id,node.original);
          if(!aPoints.length||!bPoints.length)continue;
          const u=unit(aPoints[0].x-node.x,aPoints[0].y-node.y),v=unit(bPoints[0].x-node.x,bPoints[0].y-node.y);
          score=-(u.x*v.x+u.y*v.y);

          // Binary links give coarser directions than coverage observations.
          // Independent straight supports above still protect real corners.

          if(score<(binary?.5:.8)-EPS)continue;
        }
        if(!positions.has(node.id)||score>positions.get(node.id).score)positions.set(node.id,{p,score});
      }
    }
    for(const [id,{p}] of positions) {
      const node=g.nodes.get(id);
      node.evidence=p;
      for(const c of incident.get(id)) {
        // A moved binary endpoint needs its adjacent edge-center links too;
        // retaining the old lattice corners can undo the recovered incident
        // order during fitting. Keep distant binary evidence unchanged.

        if(c.samples===c.raw) {
          const last=c.raw.length-1,samples=[c.raw[0]];
          const near=edge=>edge<=3&&positions.has(c.a.id)||edge>last-3&&positions.has(c.b.id);
          for(let edge=1;edge<=last;edge++) {
            const a=c.raw[edge-1],b=c.raw[edge];
            if(near(edge))samples.push(point((a.x+b.x)/2,(a.y+b.y)/2));
            if(!near(edge)||edge<last&&!near(edge+1))samples.push(b);
          }
          if(!same(samples[samples.length-1],c.raw[last]))samples.push(c.raw[last]);
          c.samples=samples;
        }
        if(c.a===node)c.samples[0]=p;
        if(c.b===node)c.samples[c.samples.length-1]=p;
      }
    }
  }
  function recoverJunctionSamples(g,faces,palette,data,ids) {
    // A lattice junction can lie farther from its true contour than a protected
    // thin paint's fitting allowance. Recover evidence before fitting, using
    // original RGB and independent source support; never increase that allowance.
    // The immutable raw graph remains available for topology and exact fallback.
    const incident=new Map();
    const boundaryEdges=new Uint32Array(faces.length);
    for(const c of g.chains)for(const id of [c.right,c.left])if(id>=0)boundaryEdges[id]+=c.raw.length-1;
    for(const c of g.chains)if(!c.freeLoop&&!c.closed&&c.samples!==c.raw)for(const [node,start] of [[c.a,true],[c.b,false]]) {
      if(node.out.length!==3||node.x<3||node.y<3||node.x>g.w-3||node.y>g.h-3)continue;
      if(!incident.has(node.id))incident.set(node.id,[]);
      incident.get(node.id).push({c,start,node,right:start?c.right:c.left,left:start?c.left:c.right});
    }
    // A short outer chain may stop at a second three-paint junction before it
    // reaches the support radius. Continue only across a unique high-contrast
    // interface that retains one original face on the same side for the whole
    // route. A low-contrast shade cut, a turn, or an ambiguous continuation
    // retains the ordinary local reconstruction.
    // Route screening uses lattice geometry; withheld RGB observations must
    // not also choose the training region through their sampled positions.
    const sourceRays=entry=>{
      const route=[entry],seen=new Set([entry.c.id]);
      let length=0,current=entry,sharedSide=null;
      for(let step=0;step<4;step++) {
        const points=current.c.raw;
        for(let i=1;i<points.length&&length<26;i++)length+=dist(points[i-1],points[i]);
        if(length>=26)break;
        const end=current.start?current.c.b:current.c.a;
        const choices=(incident.get(end.id)||[]).filter(next=>{
          if(seen.has(next.c.id))return false;
          if(sharedSide?next[sharedSide]!==entry[sharedSide]:next.left!==entry.left&&next.right!==entry.right)return false;
          const R=palette[faces[next.right]?.color]?.rgb,L=palette[faces[next.left]?.color]?.rgb;
          return R&&L&&R.reduce((sum,value,c)=>sum+sq(value-L[c]),0)>=sq(80);
        });
        if(choices.length!==1)break;
        const next=choices[0],nextPoints=next.c.raw;
        sharedSide??=next.left===entry.left?'left':'right';
        const before=sampleOffset(points,current.start?points.length-1:0,current.start?-3:3,false);
        const after=sampleOffset(nextPoints,next.start?0:nextPoints.length-1,next.start?3:-3,false);
        const a=unit(end.x-before.x,end.y-before.y),b=unit(after.x-end.x,after.y-end.y);
        if(a.x*b.x+a.y*b.y<.75)break;
        route.push(next);seen.add(next.c.id);current=next;
      }
      return route;
    };
    // Integrate each paint's wedge over square pixels. A junction is shared
    // evidence from all three paints; independently projecting its interfaces
    // cannot preserve either their common endpoint or a narrow paint's width.
    const clip=(poly,nx,ny,k)=>{
      const out=[];
      for(let i=0;i<poly.length;i++) {
        const a=poly[i],b=poly[(i+1)%poly.length],u=a.x*nx+a.y*ny-k,v=b.x*nx+b.y*ny-k;
        if(u>=0)out.push(a);
        if((u>=0)!==(v>=0)){const t=u/(u-v);out.push({x:a.x+t*(b.x-a.x),y:a.y+t*(b.y-a.y)});}
      }
      return out;
    };
    const wedge=(x,y,px,py,{a,b,complement})=>{
      let poly=[{x:x-px,y:y-py},{x:x+1-px,y:y-py},{x:x+1-px,y:y+1-py},{x:x-px,y:y+1-py}];
      poly=clip(poly,a.nx,a.ny,0);
      poly=clip(poly,-b.nx,-b.ny,0);
      let value=0;
      for(let i=0;i<poly.length;i++){const p=poly[i],q=poly[(i+1)%poly.length];value+=p.x*q.y-p.y*q.x;}
      value=Math.abs(value)/2;
      return complement?1-value:value;
    };
    const rayPixels=(entry,near,far,excluded=null)=>{
      const seen=new Set(),pixels=[];
      const last=entry.route[entry.route.length-1];
      for(const part of entry.route) {
        const raw=part.c.raw,R=palette[faces[part.right].color].rgb,L=palette[faces[part.left].color].rgb;
        const D=R.map((v,j)=>v-L[j]),den=D.reduce((sum,v)=>sum+v*v,0);
        const paint={R,L,D,den,limit:sq(Math.max(2,Math.sqrt(den/3)*.04))};
        for(let i=1;i<raw.length;i++) {
          const a=raw[part.start?i-1:raw.length-i],b=raw[part.start?i:raw.length-i-1];
          const x=(a.x+b.x)/2,y=(a.y+b.y)/2,d=dist({x,y},entry.node.original);
          if(d<near)continue;if(d>far)break;
          if(part!==entry&&dist({x,y},part.node.original)<1.75)continue;
          if(part!==last&&dist({x,y},(part.start?part.c.b:part.c.a).original)<1.75)continue;
          for(const sign of [-.5,.5]) {
            const px=Math.floor(x+sign*(a.y-b.y)),py=Math.floor(y+sign*(b.x-a.x)),p=py*g.w+px;
            if(seen.has(p))continue;seen.add(p);
            if(data[4*p+3]!==255||(ids[p]!==part.left&&ids[p]!==part.right))return null;
            if(excluded?.has(p))continue;
            pixels.push({id:p,x:px+.5,y:py+.5,rgb:[data[4*p],data[4*p+1],data[4*p+2]],paint});
          }
        }
      }
      return pixels;
    };
    const proposals=[];
    for(const entries of incident.values()) {
      if(entries.length!==3)continue;
      const node=entries[0].node,faceIds=[...new Set(entries.flatMap(e=>[e.right,e.left]))];
      if(faceIds.length!==3||faceIds.some(id=>id<0||faces[id].color<0))continue;
      if(new Set(faceIds.map(id=>faces[id].color)).size!==3)continue;
      // Match the existing narrow-network area/perimeter screen. Broad filled
      // regions and binary boundaries do not need this additional inference.
      if(!faceIds.some(id=>faces[id].size/Math.max(1,boundaryEdges[id])<=3))continue;
      let supported=true;
      for(const e of entries) {
        const samples=e.c.samples;
        // Match the local two-pixel source stencil. A farther ray sample can
        // already lie past the bend of a short, genuine shade termination.
        const q=sampleOffset(samples,e.start?0:samples.length-1,e.start?2:-2,false),direction=unit(q.x-node.x,q.y-node.y);
        if(dist(q,node.original)<1.5){supported=false;break;}
        e.rayPoint=q;
        e.angle=Math.atan2(direction.y,direction.x);
        e.support=null;
        const R=palette[faces[e.right].color].rgb,L=palette[faces[e.left].color].rgb;
        e.contrast=Math.sqrt(R.reduce((sum,v,j)=>sum+sq(v-L[j]),0));
        if(e.contrast<80)continue;
        e.route=sourceRays(e);
        const supportPoints=[];
        for(let k=0;k<e.route.length;k++) {
          const part=e.route[k],points=part.c.samples;
          for(let j=0;j<points.length;j++) {
            const q=points[part.start?j:points.length-1-j];
            const d=dist(q,node.original);
            if(d>8)break;
            if(d<1.75)continue;
            if(k&&dist(q,part.node.original)<1.75)continue;
            if(k<e.route.length-1&&dist(q,(part.start?part.c.b:part.c.a).original)<1.75)continue;
            supportPoints.push(q);
          }
        }
        if(supportPoints.length<4||dist(supportPoints[0],supportPoints[supportPoints.length-1])<2)continue;
        const fit=fitLineTLS(supportPoints);
        if(fit.rms<=.1&&fit.max<=.2)e.support=fit;
      }
      if(!supported)continue;
      const supports=entries.filter(e=>e.support).sort((a,b)=>b.contrast-a.contrast);
      if(supports.length<2)continue;
      // The first eight pixels propose directions only. Refine supported rays
      // from original two-paint area coverage farther from the junction, where
      // the third paint cannot bias a pairwise mixture. Off-mixture RGB rejects
      // the model; source samples beyond sixteen pixels remain withheld.
      const fitPixels=new Set();
      for(const e of supports) {
        const pixels=rayPixels(e,3,16);
        if(!pixels){supported=false;break;}
        const mixed=[];
        for(const p of pixels) {
          fitPixels.add(p.id);
          const {L,D,den}=p.paint;
          const coverage=D.reduce((sum,v,j)=>sum+(p.rgb[j]-L[j])*v,0)/den;
          // Every observation must lie near the finite segment, including pure
          // endpoints that supply no mixed-coverage point to the line fit.
          const nearest=clamp(coverage,0,1);
          if(D.reduce((sum,v,j)=>sum+sq(p.rgb[j]-L[j]-nearest*v),0)>9){supported=false;break;}
          if(coverage<=.01||coverage>=.99)continue;
          mixed.push({...p,coverage});
        }
        if(!supported||mixed.length<4||dist(mixed[0],mixed[mixed.length-1])<3){supported=false;break;}
        const original=e.support;
        for(let iteration=0;iteration<5;iteration++) {
          const sign=Math.cos(e.angle)*e.support.dx+Math.sin(e.angle)*e.support.dy<0?-1:1;
          const nx=-sign*e.support.dy,ny=sign*e.support.dx;
          const points=mixed.map(p=>{const d=boxCoverageDistance(p.coverage,Math.abs(nx),Math.abs(ny));return {x:p.x-nx*d,y:p.y-ny*d};});
          e.support=fitLineTLS(points);
        }
        if(e.support.rms>.1||e.support.max>.2||Math.abs(e.support.dx*original.dy-e.support.dy*original.dx)>.12){supported=false;break;}
        const sign=Math.cos(e.angle)*e.support.dx+Math.sin(e.angle)*e.support.dy<0?-1:1;
        e.angle=Math.atan2(sign*e.support.dy,sign*e.support.dx);
      }
      if(!supported)continue;
      let normal=null,fixed=null;
      // Among independent directions the largest determinant gives the
      // best-conditioned intersection. Keep the contrast order for ties.
      let [a,b]=supports;
      let independence=Math.abs(Math.sin(a.angle-b.angle));
      for(let i=0;i<supports.length;i++)for(let j=i+1;j<supports.length;j++) {
        const u=supports[i],v=supports[j],candidate=Math.abs(Math.sin(u.angle-v.angle));
        if(candidate>.35&&candidate>independence){a=u;b=v;independence=candidate;}
      }
      // Two independent supports identify their intersection. Opposite nearly
      // parallel supports identify only the common contour's normal position:
      // preserve the tangential paint-cut position even for well-separated RGB.
      // A curved third branch otherwise lets an accurate white edge conceal a
      // displaced shade termination. Near-collinear paint RGB adds no freedom.
      if(independence>.35)fixed=intersection(a.support,b.support);
      else if(Math.cos(a.angle-b.angle)<-.98)normal=unit(-Math.sin(a.angle)+Math.sin(b.angle),Math.cos(a.angle)-Math.cos(b.angle));
      else continue;
      if(fixed&&dist(fixed,node.original)>1.25)continue;
      entries.sort((a,b)=>a.angle-b.angle);
      if(entries.some((e,i)=>e.right!==entries[(i+1)%3].left))continue;
      const pixels=[];
      for(let y=node.y-2;y<node.y+2;y++)for(let x=node.x-2;x<node.x+2;x++) {
        const pixel=y*g.w+x,p=pixel*4;if(data[p+3]!==255||!faceIds.includes(ids[pixel])){supported=false;break;}
        if(sq(x+.5-node.x)+sq(y+.5-node.y)>2.6)continue;
        pixels.push({x,y,rgb:[data[p],data[p+1],data[p+2]]});
      }
      if(!supported)continue;
      const paint=entries.map(e=>palette[faces[e.right].color].rgb);
      const at=p=>[p.x,p.y,...entries.map(e=>e.support?e.angle:Math.atan2(e.rayPoint.y-p.y,e.rayPoint.x-p.x))];
      const initial=at(node.original);
      const rasterErrors=new Map();
      const rasterError=v=>{
        // For this node, at() determines all three angles from the position.
        const key=v[0]+','+v[1],cached=rasterErrors.get(key);
        if(cached!==undefined)return cached;
        const normals=entries.map((_,i)=>({nx:-Math.sin(v[i+2]),ny:Math.cos(v[i+2])}));
        const sectors=normals.map((a,i)=>{
          const j=(i+1)%3,b=normals[j];
          let span=v[j+2]-v[i+2];while(span<0)span+=TAU;while(span>=TAU)span-=TAU;
          return span>Math.PI?{a:b,b:a,complement:true}:{a,b,complement:false};
        });
        let error=0;
        for(const p of pixels) {
          const predicted=[0,0,0];
          for(let i=0;i<3;i++) {
            const weight=wedge(p.x,p.y,v[0],v[1],sectors[i]);
            for(let j=0;j<3;j++)predicted[j]+=weight*paint[i][j];
          }
          for(let j=0;j<3;j++)error+=sq(predicted[j]-p.rgb[j]);
        }
        error/=pixels.length*3;
        rasterErrors.set(key,error);
        return error;
      };
      const loss=v=>{
        if(Math.hypot(v[0]-node.x,v[1]-node.y)>1.25)return Infinity;
        let rotation=0;
        for(let i=0;i<3;i++) {
          const change=v[i+2]-initial[i+2];
          if(Math.abs(Math.atan2(Math.sin(change),Math.cos(change)))>.55)return Infinity;
          let span=v[(i+1)%3+2]-v[i+2];while(span<0)span+=TAU;
          if(span<.12||span>TAU-.12)return Infinity;
          rotation+=span;
        }
        // The three wedges must partition one full turn. Independent wrapped
        // span bounds alone can admit an inverted ray order that covers twice.
        if(Math.abs(rotation-TAU)>1e-8)return Infinity;
        let support=0;
        for(const e of supports) {
          const l=e.support;
          support+=sq(-(v[0]-l.x)*l.dy+(v[1]-l.y)*l.dx);
        }
        return rasterError(v)+100*support;
      };
      const extendedSupport=supports.some(e=>e.route.length>1);
      let value=at(fixed||node.original),error=loss(value);
      const originalError=loss(initial),originalRasterError=rasterError(initial);
      if(normal)for(const step of [.25,.125,.0625,.03125,.015625,.0078125,.00390625])for(let pass=0;pass<8;pass++) {
        let improved=false;
        for(const sign of [-1,1]) {
          const trial=at({x:value[0]+step*sign*normal.x,y:value[1]+step*sign*normal.y});
          const next=loss(trial);
          if(next+1e-9<error){value=trial;error=next;improved=true;}
        }
        if(!improved)break;
      }
      const position=point(value[0],value[1]);
      const sourceError=rasterError(value);
      // A lower regularized loss cannot pay for worse RGB evidence. Require a
      // separate source improvement and small absolute source residual as well.
      if(!Number.isFinite(error)||sourceError>9||sourceError>originalRasterError*.65||error>originalError*.65||dist(position,node.original)<.04)continue;
      if(supports.some(e=>Math.abs(-(position.x-e.support.x)*e.support.dy+(position.y-e.support.y)*e.support.dx)>.15))continue;
      // Pixels farther down each supported ray were withheld from the
      // junction fit. Their original RGB must independently support the same
      // square-pixel coverage model before it can replace lattice evidence.
      for(let i=0;i<entries.length;i++) {
        const e=entries[i];if(!e.support)continue;
        // Neighboring lattice edges on either side of radius 16 can touch the
        // same pixel. Count only RGB observations withheld across the whole node.
        const pixels=rayPixels(e,16,24,fitPixels);if(!pixels){supported=false;break;}
        const nx=-Math.sin(value[i+2]),ny=Math.cos(value[i+2]);
        const errors=new Map();
        for(const p of pixels) {
          const coverage=boxCoverage((p.x-position.x)*nx+(p.y-position.y)*ny,Math.abs(nx),Math.abs(ny));
          const {L,D}=p.paint,aggregate=errors.get(p.paint)||{sum:0,count:0};
          for(let channel=0;channel<3;channel++)aggregate.sum+=sq(p.rgb[channel]-L[channel]-coverage*D[channel]);
          aggregate.count++;errors.set(p.paint,aggregate);
        }
        // Every continued interface keeps its own contrast-dependent budget;
        // a stronger neighbor cannot pay for a weaker interface's source error.
        if(pixels.length<6)supported=false;
        for(const [paint,{sum,count}] of errors)if(sum/(count*3)>paint.limit)supported=false;
        if(!supported)break;
      }
      if(!supported)continue;
      const edits=[];
      for(let i=0;i<entries.length;i++) {
        const e=entries[i],dx=Math.cos(value[i+2]),dy=Math.sin(value[i+2]);
        const samples=e.c.samples,last=samples.length-1,changes=new Map([[e.start?0:last,position]]);
        // Only independently supported straight rays can replace their nearby
        // coverage samples. Keep the third branch's interior evidence, including
        // curved paint cuts, while updating its one shared endpoint.
        for(let step=1;e.support&&step<last;step++) {
          const j=e.start?step:last-step,q=samples[j];
          if(dist(q,node.original)>=2.25)break;
          const t=(q.x-position.x)*dx+(q.y-position.y)*dy;
          if(t<=.02){changes.set(j,null);continue;}
          const projected=point(position.x+t*dx,position.y+t*dy);
          if(dist(q,projected)>.85){supported=false;break;}
          changes.set(j,projected);
        }
        if(!supported)break;
        edits.push({e,changes});
      }
      if(supported)proposals.push({node,position,edits,extendedSupport});
    }
    // Every node observes the original crossings, including short chains it
    // shares with another junction. Commit accepted endpoint edits together.
    const chainChanges=new Map();
    for(const {node,position,edits,extendedSupport} of proposals) {
      node.evidence=position;
      for(const {e,changes} of edits) {
        const c=e.c;
        if(!e.support)c[e.start?'junctionOriginalA':'junctionOriginalB']=c.samples[e.start?0:c.samples.length-1];
        else if(extendedSupport)c[e.start?'junctionTangentA':'junctionTangentB']={x:Math.cos(e.angle)*(e.start?1:-1),y:Math.sin(e.angle)*(e.start?1:-1)};
        if(!chainChanges.has(c)){chainChanges.set(c,changes);continue;}
        const combined=chainChanges.get(c);
        for(const [index,p] of changes) {
          if(!combined.has(index)){combined.set(index,p);continue;}
          const other=combined.get(index);
          // On a short chain both ends can project the same interior sample.
          // Use its source crossing when the two projections or removals differ.
          if(p!==other&&!(p&&other&&same(p,other)))combined.set(index,c.samples[index]);
        }
      }
    }
    for(const [c,changes] of chainChanges) {
      const samples=[];
      for(let i=0;i<c.samples.length;i++) {
        const p=changes.has(i)?changes.get(i):c.samples[i];
        if(p)samples.push(p);
      }
      c.samples=samples;
    }
  }
  function boxCoverageDistance(coverage,a,b) {
    if(a<b)[a,b]=[b,a];
    if(b<1e-6)return a*(coverage-.5);
    const tail=b/(2*a);
    if(coverage<tail)return -(a+b)/2+Math.sqrt(2*a*b*coverage);
    if(coverage>1-tail)return (a+b)/2-Math.sqrt(2*a*b*(1-coverage));
    return a*(coverage-.5);
  }
  function boxCoverage(distance,a,b) {
    if(a<b)[a,b]=[b,a];
    if(b<1e-6)return clamp(.5+distance/a,0,1);
    if(distance<=-(a+b)/2)return 0;
    if(distance>=(a+b)/2)return 1;
    if(distance<-(a-b)/2)return sq(distance+(a+b)/2)/(2*a*b);
    if(distance>(a-b)/2)return 1-sq((a+b)/2-distance)/(2*a*b);
    return .5+distance/a;
  }

  function ringPoints(ring,chains,key='raw') {
    const out=[];
    for(const he of ring) {
      const p=chains[he>>1][key],last=p.length-1;
      for(let i=0;i<last;i++)out.push(p[he&1?last-i:i]);
    }
    if(out.length)out.push(out[0]);return out;
  }
  function rdpIndices(p,tol,first=0,last=p.length-1) {
    const keep=new Uint8Array(last-first+1);keep[0]=keep[keep.length-1]=1;
    const stack=[[first,last]];
    while(stack.length){const [a,b]=stack.pop();let md=tol,k=-1;
      for(let i=a+1;i<b;i++){const d=segmentDistance(p[i],p[a],p[b]);if(d>md){md=d;k=i;}}
      if(k>=0){keep[k-first]=1;stack.push([a,k],[k,b]);}}
    const indices=[];
    for(let i=0;i<keep.length;i++)if(keep[i])indices.push(first+i);
    return indices;
  }
  function fitLineTLS(p,anchor=null) {
    let x=0,y=0;for(const q of p){x+=q.x;y+=q.y;}x/=p.length;y/=p.length;
    if(anchor) {
      x=anchor.x;
      y=anchor.y;
    }
    let xx=0,xy=0,yy=0;for(const q of p){xx+=sq(q.x-x);xy+=(q.x-x)*(q.y-y);yy+=sq(q.y-y);}
    const theta=.5*Math.atan2(2*xy,xx-yy),dx=Math.cos(theta),dy=Math.sin(theta);
    let max=0,err=0;for(const q of p){const d=Math.abs(-(q.x-x)*dy+(q.y-y)*dx);max=Math.max(max,d);err+=d*d;}
    return {x,y,dx,dy,max,rms:Math.sqrt(err/p.length)};
  }
  function intersection(a,b) {
    const den=a.dx*b.dy-a.dy*b.dx;if(Math.abs(den)<1e-6)return null;
    const t=((b.x-a.x)*b.dy-(b.y-a.y)*b.dx)/den;
    return point(a.x+t*a.dx,a.y+t*a.dy);
  }
  const polylineTrees=new WeakMap();
  function pointBounds(p,lo=0,hi=p.length-1) {
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(let i=lo;i<=hi;i++) {
      const {x,y}=p[i];
      minX=Math.min(minX,x);maxX=Math.max(maxX,x);
      minY=Math.min(minY,y);maxY=Math.max(maxY,y);
    }
    return {minX,minY,maxX,maxY};
  }
  function polylineTree(p) {
    let root=polylineTrees.get(p);
    if(!root) {
      const build=(lo,hi)=>{
        if(hi-lo<=8)return {lo,hi,...pointBounds(p,lo,hi)};
        const mid=(lo+hi)>>1,left=build(lo,mid),right=build(mid,hi);
        return {lo,hi,left,right,minX:Math.min(left.minX,right.minX),minY:Math.min(left.minY,right.minY),
          maxX:Math.max(left.maxX,right.maxX),maxY:Math.max(left.maxY,right.maxY)};
      };
      root=build(0,p.length-1);polylineTrees.set(p,root);
    }
    return root;
  }
  function nearestPolyline(q,p,pointOut=null) {
    const hit=pointOut?{q:{}}:null;
    if(p.length<80) {
      let d=Infinity;
      for(let i=1;i<p.length;i++) {
        const candidate=segmentDistance(q,p[i-1],p[i],hit);
        if(candidate<d) {
          d=candidate;
          if(pointOut){pointOut.x=hit.q.x;pointOut.y=hit.q.y;}
        }
      }
      return d;
    }
    const root=polylineTree(p);
    let best=Infinity,bestIndex=Infinity;
    // Match the linear scan's distance units and first segment on equal distances.
    const distance=n=>Math.sqrt(sq(Math.max(n.minX-q.x,0,q.x-n.maxX))+sq(Math.max(n.minY-q.y,0,q.y-n.maxY)));
    const visit=(n,lower)=>{
      if(lower>best)return;
      if(!n.left) {
        for(let i=n.lo+1;i<=n.hi;i++) {
          const d=segmentDistance(q,p[i-1],p[i],hit);
          if(d<best||(pointOut&&d===best&&i-1<bestIndex)) {
            best=d;bestIndex=i-1;
            if(pointOut){pointOut.x=hit.q.x;pointOut.y=hit.q.y;}
          }
        }
        return;
      }
      const left=distance(n.left),right=distance(n.right);
      if(left<=right){visit(n.left,left);visit(n.right,right);}
      else {visit(n.right,right);visit(n.left,left);}
    };
    visit(root,0);return best;
  }
  function bidirectionalError(raw,poly,tol) {
    let sum=0;
    for(const q of raw){const d=nearestPolyline(q,poly);if(d>tol)return null;sum+=d*d;}
    // Reverse test avoids shortcutting a notch or skipping part of a loop.
    for(let i=1;i<poly.length;i++){
      const a=poly[i-1],b=poly[i],n=Math.max(1,Math.ceil(dist(a,b)/Math.max(.5,tol)));
      for(let k=0;k<=n;k++){const t=k/n,d=nearestPolyline({x:a.x+t*(b.x-a.x),y:a.y+t*(b.y-a.y)},raw);if(d>tol)return null;}
    }
    return {rms:Math.sqrt(sum/raw.length)};
  }
  function fitPolygon(raw,tol,maxSides=64) {
    if(raw.length<5)return null;
    const p=raw.slice(0,-1);let a=0;
    for(let i=1;i<p.length;i++)if(p[i].x<p[a].x||(p[i].x===p[a].x&&p[i].y<p[a].y))a=i;
    const r=p.slice(a).concat(p.slice(0,a));r.push(r[0]);let b=1;
    for(let i=2;i<r.length-1;i++)if(dist2(r[0],r[i])>dist2(r[0],r[b]))b=i;
    const seedTol=Math.max(2.2,tol*2.2);
    // Coarse proposals are refitted to all source samples, then tested at the actual tolerance.
    const inds=rdpIndices(r,seedTol,0,b),rest=rdpIndices(r,seedTol,b,r.length-1);
    inds.pop();
    for(let i=0;i<rest.length-1;i++)inds.push(rest[i]);
    // Eliminate arbitrary cycle start points and tiny raster stair steps.
    let changed=true;
    while(changed&&inds.length>3){changed=false;
      for(let j=0;j<inds.length;j++){
        const i0=inds[(j+inds.length-1)%inds.length],i1=inds[(j+1)%inds.length];
        let t=i0;
        while(t!==i1&&segmentDistance(r[t],r[i0],r[i1])<=seedTol)t=(t+1)%(r.length-1);
        if(t===i1){inds.splice(j,1);changed=true;break;}
      }
    }
    if(inds.length<3||inds.length>maxSides)return null;
    const lines=[];
    for(let j=0;j<inds.length;j++){
      const pts=[],i0=inds[j],i1=inds[(j+1)%inds.length];for(let t=i0;;t=(t+1)%(r.length-1)){pts.push(r[t]);if(t===i1)break;}
      if(pts.length<3)return null;const trim=pts.length>12?2:pts.length>6?1:0;const f=fitLineTLS(trim?pts.slice(trim,-trim):pts);
      if(f.rms>Math.max(.48,tol*.45))return null;
      lines.push(f);
    }
    const verts=[];
    for(let j=0;j<lines.length;j++){
      const v=intersection(lines[(j+lines.length-1)%lines.length],lines[j]);if(!v)return null;verts.push(v);
    }
    for(let j=0;j<verts.length;j++){
      const a=verts[(j+verts.length-1)%verts.length],b=verts[j],c=verts[(j+1)%verts.length];
      if(dist(a,b)<2||dist(b,c)<2)return null;
      const turn=Math.acos(clamp(((b.x-a.x)*(c.x-b.x)+(b.y-a.y)*(c.y-b.y))/(dist(a,b)*dist(b,c)),-1,1));
      if(turn<.24)return null;

      // Distance alone lets short chords polygonize a smooth arc. A proposed
      // vertex also needs turning in its local source neighborhood, measured
      // on the contour rather than at the support-line intersection.
      let nearest=0;
      for(let i=1;i<p.length;i++)if(dist2(p[i],b)<dist2(p[nearest],b))nearest=i;
      const radius=Math.max(3,Math.min(5,2+tol*2));
      const before=sampleOffset(raw,nearest,-radius,true),after=sampleOffset(raw,nearest,radius,true),q=p[nearest];
      const incoming=unit(q.x-before.x,q.y-before.y),outgoing=unit(after.x-q.x,after.y-q.y);
      const localTurn=Math.acos(clamp(incoming.x*outgoing.x+incoming.y*outgoing.y,-1,1));
      if(localTurn<turn*.5)return null;
    }
    let poly=[...verts,verts[0]],err=bidirectionalError(raw,poly,tol);if(!err)return null;
    // Axis-aligned rectangles get exact, common horizontal/vertical supports.
    if(verts.length===4){
      const xs=verts.map(p=>p.x),ys=verts.map(p=>p.y),box=[point(Math.min(...xs),Math.min(...ys)),point(Math.max(...xs),Math.min(...ys)),point(Math.max(...xs),Math.max(...ys)),point(Math.min(...xs),Math.max(...ys))];
      if(area(poly)<0)box.reverse();const closed=[...box,box[0]],be=bidirectionalError(raw,closed,tol);
      if(be&&be.rms<=err.rms+.12){poly=closed;err=be;}
    }
    return {points:poly,error:err};
  }
  function fitCircle(p) {
    if(p.length<6)return null;let mx=0,my=0;for(const q of p){mx+=q.x;my+=q.y;}mx/=p.length;my/=p.length;
    let xx=0,xy=0,yy=0,xz=0,yz=0;
    for(const q of p){const x=q.x-mx,y=q.y-my,z=x*x+y*y;xx+=x*x;xy+=x*y;yy+=y*y;xz+=x*z;yz+=y*z;}
    const den=xx*yy-xy*xy;if(Math.abs(den)<1e-8)return null;
    let cx=mx+(xz*yy-yz*xy)/(2*den),cy=my+(yz*xx-xz*xy)/(2*den),r=p.reduce((s,q)=>s+Math.hypot(q.x-cx,q.y-cy),0)/p.length;
    // Geometric least squares refinement (rather than just algebraic error).
    for(let it=0;it<4;it++){
      const equations=normalEquations(3);
      for(const q of p) {
        const dx=cx-q.x,dy=cy-q.y,d=Math.hypot(dx,dy);
        if(d>=1e-9)equations.add([dx/d,dy/d,-1],r-d);
      }
      const delta=equations.solution();if(!delta)break;cx+=delta[0];cy+=delta[1];r+=delta[2];
    }
    if(!(r>1)||!Number.isFinite(r))return null;return {cx:snap(cx),cy:snap(cy),rx:snap(r),ry:snap(r),angle:0};
  }
  function fitEllipseModels(p) {
    if(p.length<12)return [];let mx=0,my=0;for(const q of p){mx+=q.x;my+=q.y;}mx/=p.length;my/=p.length;
    const scale=Math.sqrt(p.reduce((v,q)=>v+sq(q.x-mx)+sq(q.y-my),0)/p.length);if(scale<2)return [];
    const equations=normalEquations(5);
    for(const q of p) {
      const x=(q.x-mx)/scale,y=(q.y-my)/scale;
      equations.add([x*x,x*y,y*y,x,y],1);
    }
    const coef=equations.solution();if(!coef)return [];const [A,B,C,D,E]=coef,det=A*C-B*B/4;
    if(det<=1e-10||A+C<=0)return [];
    const xc=(-C*D+B*E/2)/(2*det),yc=(B*D/2-A*E)/(2*det),k=1+A*xc*xc+B*xc*yc+C*yc*yc;
    const t=Math.sqrt(sq(A-C)+B*B),e1=(A+C-t)/2,e2=(A+C+t)/2;if(e1<=0||k<=0)return [];
    const rx=scale*Math.sqrt(k/e1),ry=scale*Math.sqrt(k/e2);
    if(rx/ry>20)return [];
    const theta=.5*Math.atan2(B,A-C)+Math.PI/2,degrees=snap(theta*180/Math.PI);
    const model={cx:snap(mx+scale*xc),cy:snap(my+scale*yc),rx:snap(rx),ry:snap(ry),angle:degrees*Math.PI/180};
    if(Math.abs(Math.sin(2*theta))>=.015)return [model];
    // Prefer the aligned model only when it passes the caller's geometry checks.
    const quarter=Math.round(theta/(Math.PI/2)),aligned={...model,angle:0};
    if(quarter%2)[aligned.rx,aligned.ry]=[aligned.ry,aligned.rx];
    return degrees===quarter*90?[aligned]:[aligned,model];
  }
  function ellipsePoint(m,t) {const c=Math.cos(m.angle),s=Math.sin(m.angle);return {x:m.cx+m.rx*Math.cos(t)*c-m.ry*Math.sin(t)*s,y:m.cy+m.rx*Math.cos(t)*s+m.ry*Math.sin(t)*c};}
  function ellipseResidual(m,p) {
    const dx=p.x-m.cx,dy=p.y-m.cy,c=Math.cos(m.angle),s=Math.sin(m.angle),u=c*dx+s*dy,v=-s*dx+c*dy;
    const f=sq(u/m.rx)+sq(v/m.ry)-1,g=2*Math.hypot(u/sq(m.rx),v/sq(m.ry));return g>1e-12?Math.abs(f/g):Infinity;
  }
  function ellipseFitsBounds(m,n,bounds,tol) {
    if(!Number.isFinite(n))return false;
    const co=Math.cos(m.angle),si=Math.sin(m.angle),sagitta=2*sq(Math.sin(Math.PI/(2*n)));
    const fits=(center,extent,lo,hi)=>{
      // The closest sampled parameter can be π/n from the continuous extremum.
      const roundoff=16*Number.EPSILON*Math.max(1,Math.abs(center),extent,Math.abs(lo),Math.abs(hi));
      const margin=tol+extent*sagitta+roundoff;
      return Math.abs(center-extent-lo)<=margin&&Math.abs(center+extent-hi)<=margin;
    };
    return fits(m.cx,Math.hypot(m.rx*co,m.ry*si),bounds.minX,bounds.maxX)&&
      fits(m.cy,Math.hypot(m.rx*si,m.ry*co),bounds.minY,bounds.maxY);
  }
  function closedPrimitive(raw,tol) {
    const p=raw.slice(0,-1);if(p.length<10)return null;
    const bounds=pointBounds(p);
    const validate=(m,type)=>{
      const limit=Math.min(m.rx,m.ry)<6?Math.min(tol,.22):tol;
      const n=Math.max(40,Math.ceil(TAU*Math.max(m.rx,m.ry)/1.5));
      if(!ellipseFitsBounds(m,n,bounds,limit)||p.some(q=>ellipseResidual(m,q)>tol))return null;
      const poly=[];
      for(let i=0;i<n;i++)poly.push(ellipsePoint(m,TAU*i/n));
      poly.push(poly[0]);
      if(!bidirectionalError(raw,poly,limit))return null;
      const sweep=area(raw)>0?1:0,delta=sweep?Math.PI:-Math.PI;
      // Use endpoints derived from the rounded model for equivalent SVG shapes.
      const a=ellipsePoint(m,0),b=ellipsePoint(m,Math.PI);
      if(m.angle===0){a.x=m.cx+m.rx;a.y=m.cy;b.x=m.cx-m.rx;b.y=m.cy;}
      const arcs=[{type:'A',a,b,...m,sweep,large:0,start:0,delta},
        {type:'A',a:b,b:a,...m,sweep,large:0,start:delta,delta}];
      return {type,model:m,segments:arcs};
    };
    const circle=fitCircle(p);
    if(circle) {
      const fit=validate(circle,'circle');if(fit)return fit;
    }
    for(const model of fitEllipseModels(p)) {
      const fit=validate(model,'ellipse');if(fit)return fit;
    }
    return null;
  }
  function arcFit(p,tol) {
    if(p.length<7||dist(p[0],p[p.length-1])<2)return null;
    const a=p[0],b=p[p.length-1],chord=dist(a,b),mid={x:(a.x+b.x)/2,y:(a.y+b.y)/2},nx=-(b.y-a.y)/chord,ny=(b.x-a.x)/chord;
    // Endpoints are fixed network vertices. Solve the circle on their bisector.
    let numerator=0,denominator=0;
    for(const q of p){const x=q.x-mid.x,y=q.y-mid.y,k=x*x+y*y-chord*chord/4,v=2*(x*nx+y*ny);numerator+=k*v;denominator+=v*v;}
    if(denominator<1e-8)return null;let t=numerator/denominator;
    for(let iter=0;iter<4;iter++){
      const cx=mid.x+t*nx,cy=mid.y+t*ny,r=Math.hypot(chord/2,t);let num=0,den=0;
      for(const q of p){const d=Math.hypot(q.x-cx,q.y-cy),e=d-r,j=((cx-q.x)*nx+(cy-q.y)*ny)/Math.max(d,1e-8)-t/r;num+=e*j;den+=j*j;}
      if(den<1e-10)break;t-=num/den;
    }
    const cx=mid.x+t*nx,cy=mid.y+t*ny,r=Math.hypot(chord/2,t);if(r>1e7)return null;
    let last=Math.atan2(a.y-cy,a.x-cx),total=0,forward=0,backward=0,max=0;
    for(let i=1;i<p.length;i++){
      const q=p[i],angle=Math.atan2(q.y-cy,q.x-cx);let d=angle-last;while(d>Math.PI)d-=TAU;while(d<-Math.PI)d+=TAU;
      total+=d;if(d>0)forward+=d;else if(d<0)backward-=d;
      last=angle;max=Math.max(max,Math.abs(Math.hypot(q.x-cx,q.y-cy)-r));
    }
    if(max>tol||Math.abs(total)<.20||Math.abs(total)>TAU-.05)return null;
    const backtrack=total>0?backward:forward;
    if(backtrack*r>Math.max(2,tol*4))return null;
    // Near a diameter, radius rounding can move the reconstructed center much
    // farther than the radius increment. SVG numbers retain full precision.
    const radius=r,height=Math.sqrt(Math.max(0,radius*radius-chord*chord/4)),sign=Math.sign(t)||1;
    const rcx=mid.x+sign*height*nx,rcy=mid.y+sign*height*ny;
    const st=Math.atan2(a.y-rcy,a.x-rcx),en=Math.atan2(b.y-rcy,b.x-rcx);let delta=en-st;
    if(total>0){while(delta<=0)delta+=TAU;}else{while(delta>=0)delta-=TAU;}
    const seg={type:'A',a,b,cx:rcx,cy:rcy,rx:radius,ry:radius,angle:0,sweep:delta>0?1:0,large:Math.abs(delta)>Math.PI?1:0,start:st,delta};
    const flat=flatten([seg],.0125);if(!bidirectionalError(p,flat,tol))return null;
    return seg;
  }
  function ellipseArcFit(p,tol,ta=null,tb=null) {
    if(p.length<18||dist(p[0],p[p.length-1])<5)return null;
    for(const model of fitEllipseModels(p)) {
      if(Math.max(model.rx,model.ry)/Math.min(model.rx,model.ry)>12)return null;
      const segment=ellipseArcFromModel(p,tol,model,ta,tb);
      if(segment)return segment;
    }
    return null;
  }
  function ellipseArcFromModel(p,tol,model,ta,tb) {
    const a=p[0],b=p[p.length-1],co=Math.cos(model.angle),si=Math.sin(model.angle);
    const dx=(b.x-a.x)/2,dy=(b.y-a.y)/2,u=(co*dx+si*dy)/model.rx,v=(-si*dx+co*dy)/model.ry,l=u*u+v*v;
    if(l<.001||!Number.isFinite(l))return null;
    // A rounded fitted ellipse can place its endpoints just beyond a diameter.
    // The smallest uniform radius expansion makes their midpoint a valid center,
    // preserving the axis ratio; the ordinary geometry gates still decide acceptance.
    if(l>1){const scale=Math.sqrt(l);model={...model,rx:model.rx*scale,ry:model.ry*scale};}
    const height=l>=1?0:Math.sqrt((1-l)/l),mx=(a.x+b.x)/2,my=(a.y+b.y)/2;
    let best=null;
    // Antipodal endpoints leave one possible center, exactly at the midpoint.
    for(const sign of height===0?[1]:[-1,1]) {
      const ox=-v*height*sign*model.rx,oy=u*height*sign*model.ry;
      const m={...model,cx:mx+co*ox-si*oy,cy:my+si*ox+co*oy};
      const param=q=>Math.atan2((-si*(q.x-m.cx)+co*(q.y-m.cy))/m.ry,(co*(q.x-m.cx)+si*(q.y-m.cy))/m.rx);
      let last=param(a),start=last,total=0,forward=0,backward=0;
      for(let i=1;i<p.length;i++) {
        const t=param(p[i]);let d=t-last;while(d>Math.PI)d-=TAU;while(d<-Math.PI)d+=TAU;
        total+=d;if(d>0)forward+=d;else if(d<0)backward-=d;last=t;
      }
      if(Math.abs(total)<.55||Math.abs(total)>TAU-.1)continue;
      const back=total>0?backward:forward;
      if(back*Math.min(m.rx,m.ry)>Math.max(2,tol*3))continue;
      const s={type:'A',a,b,...m,start,delta:total,sweep:total>0?1:0,large:Math.abs(total)>Math.PI?1:0};
      if(!tangentsAgree(s,ta,tb))continue;
      const error=bidirectionalError(p,flatten([s],.025),tol);
      if(error&&(!best||error.rms<best.error.rms))best={segment:s,error};
    }
    return best?.segment||null;
  }

  function roundedRectangle(raw,tol) {
    if(raw.length<24)return null;
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(const p of raw){minX=Math.min(minX,p.x);minY=Math.min(minY,p.y);maxX=Math.max(maxX,p.x);maxY=Math.max(maxY,p.y);}
    const cx=(minX+maxX)/2,cy=(minY+maxY)/2,hw=(maxX-minX)/2,hh=(maxY-minY)/2,limit=Math.min(hw,hh);
    if(limit<2.5)return null;
    const error=r=>{
      let sum=0;for(const p of raw){const x=Math.abs(p.x-cx)-(hw-r),y=Math.abs(p.y-cy)-(hh-r),d=Math.hypot(Math.max(x,0),Math.max(y,0))+Math.min(Math.max(x,y),0)-r;sum+=d*d;}return sum/raw.length;
    };
    let lo=0,hi=limit;
    for(let it=0;it<26;it++){const a=lo+(hi-lo)/3,b=hi-(hi-lo)/3;if(error(a)<error(b))hi=b;else lo=a;}
    let r=snap((lo+hi)/2);if(limit-r<.08)r=limit;
    if(r<1.4||error(r)>sq(Math.max(.25,tol*.55)))return null;
    const points=[{x:minX+r,y:minY},{x:maxX-r,y:minY},{x:maxX,y:minY+r},{x:maxX,y:maxY-r},{x:maxX-r,y:maxY},{x:minX+r,y:maxY},{x:minX,y:maxY-r},{x:minX,y:minY+r}];
    const centers=[{x:maxX-r,y:minY+r},{x:maxX-r,y:maxY-r},{x:minX+r,y:maxY-r},{x:minX+r,y:minY+r}];
    const ss=[];
    for(let i=0;i<4;i++) {
      const a=points[2*i],b=points[2*i+1],c=points[(2*i+2)%8];if(!same(a,b))ss.push(line(a,b));
      ss.push({type:'A',a:b,b:c,cx:centers[i].x,cy:centers[i].y,rx:r,ry:r,angle:0,start:-Math.PI/2+i*Math.PI/2,delta:Math.PI/2,sweep:1,large:0});
    }
    const tested=bidirectionalError(raw,flatten(ss,.025),tol);if(!tested)return null;
    const segments=area(raw)<0?ss.slice().reverse().map(reverse):ss;
    return {type:'roundedRect',model:{x:minX,y:minY,width:maxX-minX,height:maxY-minY,r},segments,error:tested};
  }

  function fitCapsule(raw,tol) {
    if(raw.length<24)return null;
    const p=raw.slice(0,-1),axis=fitLineTLS(p);
    let angle=Math.atan2(axis.dy,axis.dx),cx=axis.x,cy=axis.y;
    let minU=Infinity,maxU=-Infinity,minV=Infinity,maxV=-Infinity;
    for(const q of p) {
      const u=(q.x-cx)*axis.dx+(q.y-cy)*axis.dy;
      const v=-(q.x-cx)*axis.dy+(q.y-cy)*axis.dx;
      minU=Math.min(minU,u);
      maxU=Math.max(maxU,u);
      minV=Math.min(minV,v);
      maxV=Math.max(maxV,v);
    }
    let radius=(maxV-minV)/2,halfLength=(maxU-minU)/2-radius;
    if(!(radius>0&&halfLength>0)||!Number.isFinite(radius)||!Number.isFinite(halfLength))return null;
    cx+=axis.dx*(minU+maxU)/2-axis.dy*(minV+maxV)/2;
    cy+=axis.dy*(minU+maxU)/2+axis.dx*(minV+maxV)/2;

    // Fit distance to a finite centerline, including both circular caps. The
    // lattice's extreme corners otherwise bias the width and axis with rotation.
    for(let iteration=0;iteration<10;iteration++) {
      const co=Math.cos(angle),si=Math.sin(angle),rows=[],values=[];
      for(const q of p) {
        const u=(q.x-cx)*co+(q.y-cy)*si,v=-(q.x-cx)*si+(q.y-cy)*co;
        const beyond=Math.max(0,Math.abs(u)-halfLength),distance=Math.hypot(beyond,v);
        if(distance<1e-8)return null;
        const du=Math.sign(u)*beyond/distance,dv=v/distance;
        rows.push([-du*co+dv*si,-du*si-dv*co,du*v-dv*u,-beyond/distance,-1]);
        values.push(radius-distance);
      }
      const step=leastSquares(rows,values,5);
      if(!step||step.some(v=>!Number.isFinite(v))||Math.abs(step[2])>.25)return null;
      cx+=step[0];
      cy+=step[1];
      angle+=step[2];
      halfLength+=step[3];
      radius+=step[4];
      if(!(radius>0&&halfLength>0)||!Number.isFinite(radius)||!Number.isFinite(halfLength))return null;
      if(Math.max(...step.map(Math.abs))<1e-6)break;
    }

    // The initializer and intermediate iterates need not meet the final aspect
    // threshold. Apply the original physical limits to the converged model.
    if(radius<2.5||halfLength<radius*.5)return null;
    const co=Math.cos(angle),si=Math.sin(angle);
    radius=snap(radius);
    const a={x:cx-halfLength*co,y:cy-halfLength*si},b={x:cx+halfLength*co,y:cy+halfLength*si};
    const offset=(center,sign)=>({x:center.x-sign*radius*si,y:center.y+sign*radius*co});
    const a0=offset(a,-1),b0=offset(b,-1),a1=offset(a,1),b1=offset(b,1);
    const arc=(center,start,end,theta)=>({type:'A',a:start,b:end,cx:center.x,cy:center.y,rx:radius,ry:radius,angle:0,start:theta,delta:Math.PI,sweep:1,large:0});
    const segments=[line(a0,b0),arc(b,b0,b1,angle-Math.PI/2),line(b1,a1),arc(a,a1,a0,angle+Math.PI/2)];
    const error=bidirectionalError(raw,flatten(segments,.0125),Math.min(tol,.85));
    if(!error||error.rms>Math.min(.45,tol*.55))return null;
    return {segments:area(raw)<0?segments.reverse().map(reverse):segments,error};
  }

  function cubicPoint(s,t) {
    const v=1-t;return {x:v*v*v*s.a.x+3*v*v*t*s.c1.x+3*v*t*t*s.c2.x+t*t*t*s.b.x,y:v*v*v*s.a.y+3*v*v*t*s.c1.y+3*v*t*t*s.c2.y+t*t*t*s.b.y};
  }
  function unit(x,y) {const d=Math.hypot(x,y);return d>1e-12?{x:x/d,y:y/d}:{x:1,y:0};}
  function sampleOffset(p,i,offset,closed=false) {
    const n=closed?p.length-1:p.length,sign=offset<0?-1:1;let remaining=Math.abs(offset),a=p[i],j=i;
    for(let step=0;step<n;step++) {
      let k=j+sign;if(closed)k=(k+n)%n;else if(k<0||k>=n)return a;
      const b=p[k],d=dist(a,b);if(d>=remaining&&d>0){const t=remaining/d;return {x:a.x+t*(b.x-a.x),y:a.y+t*(b.y-a.y)};}
      remaining-=d;j=k;a=b;
    }
    return a;
  }
  function tangentAt(p,i,radius=8,closed=false) {
    // Quadratic regression over several pixels, not the next raster stair step.
    // Positive parameter always follows the contour, even at the right endpoint.
    // A closed regression must not wrap beyond its opposite point. Long loops
    // stop this length scan as soon as the requested window is known to fit.
    if(closed) {
      let length=0;
      for(let j=1;j<p.length&&length<2*radius;j++)length+=dist(p[j-1],p[j]);
      if(length<2*radius)radius=length/2;
      if(radius<=1e-12)return {x:1,y:0};
    }
    const rows=[],xs=[],ys=[];
    for(let k=-4;k<=4;k++) {
      const s=radius*k/4;
      if(!closed&&((i===0&&s<0)||(i===p.length-1&&s>0)))continue;
      const q=sampleOffset(p,i,s,closed),w=Math.sqrt(Math.exp(-sq(s/radius)));
      rows.push([w,w*s/radius,w*sq(s/radius)]);xs.push(w*q.x);ys.push(w*q.y);
    }
    const x=leastSquares(rows,xs,3),y=leastSquares(rows,ys,3);
    if(x&&y&&Math.hypot(x[1],y[1])>1e-6)return unit(x[1],y[1]);
    const a=sampleOffset(p,i,-radius,closed),b=sampleOffset(p,i,radius,closed);return unit(b.x-a.x,b.y-a.y);
  }
  function findCorners(p,closed,tol) {
    const n=closed?p.length-1:p.length,candidates=[],small=Math.max(3,Math.min(5,2+tol*2)),large=small*2.5;
    const turn=(a,b,c)=>{
      const u=unit(b.x-a.x,b.y-a.y),v=unit(c.x-b.x,c.y-b.y);
      return Math.acos(clamp(u.x*v.x+u.y*v.y,-1,1));
    };
    let arclength=0;const positions=[0];for(let i=1;i<n;i++){arclength+=dist(p[i-1],p[i]);positions.push(arclength);}
    const length=arclength+(closed?dist(p[n-1],p[0]):0);
    for(let i=0;i<n;i++) {
      // A paint junction may lie only a few pixels from a real corner.
      // Clipped support still measures its turn; skipping the whole support
      // radius forces that corner into a smooth curve and creates a bulge.

      if(!closed&&(positions[i]<1.5||length-positions[i]<1.5))continue;
      const a=turn(sampleOffset(p,i,-small,closed),p[i],sampleOffset(p,i,small,closed));
      if(a<.70)continue;
      const b=turn(sampleOffset(p,i,-large,closed),p[i],sampleOffset(p,i,large,closed));
      // Truncated support makes shallow turns ambiguous. Near an endpoint,
      // require a sharp turn that remains concentrated at the larger scale.

      if(!closed&&(positions[i]<large||length-positions[i]<large)&&(a<1.2||a<b*.8))continue;
      // A corner concentrates its turning at both scales. A smooth, tight bend
      // accumulates angle with scale; it should not become a spurious cusp.
      if(b>.80&&a>b*.65)candidates.push({i,score:a+.25*b,s:positions[i]});
    }
    // Keep contour order for local suppression; score order only chooses the
    // winner. Each candidate belongs to at most two accepted neighborhoods.
    const ranked=candidates.map((_,i)=>i).sort((a,b)=>candidates[b].score-candidates[a].score);
    const blocked=new Uint8Array(candidates.length),accepted=[];
    for(const index of ranked)if(!blocked[index]) {
      const a=candidates[index];accepted.push(a.i);blocked[index]=1;
      for(const direction of [-1,1])for(let step=1;step<candidates.length;step++) {
        let j=index+direction*step;
        if(closed)j=(j+candidates.length)%candidates.length;
        else if(j<0||j>=candidates.length)break;
        let distance=direction*(candidates[j].s-a.s);
        if(closed&&distance<0)distance+=length;
        if(distance>large)break;
        blocked[j]=1;
      }
    }
    return accepted.sort((a,b)=>a-b);
  }
  const coordinateBits=new DataView(new ArrayBuffer(8));
  /** @param {number[]} values @returns {bigint[]} */
  function scaledIntegers(values) {
    // Every finite binary64 coordinate is a signed integer times a power of
    // two. One common exponent also preserves unsnapped projected endpoints.
    const parts=values.map(value=>{
      coordinateBits.setFloat64(0,value);
      const bits=coordinateBits.getBigUint64(0),exponent=Number((bits>>52n)&2047n);
      const significand=(bits&0xfffffffffffffn)|(exponent?1n<<52n:0n);
      return {mantissa:value<0?-significand:significand,exponent:significand===0n?2048:Math.max(1,exponent)};
    });
    const common=Math.min(...parts.map(p=>p.exponent));
    return parts.map(p=>p.mantissa<<BigInt(p.exponent-common));
  }
  function exactCubicSelfIntersects(s) {
    const [x,y,hx,hy,kx,ky,zx,zy]=scaledIntegers([s.a.x,s.a.y,s.c1.x,s.c1.y,s.c2.x,s.c2.y,s.b.x,s.b.y]);
    const x0=hx-x,x1=kx-hx,x2=zx-kx,y0=hy-y,y1=ky-hy,y2=zy-ky;
    const ax=x0-2n*x1+x2,ay=y0-2n*y1+y2,bx=3n*(x1-x0),by=3n*(y1-y0);
    const cx=3n*x0,cy=3n*y0,d=ax*by-ay*bx,sum=ay*cx-ax*cy,k=bx*cy-by*cx;
    if(d===0n) {
      if(sum!==0n||k!==0n)return false;
      // On a line, a change of sign of the quadratic derivative retraces the
      // curve. Opposing middle and endpoint controls meet at a stationary
      // point when their squared/product terms are equal.
      const [first,middle,last]=(x0||x1||x2)?[x0,x1,x2]:[y0,y1,y2];
      return first*last<0n||(middle*(first||last)<0n&&middle*middle>first*last);
    }
    if(x===zx&&y===zy)return false; // The ordinary closure is the unique pair.
    // Divide B(u)-B(v) by u-v. For the two parameters, sum=d(u+v)
    // and product=d²uv. Check the discriminant and both ends of [0,1].
    if(sum*d<=0n||(2n*d-sum)*d<=0n)return false;
    const product=sum*sum-k*d;
    return sum*sum>4n*product&&product>=0n&&d*d-sum*d+product>=0n;
  }
  function cubicSelfIntersects(s) {
    const x0=s.c1.x-s.a.x,y0=s.c1.y-s.a.y,x1=s.c2.x-s.c1.x,y1=s.c2.y-s.c1.y;
    const x2=s.b.x-s.c2.x,y2=s.b.y-s.c2.y;
    // A strictly progressing coordinate distinguishes every pair of parameters.
    if((s.a.x<s.b.x&&Math.min(x0,x1,x2)>=0)||(s.a.x>s.b.x&&Math.max(x0,x1,x2)<=0)||
       (s.a.y<s.b.y&&Math.min(y0,y1,y2)>=0)||(s.a.y>s.b.y&&Math.max(y0,y1,y2)<=0))return false;
    const x=s.b.x-s.a.x,y=s.b.y-s.a.y;
    const m=Math.max(Math.abs(x0),Math.abs(y0),Math.abs(x1),Math.abs(y1),Math.abs(x2),Math.abs(y2),Math.abs(x),Math.abs(y));
    if(m>=2**-200&&m<=2**200) {
      const left=x0*y1-y0*x1,outer=x0*y2-y0*x2,right=x1*y2-y1*x2;
      // Each cross has absolute error below 16εm², including edge subtraction.
      // A sum of three crosses stays below areaError. Squares and products of
      // crosses in the discriminant and endpoint tests stay below productError.
      const m2=m*m,areaError=64*Number.EPSILON*m2,productError=512*Number.EPSILON*m2*m2;
      const disc=4*left*right-outer*outer,d=outer-(left+right);
      if(disc < -productError)return false;
      if(Math.abs(d)>areaError) {
        if(s.a.x===s.b.x&&s.a.y===s.b.y)return false;
        // The two sums are proportional to u+v and 2-u-v. The endpoint
        // products are proportional to uv and (1-u)(1-v), respectively.
        const direction=Math.sign(d),sum=Math.min(direction*(outer-2*left),direction*(outer-2*right));
        if(sum < -areaError)return false;
        const first=x0*y-y0*x,last=x*y2-y*x2;
        const product=Math.min(first*first-3*left*last,last*last-3*right*first);
        if(product < -productError)return false;
        if(disc>productError&&sum>areaError&&product>productError)return true;
      }
    }
    return exactCubicSelfIntersects(s);
  }
  function constrainedCubic(p,ta,tb,tol) {
    const a=p[0],b=p[p.length-1],ts=[0];let length=0;
    for(let i=1;i<p.length;i++){length+=dist(p[i-1],p[i]);ts.push(length);}
    if(length<1e-10)return null;for(let i=1;i<ts.length;i++)ts[i]/=length;
    let best=null;
    for(let iteration=0;iteration<12;iteration++) {
      let aa=0,ab=0,bb=0,ra=0,rb=0;
      for(let i=0;i<p.length;i++) {
        const t=ts[i],v=1-t,A=3*v*v*t,B=3*v*t*t;
        const ax=A*ta.x,ay=A*ta.y,bx=-B*tb.x,by=-B*tb.y;
        const x=p[i].x-(v*v*v+A)*a.x-(t*t*t+B)*b.x,y=p[i].y-(v*v*v+A)*a.y-(t*t*t+B)*b.y;
        aa+=ax*ax+ay*ay;ab+=ax*bx+ay*by;bb+=bx*bx+by*by;ra+=ax*x+ay*y;rb+=bx*x+by*y;
      }
      const det=aa*bb-ab*ab;
      let u=det>1e-12?(ra*bb-rb*ab)/det:0,v=det>1e-12?(rb*aa-ra*ab)/det:0;
      if(u<1e-5||v<1e-5||u>length*2||v>length*2)u=v=length/3;
      const s={type:'C',a,b,c1:point(a.x+u*ta.x,a.y+u*ta.y),c2:point(b.x-v*tb.x,b.y-v*tb.y)};
      const simple=!cubicSelfIntersects(s);
      // Newton projection, bounded monotonically. Parameters are a fitting aid,
      // while acceptance below measures the actual spatial error in BOTH directions.
      for(let i=1;i<p.length-1;i++) {
        let t=ts[i];
        for(let step=0;step<3;step++) {
          const q=cubicPoint(s,t),z=1-t;
          const dx=3*z*z*(s.c1.x-a.x)+6*z*t*(s.c2.x-s.c1.x)+3*t*t*(b.x-s.c2.x);
          const dy=3*z*z*(s.c1.y-a.y)+6*z*t*(s.c2.y-s.c1.y)+3*t*t*(b.y-s.c2.y);
          const ddx=6*z*(s.c2.x-2*s.c1.x+a.x)+6*t*(b.x-2*s.c2.x+s.c1.x);
          const ddy=6*z*(s.c2.y-2*s.c1.y+a.y)+6*t*(b.y-2*s.c2.y+s.c1.y);
          const den=dx*dx+dy*dy+(q.x-p[i].x)*ddx+(q.y-p[i].y)*ddy;
          if(Math.abs(den)<1e-10)break;
          // Repeated source points can exhaust the strict padding interval.
          // Inclusive neighbor bounds still keep every parameter in order.
          const paddedLow=ts[i-1]+1e-9,paddedHigh=ts[i+1]-1e-9;
          const next=clamp(t-((q.x-p[i].x)*dx+(q.y-p[i].y)*dy)/den,
            paddedLow<=paddedHigh?paddedLow:ts[i-1],paddedLow<=paddedHigh?paddedHigh:ts[i+1]);
          if(Math.abs(next-t)<1e-7){t=next;break;}t=next;
        }
        ts[i]=t;
      }
      let error=0,split=Math.floor(p.length/2);
      for(let i=1;i<p.length-1;i++){const d=dist2(p[i],cubicPoint(s,ts[i]));if(d>error){error=d;split=i;}}
      if(!best||(simple&&!best.simple)||(simple===best.simple&&error<best.error))best={segment:s,error,split,simple};
      // Match the assembled chain's precision. A coarser chord can miss a
      // small reverse-distance excursion, which would discard the whole fit.
      if(simple&&error<=tol*tol&&bidirectionalError(p,flatten([s],.0125),tol))return {segment:s,ok:true};
    }
    if(best?.simple&&bidirectionalError(p,flatten([best.segment],.0125),tol))return {segment:best.segment,ok:true};
    return best?{split:best.split,ok:false}:null;
  }
  function fitSmoothSpan(p,tol,ta,tb) {
    const records=[],rejected=new Map();
    // Subdivision fixes each range's endpoint tangents. Coalescing can revisit
    // the same rejected range without repeating its deterministic fit.
    const fitRange=(lo,hi,left,right)=>{
      let ends=rejected.get(lo);
      if(ends?.has(hi))return ends.get(hi);
      const fit=constrainedCubic(p.slice(lo,hi+1),left,right,tol);
      if(!fit?.ok){if(!ends)rejected.set(lo,ends=new Map());ends.set(hi,fit);}
      return fit;
    };
    function recurse(lo,hi,left,right,depth) {
      // Two samples support a line, not a tangent-constrained curve. On short
      // junction spurs, forcing estimated tangents can create a crossing loop.
      if(hi-lo<=1) {
        records.push({segment:line(p[lo],p[hi]),lo,hi,left,right});
        return;
      }
      const fit=fitRange(lo,hi,left,right);
      if(!fit?.ok&&depth>=22) {
        // Never accept an unchecked cubic merely because subdivision hit a
        // depth/size limit. Sample segments are a bounded-error local fallback.
        for(let i=lo;i<hi;i++)records.push({segment:line(p[i],p[i+1]),lo:i,hi:i+1,left,right});
        return;
      }
      if(fit?.ok) {
        records.push({segment:fit.segment,lo,hi,left,right});return;
      }
      const margin=Math.max(1,Math.floor((hi-lo)*.1));
      const split=clamp(lo+(fit?.split||Math.floor((hi-lo)/2)),lo+margin,hi-margin);
      const t=tangentAt(p,split,Math.min(8,Math.max(2,(hi-lo)/4)));
      recurse(lo,split,left,t,depth+1);recurse(split,hi,t,right,depth+1);
    }
    recurse(0,p.length-1,ta,tb,0);
    // Greedy coalescing removes subdivisions that were useful to find a fit but
    // are not needed by the finished model. Tangents on the outside stay fixed.
    let changed=true;
    for(let pass=0;changed&&pass<8;pass++) {
      changed=false;
      let write=0,read=0;
      while(read<records.length) {
        let a=records[read++];
        while(read<records.length) {
          const b=records[read],fit=fitRange(a.lo,b.hi,a.left,b.right);
          if(!fit?.ok)break;
          a={segment:fit.segment,lo:a.lo,hi:b.hi,left:a.left,right:b.right};
          read++;changed=true;
        }
        records[write++]=a;
      }
      records.length=write;
    }
    return records.map((r,i)=>({...r.segment,smoothStart:i>0&&r.segment.type==='C'&&records[i-1].segment.type==='C'}));
  }
  function flatten(segments,epsilon=.02,visitCurve=null) {
    if(!segments.length)return [];
    const out=[segments[0].a];
    let error=epsilon;
    const bez=(a,c1,c2,b,depth)=>{
      const deviation=Math.max(segmentDistance(c1,a,b),segmentDistance(c2,a,b));
      if(depth>=18||deviation<=epsilon){
        if(deviation>error)error=deviation;
        out.push(b);return;
      }
      const mid=(p,q)=>({x:(p.x+q.x)/2,y:(p.y+q.y)/2});
      const u=mid(a,c1),v=mid(c1,c2),w=mid(c2,b),s=mid(u,v),t=mid(v,w),m=mid(s,t);
      bez(a,u,s,m,depth+1);bez(m,t,w,b,depth+1);
    };
    for(const s of segments){
      if(s.type==='L'){out.push(s.b);continue;}
      const first=out.length-1;error=epsilon;
      if(s.type==='C')bez(s.a,s.c1,s.c2,s.b,0);
      else {
        const radius=Math.max(s.rx,s.ry);
        const step=4*Math.asin(Math.sqrt(Math.min(1,epsilon/(2*Math.max(radius,epsilon)))));
        const n=Math.max(2,Math.ceil(Math.abs(s.delta)/step));
        for(let k=1;k<n;k++)out.push(ellipsePoint(s,s.start+s.delta*k/n));out.push(s.b);
      }
      if(visitCurve) {
        // Include any difference between the analytic endpoints and the points
        // used to join commands. Each Bézier hull or ellipse sagitta then lies
        // within this distance of its own chord, including a depth-limited leaf.
        error+=s.type==='C'?dist(out[first],s.a):Math.max(dist(out[first],ellipsePoint(s,s.start)),dist(s.b,ellipsePoint(s,s.start+s.delta)));
        visitCurve(out,first,error);
      }
    }
    return out;
  }
  function segmentTangent(s,atStart=true) {
    if(s.type==='L')return unit(s.b.x-s.a.x,s.b.y-s.a.y);
    if(s.type==='C') {
      const endpoint=atStart?s.a:s.b,controls=atStart?[s.c1,s.c2,s.b]:[s.c2,s.c1,s.a];
      for(const control of controls) {
        const x=(atStart?1:-1)*(control.x-endpoint.x),y=(atStart?1:-1)*(control.y-endpoint.y);
        if(Math.hypot(x,y)>1e-12)return unit(x,y);
      }
      return {x:1,y:0};
    }
    const t=s.start+(atStart?0:s.delta),co=Math.cos(s.angle),si=Math.sin(s.angle),sign=Math.sign(s.delta);
    return unit(sign*(-s.rx*Math.sin(t)*co-s.ry*Math.cos(t)*si),sign*(-s.rx*Math.sin(t)*si+s.ry*Math.cos(t)*co));
  }
  function tangentsAgree(s,a,b) {
    const dot=(u,v)=>u.x*v.x+u.y*v.y;
    return (!a||dot(segmentTangent(s,true),a)>.99999)&&(!b||dot(segmentTangent(s,false),b)>.99999);
  }

  function fitStraightCandidate(p,lo,hi,tol,ta,tb,rmsLimit,maxLimit,inset=null) {
    const points=p.slice(lo,hi+1),support=fitLineTLS(points);
    if(support.rms>rmsLimit||support.max>maxLimit)return null;

    const pinStart=lo===0,pinEnd=hi===p.length-1;
    // One fixed endpoint constrains the fit. Two fixed endpoints define the chord.
    const anchor=pinStart===pinEnd?null:pinStart?p[lo]:p[hi];
    const fit=anchor?fitLineTLS(points,anchor):support;
    const onLine=q=>{
      const t=(q.x-fit.x)*fit.dx+(q.y-fit.y)*fit.dy;
      return point(fit.x+t*fit.dx,fit.y+t*fit.dy);
    };
    const segment=line(pinStart?p[lo]:onLine(p[lo]),pinEnd?p[hi]:onLine(p[hi]));
    if(!tangentsAgree(segment,pinStart?ta:null,pinEnd?tb:null))return null;

    // Anchoring, snapping, and clipping the line to its ends can all change
    // the residuals. Measure every source sample against the proposed segment.
    let squaredError=0,maximum=0;
    for(const q of points) {
      const d=segmentDistance(q,segment.a,segment.b);
      if(d>tol)return null;
      squaredError+=d*d;
      maximum=Math.max(maximum,d);
    }
    // The tolerance neighborhood of a segment is convex, so it contains the
    // source edges as well as their vertices. Projection along the segment
    // covers every position between the source endpoint projections. If each
    // source endpoint also covers its matching segment end, it covers the
    // remaining interval there. Otherwise retain the ordinary reverse check.
    if((dist(p[lo],segment.a)>tol||dist(p[hi],segment.b)>tol)&&
      !bidirectionalError(points,[segment.a,segment.b],tol))return null;
    if(maximum<=maxLimit&&Math.sqrt(squaredError/points.length)<=rmsLimit)return {lo,hi,segment};
    return inset?fitStraightCandidate(p,inset.lo,inset.hi,tol,ta,tb,rmsLimit,maxLimit):null;
  }

  function straightSpans(p,tol,ta,tb) {
    // A neighboring support line can project this span's endpoints off the
    // lattice. Its interior still supplies binary evidence: treating it as
    // antialiased can turn a cap's short pixel plateau into a straight edge.

    const interior=p.slice(1,-1);
    const binary=interior.length>=3&&interior.every((q,i)=>Number.isInteger(q.x)&&Number.isInteger(q.y)&&(!i||dist2(interior[i-1],q)===1));
    if(binary) {
      return binaryStraightSpans(p,tol,ta,tb);
    }

    // A long straight support must survive fitting the adjoining bend. Fit
    // its complete sample set rather than connecting two noisy end samples.
    // Shared endpoints remain fixed and the original error budget still applies.
    const limit=Math.min(tol,.25);
    const indices=rdpIndices(p,limit);
    const spans=[];
    const rmsLimit=Math.min(tol,.07),maxLimit=Math.min(tol,.2);
    const propose=(lo,hi)=>{
      if(dist(p[lo],p[hi])<12)return null;
      return fitStraightCandidate(p,lo,hi,tol,ta,tb,rmsLimit,maxLimit);
    };
    for(let i=1;i<indices.length;i++) {
      const consumed=spans[spans.length-1]?.hi;
      const first=consumed>indices[i-1]?consumed+1:indices[i-1],last=indices[i];
      if(first>=last||dist(p[first],p[last])<12)continue;
      let candidate=propose(first,last);
      // An RDP split can fall on a bend or raster fringe. Within three pixels
      // of the splits, omit the fewest samples that yield a supported fit.
      // Among equal trim counts prefer the longest chord. Omitted samples
      // keep their ordinary curves.
      if(!candidate) {
        let left=first,right=last;
        while(left+1<right&&dist(p[first],p[left+1])<=3)left++;
        while(right-1>left&&dist(p[last],p[right-1])<=3)right--;
        for(let trim=1;trim<=left-first+last-right&&!candidate;trim++) {
          for(let a=Math.max(0,trim-(last-right));a<=Math.min(trim,left-first);a++) {
            const next=propose(first+a,last-(trim-a));
            if(next&&(!candidate||dist2(next.segment.a,next.segment.b)>dist2(candidate.segment.a,candidate.segment.b)))candidate=next;
          }
        }
      }
      if(!candidate)continue;
      // A short RDP neighbor may be the same straight support split by a
      // noisy endpoint. Include it only while the full original evidence
      // still passes; do not search across another long support or bend.
      const previous=spans[spans.length-1];
      const before=indices[Math.max(0,i-2)],after=indices[Math.min(indices.length-1,i+1)];
      const lower=Math.max(previous?previous.hi+1:0,dist(p[before],p[first])<12?before:first);
      const upper=dist(p[last],p[after])<12?after:last;
      // Growing one end adds source evidence and can make the other end's
      // previously rejected sample pass the same support gates. Keep the
      // established extension order, then revisit both bounded ends until
      // neither can grow. Every accepted step strictly enlarges this span.
      let extended;
      do {
        extended=false;
        while(candidate.lo>lower) {
          const next=propose(candidate.lo-1,candidate.hi);
          if(!next)break;
          candidate=next;extended=true;
        }
        while(candidate.hi<upper) {
          const next=propose(candidate.lo,candidate.hi+1);
          if(!next)break;
          candidate=next;extended=true;
        }
      } while(extended);
      const {lo,hi,segment}=candidate;
      // Separate TLS projections of one shared sample need not coincide, even
      // when their directions agree. Leave a disconnected neighbor to ordinary
      // fitting rather than exporting different forward/reverse shared edges.
      if(previous?.hi===lo&&(!same(previous.segment.b,segment.a)||!tangentsAgree(segment,segmentTangent(previous.segment),null)))continue;
      spans.push(candidate);
    }
    return spans;
  }

  function binaryStraightSpans(p,tol,ta,tb) {
    // Lattice corners oscillate around a diagonal even when its underlying
    // edge is straight. Fit all their evidence instead of their extreme steps.
    const indices=rdpIndices(p,Math.max(2.2,tol*2.2));
    const spans=[];
    for(let i=1;i<indices.length;i++) {
      const lo=indices[i-1],hi=indices[i];
      if(dist(p[lo],p[hi])<32||spans[spans.length-1]?.hi===lo) {
        continue;
      }

      // A fixed corner can tilt an otherwise supported lattice interval.
      // If only the emitted line's straightness fails, leave that one sample
      // to the adjoining fit and test the complete remaining support once.
      let inset=null;
      // A one-sample gap can only emit a chord; it cannot promise a supplied
      // endpoint tangent after removing that constrained endpoint from the fit.
      if((lo===0)!==(hi===p.length-1)&&!(lo===0?ta:tb)) {
        const first=lo===0?lo+1:lo,last=hi===p.length-1?hi-1:hi;
        if(dist(p[first],p[last])>=32)inset={lo:first,hi:last};
      }
      const candidate=fitStraightCandidate(p,lo,hi,tol,ta,tb,.45,.85,inset);
      if(candidate)spans.push(candidate);
    }
    return spans;
  }

  function fitRoundTerminal(p,left,right,tol) {
    const ta=segmentTangent(left),tb=segmentTangent(right);
    if(ta.x*tb.x+ta.y*tb.y>-.995)return null;
    // Close the open cap window with its chord. Relative coordinates keep
    // the winding independent of where the same ribbon sits on the canvas.
    let twiceArea=0;
    for(let i=2;i<p.length;i++)twiceArea+=cross(p[0],p[i-1],p[i]);
    const sign=Math.sign(twiceArea);
    if(!sign)return null;
    const na={x:-ta.y,y:ta.x},nb={x:-tb.y,y:tb.x};
    const distance=(q,line,t)=>Math.abs(-(q.x-line.a.x)*t.y+(q.y-line.a.y)*t.x);
    const curved=p.filter(q=>distance(q,left,ta)>.75&&distance(q,right,tb)>.75);
    const initial=fitCircle(curved);
    if(!initial)return null;

    // A circle tangent to both neighboring support lines has one remaining
    // degree of freedom. Solve within that family instead of accepting a
    // circular arc with an abrupt tangent change at either support.
    const dot=na.x*nb.x+na.y*nb.y+1,denominator=4-dot*dot;
    const a=na.x*left.b.x+na.y*left.b.y,b=nb.x*right.a.x+nb.y*right.a.y;
    const alpha=(2*a-dot*b)/denominator,beta=(2*b-dot*a)/denominator;
    const origin={x:alpha*na.x+beta*nb.x,y:alpha*na.y+beta*nb.y,r:-sign*(alpha+beta)};
    const direction={x:sign*(nb.y-na.y),y:sign*(na.x-nb.x),r:na.x*nb.y-na.y*nb.x};
    const norm=Math.hypot(direction.x,direction.y);
    for(const key of ['x','y','r'])direction[key]/=norm;
    let parameter=((initial.cx-origin.x)*direction.x+(initial.cy-origin.y)*direction.y+(initial.rx-origin.r)*direction.r)/(1+direction.r*direction.r);
    for(let iteration=0;iteration<8;iteration++) {
      const cx=origin.x+parameter*direction.x,cy=origin.y+parameter*direction.y,r=origin.r+parameter*direction.r;
      let numerator=0,denominator=0;
      for(const q of curved) {
        const distance=Math.hypot(q.x-cx,q.y-cy);
        if(distance<1e-8)return null;
        const derivative=((cx-q.x)*direction.x+(cy-q.y)*direction.y)/distance-direction.r;
        numerator+=(distance-r)*derivative;
        denominator+=derivative*derivative;
      }
      if(denominator<1e-10)return null;
      const step=numerator/denominator;
      parameter-=step;
      if(Math.abs(step)<1e-6)break;
    }
    const cx=origin.x+parameter*direction.x,cy=origin.y+parameter*direction.y,r=origin.r+parameter*direction.r;
    if(r<4||!Number.isFinite(r))return null;
    // Keep these model-derived points at full precision: rounding a nearly
    // semicircular chord can move the center reconstructed by SVG rendering.
    const start={x:cx-sign*r*na.x,y:cy-sign*r*na.y},end={x:cx-sign*r*nb.x,y:cy-sign*r*nb.y};
    if(dist(start,left.b)>16||dist(end,right.a)>16)return null;
    const theta=Math.atan2(start.y-cy,start.x-cx);
    let delta=Math.atan2(end.y-cy,end.x-cx)-theta;
    while(delta*sign<=0)delta+=sign*TAU;
    if(Math.abs(Math.abs(delta)-Math.PI)>.15)return null;
    const segment={type:'A',a:start,b:end,cx,cy,rx:r,ry:r,angle:0,start:theta,delta,sweep:sign>0?1:0,large:Math.abs(delta)>Math.PI?1:0};
    const projectSupport=(q,s,t)=>{
      const u=(q.x-s.a.x)*t.x+(q.y-s.a.y)*t.y;
      return {x:s.a.x+u*t.x,y:s.a.y+u*t.y};
    };
    const from=projectSupport(p[0],left,ta),to=projectSupport(p[p.length-1],right,tb);
    const fit=bidirectionalError(p,flatten([line(from,start),segment,line(end,to)],.0125),Math.min(tol,1));
    if(!fit||fit.rms>.45)return null;
    return segment;
  }

  const sameVector=(u,v)=>u===v||(u!=null&&v!=null&&Object.is(u.x,v.x)&&Object.is(u.y,v.y));
  function canReuseSupportDistance(previous,current) {
    return previous?.length===current.length&&current.every((segment,i)=>{
      const old=previous[i];
      return segment===old||(segment.type==='L'&&old.type==='L'&&sameVector(segment.a,old.a)&&sameVector(segment.b,old.b));
    });
  }
  function fitSupportGap(p,lo,hi,tol,ta,tb,cache,offset) {
    // Each gap has the original interior samples. Its neighbors supply only
    // its two projected endpoints and its two optional tangent constraints.
    const start=offset+lo;
    const key=cache ? `${start},${offset+hi}` : null;
    const previous=cache?.entries.get(key);
    const a=p[lo],b=p[hi];
    if(previous&&sameVector(a,previous.a)&&sameVector(b,previous.b)&&sameVector(ta,previous.ta)&&sameVector(tb,previous.tb)) {
      return previous.segments;
    }
    const segments=fitSpan(p.slice(lo,hi+1),tol,ta,tb,true,true,cache,start);
    if(cache) {
      // Charge the entry and its output references. When the cache is full,
      // return the computed fit and leave the existing entries in place.
      const previousWeight=previous ? 1+previous.segments.length : 0;
      const used=cache.used-previousWeight+1+segments.length;
      if(used<=cache.limit) {
        cache.entries.set(key,{a,b,ta,tb,segments});
        cache.used=used;
      }
    }
    return segments;
  }
  function fitSpan(p,tol,ta=null,tb=null,allowSimple=true,preserveStraight=false,cache=null,offset=0) {
    if(p.length<2)return [];
    if(allowSimple) {
      const straight=line(p[0],p[p.length-1]);
      if(p.every(q=>segmentDistance(q,p[0],p[p.length-1])<=tol)&&tangentsAgree(straight,ta,tb))return [straight];
      const arc=arcFit(p,tol);if(arc&&tangentsAgree(arc,ta,tb))return [arc];
      const ellipse=ellipseArcFit(p,tol,ta,tb);if(ellipse)return [ellipse];
    }
    const straight=preserveStraight?straightSpans(p,tol,ta,tb):[];
    const last=p.length-1;
    const binary=straight.length>0&&p.every((q,i)=>i===0||i===last||(Number.isInteger(q.x)&&Number.isInteger(q.y)));
    // Only competing antialiased supports can trigger recursive gap retries.
    if(!cache&&!binary&&straight.length>1)cache={entries:new Map(),used:0,limit:16*p.length};
    const terminals=binary?new Map():null;
    if(binary) {
      const supports=straight.slice();
      if(ta&&straight[0].lo>0)supports.unshift({lo:0,hi:0,virtual:true,segment:line({x:p[0].x-ta.x,y:p[0].y-ta.y},p[0])});
      if(tb&&straight[straight.length-1].hi<last)supports.push({lo:last,hi:last,virtual:true,segment:line(p[last],{x:p[last].x+tb.x,y:p[last].y+tb.y})});
      for(let i=1;i<supports.length;i++) {
        const left=supports[i-1],right=supports[i];
        const samples=p.slice(Math.max(left.lo,left.hi-12),Math.min(right.hi,right.lo+12)+1);
        const terminal=fitRoundTerminal(samples,left.segment,right.segment,tol);
        if(!terminal)continue;
        const segments=[terminal];
        if(left.virtual)segments.unshift(line(p[0],terminal.a));
        else left.segment.b=terminal.a;
        if(right.virtual)segments.push(line(terminal.b,p[last]));
        else right.segment.a=terminal.b;
        terminals.set(left.hi,{hi:right.lo,segments});
      }
    }
    // Retries keep the same source samples and tolerance. Recursive gaps fit
    // slices and leave completed commands untouched. The pieces partition
    // source edges, with at most three commands per terminal, so retaining one
    // prior assembly adds O(p.length) command references in this frame.
    let verified=null;
    while(straight.length) {
      const projected=p.slice();
      for(const {lo,hi,segment} of straight) {
        projected[lo]=segment.a;
        projected[hi]=segment.b;
      }
      const out=[],positions=binary?null:[];
      let start=0;
      let tangent=ta;
      for(const {lo,hi,segment} of straight) {
        const direction=segmentTangent(segment);
        if(lo>start) {
          const terminal=terminals?.get(start);
          if(terminal?.hi===lo)out.push(...terminal.segments);
          else out.push(...fitSupportGap(projected,start,lo,tol,tangent,direction,cache,offset));
        }
        positions?.push(out.length);
        out.push(segment);
        start=hi;
        tangent=direction;
      }
      if(start<last) {
        const terminal=terminals?.get(start);
        if(terminal?.hi===last)out.push(...terminal.segments);
        else out.push(...fitSupportGap(projected,start,last,tol,tangent,tb,cache,offset));
      }
      // Projected support endpoints also change their adjoining curves. Check
      // the combined result against the untouched source span before accepting;
      // separate per-piece checks can otherwise cause a whole-chain fallback.
      // Flattening joins segment endpoints and cannot diagnose a disconnected
      // sequence by itself. Require continuity before comparing its distances.
      if(!out.every((segment,i)=>!i||same(out[i-1].b,segment.a)))break;
      if(!canReuseSupportDistance(verified,out)&&!bidirectionalError(p,flatten(out,.0125),tol))break;
      // The bridges between AA supports were fitted with both line tangents.
      // A two-sample fallback can silently replace that bridge by a line and
      // introduce a corner into a smooth curve. Drop the shorter conflicting
      // support and refit the enlarged gap with the original evidence budget.
      let rejected=-1;
      if(positions)for(let k=1;k<straight.length&&rejected<0;k++) {
        const left=positions[k-1],right=positions[k];
        for(let i=left+1;i<=right;i++)if(!tangentsAgree(out[i],segmentTangent(out[i-1],false),null)) {
          const length=span=>dist2(span.segment.a,span.segment.b);
          rejected=length(straight[k-1])<length(straight[k])?k-1:k;
          break;
        }
      }
      if(rejected<0)return out;
      verified=out;
      straight.splice(rejected,1);
    }
    // Thin protected coverage contours need accurate curved bridges as well as
    // straight supports. Spending the whole chain budget on each bridge can
    // move opposite outline edges apart or retain a short, false line support.
    // Keep the chain's validation allowance for noisy evidence and junctions;
    // only the smooth approximation uses this finer target. Match the minimum
    // support length; short junction branches retain their ordinary fit rather
    // than following uncertain coverage samples more closely.
    const coverage=preserveStraight&&tol<=.35&&dist(p[0],p[p.length-1])>=12&&p.slice(1,-1).some(q=>!Number.isInteger(q.x)||!Number.isInteger(q.y));
    const fitTolerance=coverage?Math.min(tol,.125):tol;
    const result=fitSmoothSpan(p,fitTolerance,ta||tangentAt(p,0),tb||tangentAt(p,p.length-1));
    return result;
  }
  function fitOpen(p,tol,ta=null,tb=null,preserveStraight=false) {
    const corners=findCorners(p,false,tol),indices=[0,...corners,p.length-1],out=[];
    for(let i=1;i<indices.length;i++)out.push(...fitSpan(p.slice(indices[i-1],indices[i]+1),tol,i===1?ta:null,i===indices.length-1?tb:null,true,preserveStraight));
    return out;
  }
  function fitJunctionBranch(p,c,tol,ta,tb,preserveStraight) {
    // A moved shared endpoint does not supply new interior evidence for an
    // unsupported branch. Preserve the branch's original fit and transport only
    // its terminal control with that endpoint; otherwise a fresh fit can spend
    // the full tolerance again and bow a real curved paint termination.
    const original=p.slice();
    if(c.junctionOriginalA)original[0]=c.junctionOriginalA;
    if(c.junctionOriginalB)original[original.length-1]=c.junctionOriginalB;
    const segments=fitOpen(original,tol,ta,tb,preserveStraight),changedCubics=new Set();
    for(const [start,from,to] of [[true,original[0],p[0]],[false,original[original.length-1],p[p.length-1]]]) {
      if(same(from,to))continue;
      const s=segments[start?0:segments.length-1];
      if(s.type!=='L'&&s.type!=='C')return null;
      s[start?'a':'b']=to;
      if(s.type==='C') {
        const key=start?'c1':'c2',control=s[key];
        s[key]=point(control.x+to.x-from.x,control.y+to.y-from.y);
        changedCubics.add(s);
      }
    }
    // Both junctions can move the same cubic. Test its final controls together.
    for(const s of changedCubics)if(cubicSelfIntersects(s))return null;
    if(!tangentsAgree(segments[0],ta,null)||!tangentsAgree(segments[segments.length-1],null,tb))return null;
    return bidirectionalError(p,flatten(segments,.0125),tol)?segments:null;
  }
  function fitClosed(p,tol,free=true,preserveStraight=false,ta=null,tb=null) {
    const corners=findCorners(p,true,tol);
    if(!free&&corners[0]!==0)corners.unshift(0);
    const n=p.length-1;
    if(corners.length) {
      const start=corners[0],q=p.slice(start,n).concat(p.slice(0,start));q.push(q[0]);
      const indices=corners.map(i=>i-start);indices.push(n);
      const out=[];
      for(let i=1;i<indices.length;i++) {
        const pts=q.slice(indices[i-1],indices[i]+1);
        if(same(pts[0],pts[pts.length-1])) {
          let k=1;for(let j=2;j<pts.length-1;j++)if(dist2(pts[0],pts[j])>dist2(pts[0],pts[k]))k=j;
          const t=tangentAt(pts,k),left=fitSpan(pts.slice(0,k+1),tol,ta,t,false,preserveStraight),right=fitSpan(pts.slice(k),tol,t,tb,false,preserveStraight);
          if(right.length)right[0].smoothStart=true;out.push(...left,...right);
        } else out.push(...fitSpan(pts,tol,i===1?ta:null,i===indices.length-1?tb:null,true,preserveStraight));
      }
      return out;
    }
    let k=1;for(let i=2;i<n;i++)if(dist2(p[0],p[i])>dist2(p[0],p[k]))k=i;
    const t0=tangentAt(p,0,8,true),tk=tangentAt(p,k,8,true);
    const a=fitSpan(p.slice(0,k+1),tol,t0,tk,false,preserveStraight),b=fitSpan(p.slice(k),tol,tk,t0,false,preserveStraight);
    if(a.length)a[0].smoothStart=true;if(b.length)b[0].smoothStart=true;
    return a.concat(b);
  }
  function rawSegments(p) {
    // Exactly lossless collinear compression is the final topology-safe fallback.
    const out=[];
    let start=p[0];
    for(let i=1;i<p.length-1;i++) {
      const q=p[i],next=p[i+1];
      const backtrack=(q.x-start.x)*(next.x-q.x)+(q.y-start.y)*(next.y-q.y)<0;
      if(Math.abs(cross(start,q,next))>1e-10||backtrack) {
        out.push(line(start,q));
        start=q;
      }
    }
    out.push(line(start,p[p.length-1]));
    return out;
  }
  function polygonParameter(p,poly) {
    let best={d:Infinity},len=0;
    for(let i=1;i<poly.length;i++){const pr=project(p,poly[i-1],poly[i]),l=dist(poly[i-1],poly[i]);if(pr.d<best.d)best={...pr,s:len+pr.t*l};len+=l;}
    return {...best,total:len};
  }
  function polygonPart(poly,a,b,forward) {
    if(!forward)return polygonPart(poly,b,a,true).reverse();
    const A=polygonParameter(a,poly),B=polygonParameter(b,poly),total=A.total;
    let finish=B.s;while(finish<A.s+1e-7)finish+=total;
    // Keep projected junctions on the exact support line; independently rounding
    // them would insert a microscopic kink and prevent safe collinear merging.
    const out=[{x:A.q.x,y:A.q.y}];let acc=0;
    for(let cycle=0;cycle<2;cycle++)for(let i=0;i<poly.length-1;i++){
      if(i)acc+=dist(poly[i-1],poly[i]);else acc=cycle*total;
      if(acc>A.s+1e-7&&acc<finish-1e-7)out.push(poly[i]);
    }
    out.push({x:B.q.x,y:B.q.y});return out;
  }
  function polygonGuideParts(g,proposal,tol,corners=new Map()) {
    const todo=[],positions=new Map();
    for(const he of proposal.ring){
      const c=g.chains[he>>1];if(c.guide)return null;
      const limit=Math.min(tol,c.detailTolerance||tol);
      const pts=c.freeLoop?((he&1)?proposal.fit.points.slice().reverse():proposal.fit.points.slice()):polygonPart(proposal.fit.points,corners.get(c.a.id)||c.a.evidence||c.raw[0],corners.get(c.b.id)||c.b.evidence||c.raw[c.raw.length-1],!(he&1));

      // An interior interface cannot occupy the frame, whose outside face
      // is -1. A projection near a polygon corner can add a border backtrack.
      const overlapsFrame=c.right>=0&&c.left>=0&&pts.slice(1).some((p,i)=>{
        const q=pts[i];
        return !same(p,q)&&((p.x===q.x&&(p.x===0||p.x===g.w))||(p.y===q.y&&(p.y===0||p.y===g.h)));
      });
      if(overlapsFrame||!bidirectionalError(c.samples,pts,limit))return null;
      if(!c.freeLoop)for(const [node,p] of [[c.a,pts[0]],[c.b,pts[pts.length-1]]]){
        if(dist(node.evidence||node.original,p)>limit)return null;
        if((node.x===0&&p.x!==0)||(node.x===g.w&&p.x!==g.w)||(node.y===0&&p.y!==0)||(node.y===g.h&&p.y!==g.h))return null;
        if(node.locked&&dist(node.p,p)>1e-8)return null;
        positions.set(node.id,p);
      }
      todo.push({c,pts});
    }
    return {todo,positions};
  }
  function guideRingWithinLimit(ring,chains,maximum) {
    // ringPoints omits each shared endpoint and closes the assembled ring once.
    let count=1;
    for(const he of ring) {
      count+=chains[he>>1].samples.length-1;
      if(count>maximum)return false;
    }
    return true;
  }
  function installPolygonGuides(g,faces,tol,primitiveFits) {
    const proposals=[];
    for(const face of faces) {
      const rings=g.loops[face.id];if(rings.length!==1||face.size<20)continue;
      const ring=rings[0];
      if(!guideRingWithinLimit(ring,g.chains,12000))continue;
      const raw=ringPoints(ring,g.chains,'samples'),primitive=closedPrimitive(raw,tol);
      if(primitiveFits&&ring.length>=2)primitiveFits.set(ring,primitive);
      if(primitive)continue;
      const fit=fitPolygon(raw,tol);
      if(fit) {
        const capsule=rings[0].length===1&&g.chains[rings[0][0]>>1].freeLoop?fitCapsule(raw,tol):null;
        if(capsule&&capsule.error.rms<fit.error.rms*.95)continue;
        proposals.push({face,ring:rings[0],fit});
      }
    }
    proposals.sort((a,b)=>a.fit.points.length-b.fit.points.length||a.fit.error.rms-b.fit.error.rms);
    let accepted=0;
    for(const proposal of proposals) {
      const original=polygonGuideParts(g,proposal,tol);
      if(!original) {
        // A rejected complete polygon can still supply evidence that its long
        // straight sections deserve separate fits. Keep every chain's own
        // tolerance and its unresolved corner and junction geometry.
        for(const he of proposal.ring)g.chains[he>>1].preserveStraight=true;
        continue;
      }
      const junctions=new Map();
      for(const he of proposal.ring) {
        const c=g.chains[he>>1];
        if(c.freeLoop||c.closed||c.samples.length<8)continue;
        for(const [node,start] of [[c.a,true],[c.b,false]]) {
          if(node.out.length!==3||node.x===0||node.x===g.w||node.y===0||node.y===g.h)continue;
          const samples=start?c.samples:c.samples.slice().reverse();
          if(!junctions.has(node.id))junctions.set(node.id,[]);
          junctions.get(node.id).push({c,node,samples});
        }
      }
      const corners=new Map(),poly=proposal.fit.points;
      for(const [id,entries] of junctions) {
        if(entries.length!==2)continue;
        const [a,b]=entries,limit=Math.min(tol,a.c.detailTolerance||tol,b.c.detailTolerance||tol);
        let nearest=limit;
        for(let i=0;i<poly.length-1;i++) {
          const vertex=poly[i],distance=dist(a.node.evidence||a.node.original,vertex);
          if(distance>nearest)continue;
          const prev=poly[(i+poly.length-2)%(poly.length-1)],next=poly[i+1];
          const u=unit(prev.x-vertex.x,prev.y-vertex.y),v=unit(next.x-vertex.x,next.y-vertex.y);
          const dot=(p,q)=>p.x*q.x+p.y*q.y;
          const directions=entries.map(entry=>{
            const samples=entry.samples.slice();

            // Test support at the proposed shared endpoint. The lattice node
            // can sit off both sides and bias an endpoint tangent away from them.
            samples[0]=vertex;
            return tangentAt(samples,0,Math.min(9,Math.max(3,samples.length/3)));
          });
          const [aDirection,bDirection]=directions;

          // Partition a supported polygon corner at its graph junction when
          // both incident contours follow its sides. Nearest-point projection
          // alone can put both endpoints on one side and add a false connector.
          if(Math.max(Math.min(dot(aDirection,u),dot(bDirection,v)),Math.min(dot(aDirection,v),dot(bDirection,u)))<.95)continue;
          corners.set(id,vertex);
          nearest=distance;
        }
      }
      const adjusted=corners.size?polygonGuideParts(g,proposal,tol,corners):null;
      const supported=adjusted&&adjusted.todo.every(({c,pts})=>{
        if(c.freeLoop||pts.length<=2)return true;
        const limit=Math.min(tol,c.detailTolerance||tol);
        const detected=findCorners(c.samples,c.closed,limit).map(i=>c.samples[i]);

        // Moving junctions must not rescue a guide whose interior corners the
        // ordinary open-chain fitter rejects, particularly on tight smooth bends.
        return pts.slice(1,-1).every(p=>detected.some(q=>dist(p,q)<=limit));
      });
      const {todo,positions}=supported?adjusted:original;
      for(const [id,p] of positions){const n=g.nodes.get(id);n.p=p;n.locked=true;}
      for(const {c,pts} of todo)c.guide=pts;
      accepted++;
    }
    return accepted;
  }
  function closestEllipseAngle(m,p) {
    const co=Math.cos(m.angle),si=Math.sin(m.angle),x=co*(p.x-m.cx)+si*(p.y-m.cy),y=-si*(p.x-m.cx)+co*(p.y-m.cy);
    if(m.rx===m.ry)return Math.atan2(y,x);
    const X=Math.abs(x),Y=Math.abs(y),A=m.rx*X,B=m.ry*Y,D=(m.ry-m.rx)*(m.ry+m.rx);
    let t;
    // An interior point on the major axis can have two equally near points.
    // Take the positive unobserved coordinate, including at the center.
    if(Y===0)t=D<0?Math.acos(Math.min(1,A/-D)):0;
    else if(X===0)t=D>0?Math.asin(Math.min(1,B/D)):Math.PI/2;
    else {
      // Reflect into the query's quadrant. The squared-distance derivative
      // has the sign of H = D + A/cos(t) - B/sin(t), strictly increasing
      // from -Infinity to +Infinity. Its unique zero is the global minimum.
      const epsilon=1e-13;
      let lo=0,hi=Math.PI/2;
      t=Math.atan2(Y/m.ry,X/m.rx);
      for(let i=0;i<55;i++) {
        const s=Math.sin(t),c=Math.cos(t),g=s*(A+D*c)-B*c;
        // H' >= min(A,B). This certifies the parameter error without trusting
        // a Newton step that can stall near the end of a thin ellipse.
        if(Math.abs(g)<=epsilon*s*c*Math.min(A,B))break;
        if(g<0)lo=t;else hi=t;
        if(hi-lo<=epsilon){t=(lo+hi)/2;break;}
        if(i<8) {
          const derivative=D*(c*c-s*s)+A*c+B*s;
          if(derivative>0) {
            const next=t-g/derivative;
            if(next>lo&&next<hi){t=next;continue;}
          }
        }
        t=(lo+hi)/2;
      }
    }
    if(x<0)t=Math.PI-t;
    return y<0?-t:t;
  }
  function installPrimitiveGuides(g,faces,tol,primitiveFits) {
    let count=0;
    for(const face of faces)for(const ring of g.loops[face.id]) {
      if(ring.length<2||face.size<24)continue;
      if(!guideRingWithinLimit(ring,g.chains,16000))continue;
      const chains=ring.map(he=>g.chains[he>>1]);if(chains.some(c=>c.guide||c.curveGuide))continue;
      const limit=Math.min(tol,...chains.map(c=>c.detailTolerance||tol));
      // The polygon pass tests this ring at tol. Its result, including a miss,
      // applies only to the same oriented samples and the same error budget.
      const fit=limit===tol&&primitiveFits?.has(ring)?primitiveFits.get(ring):closedPrimitive(ringPoints(ring,g.chains,'samples'),limit);
      if(!fit)continue;
      const positions=new Map(),todo=[];let ok=true;
      for(const c of chains) {
        const start=closestEllipseAngle(fit.model,c.a.evidence||c.a.original),end=closestEllipseAngle(fit.model,c.b.evidence||c.b.original);
        const a=ellipsePoint(fit.model,start),b=ellipsePoint(fit.model,end);
        for(const [node,q] of [[c.a,a],[c.b,b]]) {
          if(dist(node.evidence||node.original,q)>limit||(node.locked&&!same(node.p,q))||node.x===0||node.y===0||node.x===g.w||node.y===g.h){ok=false;break;}
          positions.set(node.id,q);
        }
        if(!ok)break;
        let last=start,total=0;
        for(let i=1;i<c.samples.length;i++) {
          const t=i===c.samples.length-1?end:closestEllipseAngle(fit.model,c.samples[i]);
          let step=t-last;
          if(step>Math.PI)step-=TAU;else if(step<-Math.PI)step+=TAU;
          total+=step;last=t;
        }
        let delta=end-start;if(total>=0){while(delta<=0)delta+=TAU;}else{while(delta>=0)delta-=TAU;}
        const s={type:'A',a,b,...fit.model,start,delta,sweep:delta>0?1:0,large:Math.abs(delta)>Math.PI?1:0};
        if(!bidirectionalError(c.samples,flatten([s],.025),limit)){ok=false;break;}
        todo.push({c,s});
      }
      if(!ok)continue;
      for(const [id,p] of positions){const node=g.nodes.get(id);node.p=p;node.locked=true;}
      for(const {c,s} of todo){s.a=c.a.p;s.b=c.b.p;c.curveGuide=[s];c.guideKind=fit.type;}
      count++;
    }
    return count;
  }
  const junctionContourRoutes=new WeakMap();
  function junctionContourSamples(g,entry,face,origin) {
    let routes=junctionContourRoutes.get(g);
    if(!routes) {
      const next=new Int32Array(g.chains.length*2).fill(-1),previous=new Int32Array(g.chains.length*2).fill(-1);
      for(const rings of g.loops)for(const ring of rings)for(let i=0;i<ring.length;i++) {
        next[ring[i]]=ring[(i+1)%ring.length];previous[ring[i]]=ring[(i+ring.length-1)%ring.length];
      }
      routes={next,previous};junctionContourRoutes.set(g,routes);
    }
    const first=entry.c.id*2+(entry.c.left===face?1:0),forward=entry.start===(first%2===0),points=[];
    let edge=first,length=0,previous=null;
    do {
      const chain=g.chains[edge>>1],start=forward===(edge%2===0);
      const source=chain.samples;
      for(let i=0;i<source.length;i++) {
        const p=source[start?i:source.length-1-i];if(previous)length+=dist(previous,p);previous=p;
        if(length>14)break;
        // A shared lattice endpoint constrains topology but is not an
        // antialias observation of either adjoining contour arm.
        if(i===0||i===source.length-1)continue;
        const distance=dist(p,origin);
        if(distance>=1.75&&distance<=12)points.push(p);
      }
      edge=(forward?routes.next:routes.previous)[edge];
    } while(edge>=0&&edge!==first&&length<14);
    return points;
  }
  function hasSupportedJunctionCorner(g,a,b,node,shared) {
    const supports=[];
    shared??=[a.c.left,a.c.right].find(face=>face>=0&&(face===b.c.left||face===b.c.right));
    if(shared===undefined)return false;
    for(const entry of [a,b]) {
      const observed=junctionContourSamples(g,entry,shared,node.original);
      const points=observed.filter((p,i)=>!i||!same(p,observed[i-1]));
      if(points.length<6||dist(points[0],points[points.length-1])<8)return false;
      const fit=fitLineTLS(points);
      if(fit.rms>.07||fit.max>.2)return false;
      // A nearly straight smooth bend can pass a line residual test on each
      // arm. A coherent quadratic trend is evidence against a concentrated
      // corner: retain the ordinary smooth fit when that extra degree of
      // freedom explains the residual and turns the arm measurably.
      const xy=points.map(p=>({x:(p.x-fit.x)*fit.dx+(p.y-fit.y)*fit.dy,
        y:-(p.x-fit.x)*fit.dy+(p.y-fit.y)*fit.dx}));
      const curve=leastSquares(xy.map(p=>[1,p.x,p.x*p.x]),xy.map(p=>p.y),3);
      if(curve) {
        const residual=xy.reduce((sum,p)=>sum+sq(p.y-curve[0]-curve[1]*p.x-curve[2]*p.x*p.x),0);
        const span=Math.max(...xy.map(p=>p.x))-Math.min(...xy.map(p=>p.x));
        if(Math.abs(2*curve[2]*span)>.02&&fit.rms*fit.rms*points.length>residual*(1+4/(points.length-3)))return false;
      }
      const q=points[points.length-1],sign=(q.x-node.x)*fit.dx+(q.y-node.y)*fit.dy>=0?1:-1;
      supports.push({...fit,dx:fit.dx*sign,dy:fit.dy*sign});
    }
    const [left,right]=supports;
    if(left.dx*right.dx+left.dy*right.dy>=0||Math.abs(left.dx*right.dy-left.dy*right.dx)<.02)return false;
    const corner=intersection(left,right);
    return !!corner&&dist(corner,node.original)<=1.25;
  }
  function installJunctionTangents(g) {
    const incident=new Map();let joined=0;
    for(const c of g.chains)if(!c.freeLoop&&!c.closed&&c.samples.length>=8)for(const [node,start] of [[c.a,true],[c.b,false]]) {
      if(node.out.length!==3)continue;
      let t;
      if(c.curveGuide){t=segmentTangent(start?c.curveGuide[0]:c.curveGuide[c.curveGuide.length-1],start);if(!start)t={x:-t.x,y:-t.y};}
      else if(c.guide){const q=start?c.guide[1]:c.guide[c.guide.length-2];t=unit(q.x-node.p.x,q.y-node.p.y);}
      else if(c[start?'junctionTangentA':'junctionTangentB']) {t=c[start?'junctionTangentA':'junctionTangentB'];if(!start)t={x:-t.x,y:-t.y};}
      else {
        const radius=Math.min(9,Math.max(3,c.samples.length/3)),points=[node.p];
        let remaining=radius;
        for(let i=1;i<c.samples.length;i++) {
          const q=c.samples[start?i:c.samples.length-1-i],step=dist(points[points.length-1],q);
          points.push(q);
          if(step>=remaining&&step>0)break;
          remaining-=step;
        }
        t=tangentAt(points,0,radius);
      }
      if(!incident.has(node.id))incident.set(node.id,[]);incident.get(node.id).push({c,start,t,fixed:!!(c.guide||c.curveGuide)});
    }
    for(const entries of incident.values()) {
      let pair=null,best=-.95;
      for(let i=0;i<entries.length;i++)for(let j=i+1;j<entries.length;j++) {
        const a=entries[i],b=entries[j],dot=a.t.x*b.t.x+a.t.y*b.t.y;
        if(dot<best){best=dot;pair=[a,b];}
      }
      if(!pair)continue;const [a,b]=pair;
      if(a.fixed&&b.fixed)continue;
      if(hasSupportedJunctionCorner(g,a,b,a.start?a.c.a:a.c.b))continue;
      const t=a.fixed?a.t:b.fixed?{x:-b.t.x,y:-b.t.y}:unit(a.t.x-b.t.x,a.t.y-b.t.y);
      for(const [entry,sign] of [[a,1],[b,-1]])if(!entry.fixed) {
        const forward=entry.start?sign:-sign;entry.c[entry.start?'tangentA':'tangentB']={x:t.x*forward,y:t.y*forward};
      }
      joined++;
    }
    return joined;
  }

  function clearancePreserved(raw,flat,tol) {
    // Check every nearby pair at least 12px apart along the contour. A third
    // arm can be closer to a source vertex than the opening the fit narrows.
    const closed=raw.length>2&&same(raw[0],raw[raw.length-1]),n=closed?raw.length-1:raw.length;
    if(n<2)return true;
    const positions=new Float64Array(n);let total=0;
    for(let i=1;i<n;i++){total+=dist(raw[i-1],raw[i]);positions[i]=total;}
    if(closed)total+=dist(raw[n-1],raw[0]);
    if(total<(closed?24:12))return true;
    const maxGap=Math.min(6,2*tol+1),grid=new Map(),projections=new Array(n);
    const key=(x,y)=>x+':'+y;
    const projected=i=>{
      if(projections[i]===undefined) {
        const hit={x:0,y:0};
        projections[i]=Number.isFinite(nearestPolyline(raw[i],flat,hit))?hit:null;
      }
      return projections[i];
    };
    for(let i=0;i<n;i++) {
      const p=raw[i],cx=Math.floor(p.x/maxGap),cy=Math.floor(p.y/maxGap);
      for(let y=cy-1;y<=cy+1;y++)for(let x=cx-1;x<=cx+1;x++)for(const j of grid.get(key(x,y))||[]) {
        const along=positions[i]-positions[j];
        if(along<12||(closed&&total-along<12))continue;
        const distance=dist(p,raw[j]);
        if(distance<=.75||distance>=maxGap)continue;
        const a=projected(i),b=projected(j);
        if(a&&b&&dist(a,b)<distance-.75)return false;
      }
      const cell=key(cx,cy),entries=grid.get(cell)||[];entries.push(i);grid.set(cell,entries);
    }
    return true;
  }
  function repairSpanCrossings(p,segments,tol) {
    // A closed contour can have the same local span crossings as an open one.
    // Match its fitted start before mapping sample intervals; corner detection
    // may rotate a free loop. A shared seam is adjacent, just like other joins.
    if(!segments.length)return segments;
    const closed=p.length>2&&same(p[0],p[p.length-1]);
    if(closed&&!same(segments[0].a,p[0])) {
      const start=p.findIndex(q=>same(q,segments[0].a));
      if(start<0)return segments;
      p=p.slice(start,-1).concat(p.slice(0,start+1));
    }
    const crossings=records=>{
      const segments=records.map(r=>r.segment),flat=flatten(segments,.001);
      const chain={id:0,flat,segments,flatTolerance:.001,closed},geometry=intersectionGeometry(chain);
      const edges=[],hash=new Map(),bad=new Set(geometry.unsafe);
      if(bad.size)return bad;
      let index=0;
      for(let i=1;i<flat.length;i++) {
        const a=flat[i-1],b=flat[i],s=segments[index];
        if(!equalCoordinates(a,b))edges.push({a,b,i,index,curved:s.type!=='L'});
        if(b===s.b)index++;
      }
      for(let id=0;id<edges.length;id++) {
        const edge=edges[id],{a,b,index}=edge,margin=.0021;
        const seen=new Set();
        visitChordRows(a,b,margin,(y,first,last)=>{
          for(let x=first;x<=last;x++) {
            const key=x+','+y,bin=hash.get(key)||[];
            for(const other of bin)if(!seen.has(other)) {
              seen.add(other);const e=edges[other];
              if(Math.max(a.x,b.x)+margin<Math.min(e.a.x,e.b.x)||Math.max(e.a.x,e.b.x)+margin<Math.min(a.x,b.x)||
                Math.max(a.y,b.y)+margin<Math.min(e.a.y,e.b.y)||Math.max(e.a.y,e.b.y)+margin<Math.min(a.y,b.y))continue;
              const incidences=(other===id-1?2:0)|(closed&&id===edges.length-1&&other===0?4:0);
              if(intersectionPair(chain,edge.i,edge.curved,chain,e.i,e.curved,incidences)) {
                bad.add(index);bad.add(e.index);
              }
            }
            if(!hash.has(key))hash.set(key,bin);bin.push(id);
          }
        });
      }
      return bad;
    };
    const mapRecords=(ss,start,end,budget)=>{
      const out=[];let lo=start;
      for(const segment of ss) {
        if(!same(segment.a,p[lo]))return null;
        let hi=lo+1;while(hi<=end&&!same(segment.b,p[hi]))hi++;
        if(hi>end)return null;
        out.push({segment,lo,hi,budget});lo=hi;
      }
      return lo===end?out:null;
    };
    let records=mapRecords(segments,0,p.length-1,tol);
    // Projected support endpoints have different evidence; leave those fits
    // to the existing graph repair rather than guessing a sample interval.
    if(!records)return segments;
    for(let pass=0;pass<6;pass++) {
      const bad=crossings(records);if(!bad.size)return records.map(r=>r.segment);
      const next=[];let changed=false;
      for(let i=0;i<records.length;i++) {
        const r=records[i];
        if(!bad.has(i)||r.hi-r.lo<=1){next.push(r);continue;}
        // Split the implicated evidence interval, so repeated fitting cannot
        // retain a tiny cusp or fold while unrelated curves stay intact.
        const budget=r.budget/2,mid=Math.floor((r.lo+r.hi)/2),t=tangentAt(p,mid,Math.min(8,Math.max(2,(r.hi-r.lo)/4)));
        const left=fitSpan(p.slice(r.lo,mid+1),budget,segmentTangent(r.segment,true),t,false);
        const right=fitSpan(p.slice(mid,r.hi+1),budget,t,segmentTangent(r.segment,false),false);
        if(left[left.length-1].type==='C'&&right[0].type==='C')right[0].smoothStart=true;
        const ss=left.concat(right);
        if(ss[0].type==='C')ss[0].smoothStart=r.segment.smoothStart;
        const replacement=mapRecords(ss,r.lo,r.hi,budget);if(!replacement)return segments;
        next.push(...replacement);changed=true;
      }
      if(!changed)return segments;
      records=next;
    }
    return crossings(records).size?segments:records.map(r=>r.segment);
  }

  function fitChain(c,tol,exact=false) {
    tol=Math.min(tol,c.detailTolerance||tol);
    // A tighter distance fit still protects openings in the initial neighborhood.
    c.clearanceTolerance??=tol;
    c.primitive=null;c.fitTolerance=exact?0:tol;c.exact=exact;c.sampleFallback=false;
    let p=(exact?c.raw:c.samples||c.raw).slice();
    const preserveStraight=c.preserveStraight||c.samples===c.raw;
    if(!c.freeLoop){p[0]=c.a.p;p[p.length-1]=c.b.p;}
    // A long tangent estimate can point across another incident interface at
    // a tight junction. Tightening distance error alone retains that direction.
    // On an implicated chain, constrain only departures outside the original
    // edge's 90-degree sector. Usually the first coverage link supplies that
    // direction. When incident observations nearly coincide, use the central
    // lattice direction to separate their tangents. Check the full graph again.
    if(!exact&&!c.freeLoop&&c.retry&&c.segments?.length) {
      for(const start of [true,false]) {
        const node=start?c.a:c.b;if(node.out.length<3)continue;
        const last=c.raw.length-1,a=c.raw[start?0:last],b=c.raw[start?1:last-1];
        const source=unit(b.x-a.x,b.y-a.y),segment=c.segments[start?0:c.segments.length-1];
        const old=segmentTangent(segment,start),sign=start?1:-1;
        if(sign*(old.x*source.x+old.y*source.y)<Math.abs(old.x*source.y-old.y*source.x)) {
          const last=p.length-1,a=p[start?0:last-1],b=p[start?1:last];
          const coverage=unit(b.x-a.x,b.y-a.y);
          c[start?'repairTangentA':'repairTangentB']=node.crowdedCoverage?(start?source:{x:-source.x,y:-source.y}):coverage;
        }
      }
    }
    if(exact)c.segments=rawSegments(p);
    else if(c.curveGuide)c.segments=c.curveGuide;
    else if(c.guide)c.segments=c.guide.slice(1).map((q,i)=>line(c.guide[i],q));
    else if(c.samples===c.raw&&p.length<=13)c.segments=rawSegments(p);
    else if(c.freeLoop) {
      const primitive=closedPrimitive(p,tol);
      if(primitive){c.primitive=primitive;c.segments=primitive.segments;}
      else {
        const poly=fitPolygon(p,tol),capsule=fitCapsule(p,tol);
        const capsuleWins=capsule&&(!poly||capsule.error.rms<poly.error.rms*.95);
        if(poly&&!capsuleWins)c.segments=poly.points.slice(1).map((q,i)=>line(poly.points[i],q));
        else {
          const rounded=roundedRectangle(p,tol);
          if(rounded&&(!capsule||rounded.error.rms<=capsule.error.rms+.02))c.primitive=rounded;
          c.segments=c.primitive?.segments||capsule?.segments||fitClosed(p,tol,true,preserveStraight);
        }
      }
    } else if(c.closed)c.segments=fitClosed(p,tol,false,preserveStraight,c.repairTangentA,c.repairTangentB);
    else {
      const ta=c.repairTangentA||c.tangentA,tb=c.repairTangentB||c.tangentB;
      const retained=(c.junctionOriginalA||c.junctionOriginalB)&&fitJunctionBranch(p,c,tol,ta,tb,preserveStraight);
      c.segments=retained||fitOpen(p,tol,ta,tb,preserveStraight);
    }
    if(!exact&&!c.primitive&&!c.guide&&!c.curveGuide)c.segments=repairSpanCrossings(p,c.segments,tol);
    c.flatTolerance=.0125;
    c.flat=flatten(c.segments,c.flatTolerance);
    // The final assembled chain's fidelity is checked too. Safe topology alone
    // does not justify accepting a poor geometric approximation.
    if(!exact&&!bidirectionalError(p,c.flat,tol+.02)) {
      c.primitive=null;c.sampleFallback=true;c.segments=rawSegments(p);c.flat=flatten(c.segments,.0125);
    }
    if(!exact&&!clearancePreserved(p,c.flat,c.clearanceTolerance)) {
      c.clearanceRetries=(c.clearanceRetries||0)+1;
      if(c.curveGuide||c.guide)c.clearanceGuideDrops=(c.clearanceGuideDrops||0)+1;
      const tighter=tol*.5;
      if(tighter>1e-5&&tighter<tol-1e-9) {
        c.detailTolerance=Math.min(c.detailTolerance,tighter);
        if(c.curveGuide)c.curveGuide=null;
        if(c.guide)c.guide=null;
        c.guideKind=null;
        fitChain(c,tighter);
      }
      else {
        c.primitive=null;c.sampleFallback=true;c.segments=rawSegments(p);c.flat=flatten(c.segments,.0125);
      }
    }
  }
  const ownershipIndexes=new WeakMap();
  function ownershipIndex(faces) {
    let index=ownershipIndexes.get(faces);if(index)return index;
    // Witnesses and probes are fixed before fitting. Build their spatial tree
    // only when a curved chain or a joint proposal first needs a query.
    let root;
    const build=items=>{
      if(!items.length)return null;
      let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
      for(const {p} of items){minX=Math.min(minX,p.x);minY=Math.min(minY,p.y);maxX=Math.max(maxX,p.x);maxY=Math.max(maxY,p.y);}
      if(items.length<=16)return {minX,minY,maxX,maxY,items};
      const axis=maxX-minX>=maxY-minY?'x':'y';items.sort((a,b)=>a.p[axis]-b.p[axis]);
      const middle=items.length>>1;
      return {minX,minY,maxX,maxY,left:build(items.slice(0,middle)),right:build(items.slice(middle))};
    };
    function query(minX,minY,maxX,maxY,match,overlaps=null) {
      if(root===undefined) {
        const points=[];
        for(const face of faces)for(const p of [face.witness,...(face.probes||[])])points.push({id:points.length,p,face:face.id});
        root=build(points);
      }
      function visit(node) {
        if(!node||node.maxX<minX||node.minX>maxX||node.maxY<minY||node.minY>maxY)return false;
        if(overlaps&&!overlaps(node))return false;
        if(!node.items)return visit(node.left)||visit(node.right);
        for(const item of node.items){const p=item.p;if(p.x>=minX&&p.x<=maxX&&p.y>=minY&&p.y<=maxY&&match(item))return true;}
        return false;
      }
      return visit(root);
    }
    const paths=new WeakMap();
    function geometry(c) {
      // Repairs may reuse the chain object. Fitters replace their segment or
      // flattened arrays when they change geometry; intersection refinement
      // preserves the commands while replacing the polyline and its budget.
      const previous=paths.get(c.segments);
      if(previous&&previous.source===c.flat&&previous.tolerance===c.flatTolerance)return previous;
      let flat=c.flat,uncertainAt=null;
      if(faces.length&&c.segments.some(s=>s.type!=='L')) {
        const check=(points,first,error)=>{
          for(let i=first+1;i<points.length&&!uncertainAt;i++) {
            const a=points[i-1],b=points[i];
            const margin=error+32*Number.EPSILON*Math.max(1,Math.abs(a.x),Math.abs(a.y),Math.abs(b.x),Math.abs(b.y));
            // For oblique chords, their axis-aligned bounds can span many distant points.
            // The two sign-extreme corners of the padded box suffice to test its line.
            const forwardX=b.x>a.x,forwardY=b.y>a.y,pad=2*margin;
            const overlaps=a.x===b.x||a.y===b.y?null:box=>
              orientationSign(a,b,{x:forwardY?box.maxX+pad:box.minX-pad,y:forwardX?box.minY-pad:box.maxY+pad})<=0&&
              orientationSign(a,b,{x:forwardY?box.minX-pad:box.maxX+pad,y:forwardX?box.maxY+pad:box.minY-pad})>=0;
            query(Math.min(a.x,b.x)-margin,Math.min(a.y,b.y)-margin,Math.max(a.x,b.x)+margin,Math.max(a.y,b.y)+margin,item=>{
              if(segmentDistance(item.p,a,b)>margin)return false;
              uncertainAt=item.p;return true;
            },overlaps);
          }
        };
        // A chord can change winding only for points in its error envelope.
        // Use an independent ownership polyline so trials never alter accepted
        // intersection records or junction rays. Straight commands have no tube.
        flatten(c.segments,c.flatTolerance,check);
        if(uncertainAt&&c.flatTolerance>.001){uncertainAt=null;flat=flatten(c.segments,.001,check);}
      }
      const result={flat,uncertainAt,source:c.flat,tolerance:c.flatTolerance};
      paths.set(c.segments,result);return result;
    }
    index={query,geometry};ownershipIndexes.set(faces,index);return index;
  }
  function createJointOwnershipValidator(g,faces) {
    const index=ownershipIndex(faces),accepted=g.chains.map(index.geometry);
    // Cache exact per-ring area and points. Recompute complete affected rings
    // with the existing arithmetic, rather than accumulating area deltas that
    // could change the sign of a nearly collapsed face through cancellation.
    const records=[],rings=faces.map(()=>[]),route=new Int32Array(g.chains.length*2).fill(-1);
    for(const face of faces)for(let ring=0;ring<g.loops[face.id].length;ring++) {
      const edges=g.loops[face.id][ring],points=ringPoints(edges,accepted,'flat'),id=records.length;
      records.push({id,face:face.id,ring,edges,points,area:area(points),raw:null});rings[face.id].push(id);
      for(const edge of edges)route[edge]=id;
    }
    const updateRings=replacements=>{
      const affected=new Set(),paths=accepted.slice();
      for(const [id,c] of replacements) {
        paths[id]=index.geometry(c);
        for(const half of [id*2,id*2+1])if(route[half]>=0)affected.add(route[half]);
      }
      const updates=new Map();
      for(const id of affected){const points=ringPoints(records[id].edges,paths,'flat');updates.set(id,{points,area:area(points)});}
      return {updates,paths};
    };
    let last=null;
    const check=replacements=>{
      const {updates,paths}=updateRings(replacements),changed=[],points=new Map(),bad=new Set();
      last={replacements,updates};
      const affectedFaces=new Set([...updates.keys()].map(id=>records[id].face));
      for(const face of affectedFaces) {
        const signed=rings[face].reduce((sum,id)=>sum+(updates.get(id)||records[id]).area,0);
        if(signed<=1e-8)for(const id of rings[face])for(const edge of records[id].edges)bad.add(edge>>1);
      }
      for(const [id,c] of replacements) {
        const old=accepted[id].flat,trial=paths[id].flat;
        if(paths[id].uncertainAt)bad.add(id);
        if(old===trial)continue;
        const box={minX:Infinity,minY:Infinity,maxX:-Infinity,maxY:-Infinity};
        for(const path of [old,trial])for(const p of path){box.minX=Math.min(box.minX,p.x);box.minY=Math.min(box.minY,p.y);box.maxX=Math.max(box.maxX,p.x);box.maxY=Math.max(box.maxY,p.y);}
        changed.push({c,old,trial,minY:box.minY,maxY:box.maxY});
        index.query(box.minX,box.minY,box.maxX,box.maxY,item=>{points.set(item.id,item);return false;});
      }
      for(const {p,face:owner} of points.values()) {
        const parity=new Set();
        // Endpoint connectors cancel across a complete set of replacements.
        // A changed open path toggles both incident faces. Evaluate it even
        // outside its horizontal bounds so moved junctions cancel correctly.
        for(const {c,old,trial,minY,maxY} of changed)if(p.y>=minY&&p.y<maxY&&inside(p,old)!==inside(p,trial)) {
          for(const face of [c.right,c.left])if(face>=0){
            if(parity.has(face))parity.delete(face);else parity.add(face);
          }
        }
        if(!parity.size)continue;
        const owners=new Set([owner]);
        for(const face of parity){if(owners.has(face))owners.delete(face);else owners.add(face);}
        // Match the full validator's raw-band attribution, including unchanged
        // interfaces in a loop. Diagnostic blame does not identify every
        // proposal that must be retried after a joint rejection.
        let found=false;
        for(const face of new Set([owner,...[...owners].sort((a,b)=>a-b)]))for(const id of rings[face]) {
          const record=records[id],candidate=(updates.get(id)||record).points;
          record.raw??=g.rawRings?.[face]?.[record.ring]||ringPoints(record.edges,g.chains);
          if(inside(p,candidate)===inside(p,record.raw))continue;
          let localized=false;
          for(const edge of record.edges) {
            const id=edge>>1,c=replacements.get(id)||g.chains[id];
            if(insideSwept(p,c.raw,paths[id].flat)){bad.add(id);localized=true;}
          }
          if(!localized)for(const edge of record.edges)bad.add(edge>>1);
          found=true;
        }
        if(!found)for(const id of rings[owner])for(const edge of records[id].edges)bad.add(edge>>1);
      }
      return {ok:bad.size===0,bad,checkedPoints:points.size};
    };
    return {
      validate:check,
      commit(replacements) {
        const updates=last?.replacements===replacements?last.updates:updateRings(replacements).updates;
        for(const [id,value] of updates){records[id].points=value.points;records[id].area=value.area;}
        for(const [id,c] of replacements)accepted[id]=index.geometry(c);
        last=null;
      },
    };
  }
  function createJointFitBatch(g,faces) {
    // Keep proposals detached until the complete graph validates. prepare()
    // flushes overlapping reservations before another proposal reads a chain.
    let pending=[],pendingIds=new Set(),accepted=0,intersections=null,ownership=null;
    function flush() {
      const groups=pending;
      pending=[];pendingIds=new Set();
      const admitted=new Set(),exhausted=new Set(),failedPreferred=new Map();
      const advance=entry=>{
        const group=entry.group;
        if(exhausted.has(group))return null;
        const trial=group.next?.();
        if(!trial){exhausted.add(group);return null;}
        for(const id of trial.replacements.keys())if(!group.ids.has(id))throw Error('Joint-fit alternative exceeds reserved chains');
        return {group,trial};
      };
      const tryCommit=entries=>{
        const replacements=new Map();
        for(const {trial} of entries)for(const [id,c] of trial.replacements)replacements.set(id,c);
        const candidate={...g,chains:g.chains.map(c=>replacements.get(c.id)||c)};
        // Refinement mutates chains; isolated proposals must use the ordinary
        // graph gates without changing either their accepted neighbors or budget.
        intersections??=createIntersectionValidator(g);
        ownership??=createJointOwnershipValidator(g,faces);
        const validation=validate(candidate,faces,false,false,{intersections:intersections.validate(replacements),ownership:ownership.validate(replacements)});
        if(!validation.ok) {
          if(entries.length===1&&entries[0].trial===entries[0].group)failedPreferred.set(entries[0].group,accepted);
          return validation;
        }
        for(const {trial} of entries)for(const [id,p] of trial.positions)g.nodes.get(id).p=p;
        for(const [id,c] of replacements) {
          c.a=g.nodes.get(c.a.id);c.b=g.nodes.get(c.b.id);g.chains[id]=c;
        }
        intersections.commit(replacements);ownership.commit(replacements);
        for(const {group} of entries)admitted.add(group);
        accepted+=entries.length;
        return validation;
      };
      // Preserve cooperative preferred fits and alternatives: a boundary move
      // can become valid only when a disjoint neighboring boundary moves too.
      let remaining=groups.map(group=>({group,trial:group}));
      while(remaining.length) {
        const validation=tryCommit(remaining);if(validation.ok)break;
        const survivors=[];let advanced=false;
        for(const entry of remaining) {
          if(![...entry.trial.replacements.keys()].some(id=>validation.bad.has(id))){survivors.push(entry);continue;}
          advanced=true;
          const alternative=advance(entry);if(alternative)survivors.push(alternative);
        }
        if(!advanced)break;
        remaining=survivors;
      }
      // Joint rejection need not disprove each group alone, and raw-band
      // attribution may name only an unchanged chain. Reconsider omitted
      // preferred fits against the accepted graph, then any unconsumed ranks.
      // Never undo an admitted group or retain a history of full trial geometry.
      for(const group of groups)if(!admitted.has(group)) {
        let entry={group,trial:group};
        if(failedPreferred.get(group)===accepted)entry=advance(entry);
        while(entry) {
          if(tryCommit([entry]).ok)break;
          entry=advance(entry);
        }
      }
    }
    return {
      prepare(ids) {
        for(const id of ids)if(pendingIds.has(id)){flush();break;}
      },
      submit(replacements,positions=new Map(),next=null,ids=replacements.keys()) {
        const reserved=new Set(ids);
        for(const id of replacements.keys())if(!reserved.has(id))throw Error('Joint-fit proposal exceeds reserved chains');
        for(const id of reserved)if(pendingIds.has(id))throw Error('Overlapping joint-fit proposals');
        pending.push({replacements,positions,next,ids:reserved});
        for(const id of reserved)pendingIds.add(id);
        if(pending.length===16)flush();
      },
      flush,
      get accepted(){return accepted;},
    };
  }

  function fitSharedStraightJunctions(g,faces,tol) {
    // Use independently supported straight sample spans to propose a line through a
    // short shared chain. This changes fitted positions only: source samples
    // and every incident chain's existing distance/clearance budget stay fixed.
    const incident=new Map();
    for(const c of g.chains)if(!c.freeLoop&&!c.closed)for(const [node,start] of [[c.a,true],[c.b,false]]) {
      if(!incident.has(node.id))incident.set(node.id,[]);
      incident.get(node.id).push({c,start,node});
    }
    const edited=new Set(),batch=createJointFitBatch(g,faces);
    for(const initial of g.chains.slice()) {
      if(initial.freeLoop||initial.closed)continue;
      const affectedIds=new Set();
      for(const node of [initial.a,initial.b])for(const entry of incident.get(node.id)||[])affectedIds.add(entry.c.id);
      batch.prepare(affectedIds);
      const bridge=g.chains[initial.id];
      if(bridge.freeLoop||bridge.closed||bridge.exact||bridge.guide||bridge.curveGuide||dist(bridge.a.p,bridge.b.p)<2||dist(bridge.a.p,bridge.b.p)>12)continue;
      const nodes=[bridge.a,bridge.b];
      if(nodes.some(n=>n.locked||edited.has(n.id)||(incident.get(n.id)||[]).length!==3))continue;
      for(const shared of [bridge.left,bridge.right]) {
        if(shared<0)continue;
        const neighbors=nodes.map(node=>(incident.get(node.id)||[]).map(e=>({...e,c:g.chains[e.c.id]})).filter(e=>e.c!==bridge&&(e.c.left===shared||e.c.right===shared)));
        if(neighbors.some(entries=>entries.length!==1))continue;
        const entries=neighbors.map(entries=>entries[0]);
        if(entries.some(e=>e.c.exact||e.c.guide||e.c.curveGuide))continue;
        const supports=entries.map(e=>straightSpans(e.c.samples,Math.min(tol,e.c.fitTolerance),null,null)
          .filter(span=>Math.min(dist(span.segment.a,e.node.p),dist(span.segment.b,e.node.p))<=3)
          .sort((a,b)=>Math.min(dist(a.segment.a,e.node.p),dist(a.segment.b,e.node.p))-Math.min(dist(b.segment.a,e.node.p),dist(b.segment.b,e.node.p)))[0]);
        if(supports.some(s=>!s))continue;
        // Leave source evidence for the remote terminal when its established
        // tangent conflicts with a support that otherwise reaches that node.
        // The remaining prefix/suffix is fitted afresh with both directions.
        for(let i=0;i<entries.length;i++) {
          const e=entries[i],span=supports[i],c=e.c;
          const remote=segmentTangent(c.segments[e.start?c.segments.length-1:0],!e.start);
          if(!remote||tangentsAgree(span.segment,e.start?null:remote,e.start?remote:null))continue;
          const last=c.samples.length-1,direction=segmentTangent(span.segment);
          if(e.start?span.hi!==last:span.lo!==0)continue;
          const project=p=>{const t=(p.x-span.segment.a.x)*direction.x+(p.y-span.segment.a.y)*direction.y;return point(span.segment.a.x+t*direction.x,span.segment.a.y+t*direction.y);};
          if(e.start) {
            while(span.hi>span.lo&&dist(c.samples[span.hi],c.samples[last])<3)span.hi--;
            span.segment=line(span.segment.a,project(c.samples[span.hi]));
          } else {
            while(span.lo<span.hi&&dist(c.samples[span.lo],c.samples[0])<3)span.lo++;
            span.segment=line(project(c.samples[span.lo]),span.segment.b);
          }
        }
        if(supports.some(span=>dist(span.segment.a,span.segment.b)<12))continue;
        const direction=unit(bridge.b.p.x-bridge.a.p.x,bridge.b.p.y-bridge.a.p.y);
        const directions=supports.map(span=>{const d=segmentTangent(span.segment);return d.x*direction.x+d.y*direction.y>=0?d:{x:-d.x,y:-d.y};});
        if(directions[0].x*directions[1].x+directions[0].y*directions[1].y<Math.cos(.02))continue;
        const existing=bridge.segments.concat(...entries.map(e=>e.c.segments.filter(s=>Math.min(dist(s.a,e.node.p),dist(s.b,e.node.p))<=3)));
        if(existing.every(s=>s.type==='L'&&Math.abs(segmentTangent(s).x*directions[0].x+segmentTangent(s).y*directions[0].y)>=Math.cos(.02)))continue;
        const evidence=[],fitting=[];
        for(const e of entries) {
          const points=e.start?e.c.samples:e.c.samples.slice().reverse(),limit=Math.min(tol,e.c.fitTolerance);
          for(const p of points) {
            const d=dist(p,e.node.p);if(d>8)break;
            evidence.push({p,limit});if(d>=1.75)fitting.push(p);
          }
        }
        if(fitting.length<8)continue;
        const model=fitLineTLS(fitting);
        if(model.rms>.1||model.max>.2)continue;
        const weights=supports.map(span=>dist(span.segment.a,span.segment.b));
        const tangent=unit(directions.reduce((sum,d,i)=>sum+d.x*weights[i],0),directions.reduce((sum,d,i)=>sum+d.y*weights[i],0));
        if(directions.some(d=>d.x*tangent.x+d.y*tangent.y<Math.cos(.02)))continue;
        const normal={x:-tangent.y,y:tangent.x},distance=p=>(p.x-model.x)*normal.x+(p.y-model.y)*normal.y;
        for(const p of bridge.samples)evidence.push({p,limit:Math.min(tol,bridge.fitTolerance)});
        for(const node of nodes)evidence.push({p:node.p,limit:Math.min(tol,...incident.get(node.id).map(e=>g.chains[e.c.id].fitTolerance))});
        // The feasible offset interval accounts for each chain's own budget.
        // A least-squares line alone may miss a lattice endpoint that a nearby
        // parallel line can fit without spending any additional tolerance.
        let lower=-Infinity,upper=Infinity;
        for(const {p,limit} of evidence){const d=distance(p);lower=Math.max(lower,d-limit+1e-4);upper=Math.min(upper,d+limit-1e-4);}
        if(lower>upper)continue;
        const offset=clamp(0,lower,upper),positions=new Map(nodes.map(node=>{
          const d=distance(node.p)-offset;return [node.id,point(node.p.x-d*normal.x,node.p.y-d*normal.y)];
        }));
        if(nodes.every(n=>dist(n.p,positions.get(n.id))<.01))continue;
        // Reuse one trial node object across its incident chains, just as the
        // planar graph does. Unchanged nodes retain their object identity.
        const trialNodes=new Map(nodes.map(node=>[node.id,{...node,p:positions.get(node.id)}]));
        const affected=new Map();
        for(const node of nodes)for(const entry of incident.get(node.id))affected.set(entry.c.id,g.chains[entry.c.id]);
        const selected=new Set([bridge.id,...entries.map(e=>e.c.id)]),replacements=new Map();let ok=true;
        for(const c of affected.values()) {
          const trial={...c,a:trialNodes.get(c.a.id)||c.a,b:trialNodes.get(c.b.id)||c.b,detailTolerance:Math.min(tol,c.fitTolerance)};
          if(!positions.has(c.a.id))trial.repairTangentA=segmentTangent(c.segments[0],true);
          if(!positions.has(c.b.id))trial.repairTangentB=segmentTangent(c.segments[c.segments.length-1],false);
          for(const [node,start] of [[c.a,true],[c.b,false]])if(positions.has(node.id)) {
            const key=start?'tangentA':'tangentB',repair=start?'repairTangentA':'repairTangentB';trial[repair]=null;
            if(selected.has(c.id)) {
              const q=sampleOffset(c.samples,start?0:c.samples.length-1,start?3:-3,false),p=positions.get(node.id);
              const sign=(q.x-p.x)*tangent.x+(q.y-p.y)*tangent.y>=0?1:-1;
              trial[key]={x:tangent.x*sign*(start?1:-1),y:tangent.y*sign*(start?1:-1)};
            } else {trial[key]=null;trial[start?'junctionOriginalA':'junctionOriginalB']=node.p;}
          }
          const neighbor=entries.findIndex(e=>e.c.id===c.id);
          if(neighbor>=0) {
            const entry=entries[neighbor],span=supports[neighbor],budget=Math.min(tol,c.fitTolerance);
            if(entry.start) {
              const straight=line(trial.a.p,span.segment.b),rest=c.samples.slice(span.hi);
              rest[0]=straight.b;rest[rest.length-1]=trial.b.p;
              const fitted=rest.length>1?fitOpen(rest,budget,segmentTangent(straight),trial.repairTangentB||trial.tangentB,true):[];
              if(fitted.length&&!tangentsAgree(fitted[0],segmentTangent(straight),null)){ok=false;break;}
              trial.segments=[straight,...fitted];
            } else {
              const straight=line(span.segment.a,trial.b.p),rest=c.samples.slice(0,span.lo+1);
              rest[0]=trial.a.p;rest[rest.length-1]=straight.a;
              const fitted=rest.length>1?fitOpen(rest,budget,trial.repairTangentA||trial.tangentA,segmentTangent(straight),true):[];
              if(fitted.length&&!tangentsAgree(fitted[fitted.length-1],null,segmentTangent(straight))){ok=false;break;}
              trial.segments=[...fitted,straight];
            }
            trial.exact=false;trial.sampleFallback=false;trial.fitTolerance=budget;
            trial.flat=flatten(trial.segments,trial.flatTolerance);
          } else if(c.id===bridge.id) {
            trial.segments=[line(trial.a.p,trial.b.p)];trial.flat=flatten(trial.segments,trial.flatTolerance);
            trial.exact=false;trial.sampleFallback=false;
          } else fitChain(trial,tol);
          if(selected.has(c.id)) {
            // Retain the fitted terminal directions, including the small
            // residual difference allowed between the two source supports.
            // A fixed remote junction may prevent exact collinearity.
            for(const [node,start] of [[c.a,true],[c.b,false]])if(positions.has(node.id)) {
              trial[start?'tangentA':'tangentB']=segmentTangent(trial.segments[start?0:trial.segments.length-1],start);
            }
            trial.sharedLineFit=true;
          }
          if(!same(trial.segments[0].a,trial.a.p)||!same(trial.segments[trial.segments.length-1].b,trial.b.p)||
            trial.segments.some((segment,i)=>i&&!same(trial.segments[i-1].b,segment.a))){ok=false;break;}
          if(!positions.has(c.a.id)&&!tangentsAgree(trial.segments[0],segmentTangent(c.segments[0],true),null)||
            !positions.has(c.b.id)&&!tangentsAgree(trial.segments[trial.segments.length-1],null,segmentTangent(c.segments[c.segments.length-1],false))){ok=false;break;}
          if(trial.exact||trial.sampleFallback||!bidirectionalError(c.samples,trial.flat,Math.min(tol,c.fitTolerance))||!clearancePreserved(c.samples,trial.flat,c.clearanceTolerance)){ok=false;break;}
          replacements.set(c.id,trial);
        }
        if(!ok)continue;
        const short=replacements.get(bridge.id);
        if(short.segments.some(s=>s.type!=='L'||!tangentsAgree(s,tangent,tangent)))continue;
        batch.submit(replacements,positions);
        for(const node of nodes)edited.add(node.id);
        break;
      }
    }
    batch.flush();return batch.accepted;
  }

  function prepareJunctionTerminal(c,start,node) {
    // This split and its source window are independent of the trial tangent.
    // Retain them once while evaluating all candidate angles at this node.
    const original=start?c.segments:c.segments.slice().reverse().map(reverse);
    let length=0,anchor=null,suffix=[];
    const interpolate=(a,b,t)=>point(a.x+(b.x-a.x)*t,a.y+(b.y-a.y)*t);
    for(let index=0;index<original.length;index++) {
      const s=original[index];
      if(!['L','C','A'].includes(s.type))return null;
      const samples=s.type==='L'?[s.a,s.b]:Array.from({length:33},(_,i)=>s.type==='C'?cubicPoint(s,i/32):ellipsePoint(s,s.start+s.delta*i/32));
      let t=1;
      for(let i=1;i<samples.length;i++) {
        const step=dist(samples[i-1],samples[i]);
        if(length+step>=8) {t=(i-1+(8-length)/step)/(samples.length-1);length=8;break;}
        length+=step;
      }
      if(t<1) {
        if(s.type==='L') {
          anchor=interpolate(s.a,s.b,t);suffix.push(line(anchor,s.b));
        } else if(s.type==='A') {
          const angle=s.start+s.delta*t;anchor=ellipsePoint(s,angle);
          suffix.push({...s,a:anchor,start:angle,delta:s.delta*(1-t),large:Math.abs(s.delta*(1-t))>Math.PI?1:0});
        } else {
          const a=interpolate(s.a,s.c1,t),b=interpolate(s.c1,s.c2,t),d=interpolate(s.c2,s.b,t);
          const e=interpolate(a,b,t),f=interpolate(b,d,t);anchor=interpolate(e,f,t);
          const retained={type:'C',a:anchor,c1:f,c2:d,b:s.b};
          // Rounding the subdivision controls can introduce a tiny crossing.
          if(cubicSelfIntersects(retained))return null;
          suffix.push(retained);
        }
        suffix=suffix.concat(original.slice(index+1));break;
      }
      anchor=s.b;
      if(length>=8||index===original.length-1){suffix=original.slice(index+1);break;}
    }
    const source=start?c.samples:c.samples.slice().reverse();
    let cut=source.length-1;
    if(suffix.length) {
      // Match the first contiguous source encounter with this fitted anchor.
      // A remote return may pass even closer to it; including that detour in a
      // local prefix would discard the original contour correspondence.
      const allowance=c.fitTolerance+(c.flatTolerance??.0125);
      let best=Infinity,entered=false;
      for(let i=1;i<source.length;i++) {
        const distance=segmentDistance(anchor,source[i-1],source[i]);
        if(distance>allowance){if(entered)break;continue;}
        entered=true;
        if(distance<best){best=distance;cut=i;}
      }
      if(!entered)return null;
    }
    const points=source.slice(0,cut);points[0]=original[0].a;points.push(anchor);
    const spliceTangent=suffix.length?segmentTangent(suffix[0],true):segmentTangent(original[original.length-1],false);
    const otherTangent=segmentTangent(c.segments[start?c.segments.length-1:0],!start);
    const scoringSamples=c.samples.filter(p=>dist(p,node)<=8);
    // Keep the suffix in output order. Moved-node trials copy this prepared
    // record, so share its lazy flattening across their angle candidates.
    if(!start)suffix=suffix.reverse().map(reverse);
    let flat;
    const flatSuffix=()=>{
      if(!flat){flat=flatten(suffix,.0125);if(start)flat=flat.slice(1);}
      return flat;
    };
    return {c,start,points,suffix,flatSuffix,spliceTangent,otherTangent,scoringSamples};
  }
  function fitJunctionTerminal(prepared,tangent,tol) {
    const {c,start,points,suffix,spliceTangent:tb}=prepared;
    const ta=start?tangent:{x:-tangent.x,y:-tangent.y};
    const fitted=fitOpen(points,tol,ta,tb,c.preserveStraight);
    if(!fitted.length||!tangentsAgree(fitted[0],ta,null)||!tangentsAgree(fitted[fitted.length-1],null,tb))return null;
    const terminal=start?fitted:fitted.reverse().map(reverse);
    const segments=start?terminal.concat(suffix):suffix.concat(terminal),trial={...c,segments,primitive:null};
    trial[start?'tangentA':'tangentB']=tangent;trial[start?'repairTangentA':'repairTangentB']=null;
    const local=flatten(terminal,.0125);
    if(!suffix.length)trial.flat=local;
    else if(start)trial.flat=local.concat(prepared.flatSuffix());
    else trial.flat=prepared.flatSuffix().concat(local.slice(1));
    trial.flatTolerance=.0125;
    return trial;
  }
  function junctionNormalPosition(g,a,b,node,budget) {
    const shared=[a.c.left,a.c.right].find(face=>face>=0&&(face===b.c.left||face===b.c.right));
    if(shared===undefined)return null;
    const points=[];
    for(const entry of [a,b]) {
      const support=junctionContourSamples(g,entry,shared,node.p);
      if(support.length<6||Math.max(...support.map(p=>dist(p,node.p)))<10)return null;
      points.push(...support);
    }
    const u=unit(a.direction.x-b.direction.x,a.direction.y-b.direction.y),v={x:-u.y,y:u.x};
    const coordinates=points.map(p=>({x:(p.x-node.p.x)*u.x+(p.y-node.p.y)*u.y,y:(p.x-node.p.x)*v.x+(p.y-node.p.y)*v.y}));
    const q=leastSquares(coordinates.map(p=>[1,p.x,p.x*p.x]),coordinates.map(p=>p.y),3);
    if(!q)return null;
    const errors=coordinates.map(p=>Math.abs(p.y-q[0]-q[1]*p.x-q[2]*p.x*p.x));
    if(Math.max(...errors)>.2||Math.sqrt(errors.reduce((s,e)=>s+e*e,0)/errors.length)>.08)return null;
    const tangent=unit(u.x+q[1]*v.x,u.y+q[1]*v.y),normal={x:-tangent.y,y:tangent.x};
    const shift=clamp(q[0]/Math.sqrt(1+q[1]*q[1]),-budget,budget),position=point(node.p.x+normal.x*shift,node.p.y+normal.y*shift);
    return dist(position,node.p)<=budget+1e-9&&!same(position,node.p)?position:null;
  }
  function transportJunctionTerminal(e,node) {
    const c=e.c,index=e.start?0:c.segments.length-1,old=c.segments[index],s={...old};
    if(s.type!=='L'&&s.type!=='C')return null;
    const key=e.start?'a':'b',from=s[key],to=node.p;s[key]=to;
    if(s.type==='C') {
      const control=e.start?'c1':'c2',p=s[control];s[control]=point(p.x+to.x-from.x,p.y+to.y-from.y);
      if(cubicSelfIntersects(s))return null;
    }
    // Translating a cubic's first control retains its far tangent. A terminal
    // line has no control to translate, so its new direction also changes the
    // splice into the untouched branch. Do not create or sharpen that corner.
    const adjacent=c.segments[index+(e.start?1:-1)];
    if(adjacent) {
      const neighbor=segmentTangent(adjacent,e.start),before=segmentTangent(old,!e.start),after=segmentTangent(s,!e.start);
      if(after.x*neighbor.x+after.y*neighbor.y<before.x*neighbor.x+before.y*neighbor.y-1e-8)return null;
    }
    const segments=c.segments.slice();segments[index]=s;
    const trial={...c,segments,primitive:null,[e.start?'a':'b']:node};
    trial.flat=flatten(segments,.0125);trial.flatTolerance=.0125;
    const other=segmentTangent(c.segments[e.start?c.segments.length-1:0],!e.start);
    if(!tangentsAgree(trial.segments[e.start?trial.segments.length-1:0],e.start?null:other,e.start?other:null))return null;
    return trial;
  }
  function fitSharedSmoothJunctions(g,faces,tol) {
    const incident=new Map();
    for(const c of g.chains)if(!c.freeLoop&&!c.closed)for(const [node,start] of [[c.a,true],[c.b,false]]) {
      if(!incident.has(node.id))incident.set(node.id,[]);
      incident.get(node.id).push({id:c.id,start,node});
    }
    const batch=createJointFitBatch(g,faces);
    const outward=(c,start)=>{
      const t=segmentTangent(c.segments[start?0:c.segments.length-1],start);
      return start?t:{x:-t.x,y:-t.y};
    };
    for(const entries of incident.values()) {
      if(entries.length!==3)continue;
      batch.prepare(entries.map(e=>e.id));
      const node=entries[0].node;
      if(node.locked)continue;
      const arms=entries.map(e=>({...e,c:g.chains[e.id]}));
      if(arms.some(e=>e.c.exact||e.c.sampleFallback||e.c.guide||e.c.curveGuide||e.c.sharedLineFit))continue;
      for(const e of arms) {
        const samples=e.c.samples,last=samples.length-1;
        const q=sampleOffset(samples,e.start?0:last,e.start?6:-6,false);
        e.extent=dist(q,node.p);
        e.direction=unit(q.x-node.p.x,q.y-node.p.y);
      }
      let pair=null,best=-.95;
      for(let i=0;i<arms.length;i++)for(let j=i+1;j<arms.length;j++) {
        const a=arms[i],b=arms[j],dot=a.direction.x*b.direction.x+a.direction.y*b.direction.y;
        if(a.extent>=3&&b.extent>=3&&dot<best){best=dot;pair=[a,b];}
      }
      if(!pair)continue;
      const [a,b]=pair,ta=outward(a.c,a.start),tb=outward(b.c,b.start);
      if(hasSupportedJunctionCorner(g,a,b,node))continue;
      const nearTurn=e=>e.c.segments.some((s,i)=>i&&dist(s.a,node.p)<3&&
        segmentTangent(e.c.segments[i-1],false).x*segmentTangent(s,true).x+
        segmentTangent(e.c.segments[i-1],false).y*segmentTangent(s,true).y<Math.cos(.08));
      if(ta.x*tb.x+ta.y*tb.y<-Math.cos(.08)&&!nearTurn(a)&&!nearTurn(b))continue;
      const local=e=>{
        const out=[],samples=e.c.samples,step=e.start?1:-1;
        for(let i=e.start?0:samples.length-1;i>=0&&i<samples.length;i+=step) {
          const p=samples[i];out.push(p);if(dist(p,node.p)>=8)break;
        }
        return out;
      };
      const left=local(a).reverse(),right=local(b),source=left.concat(right.slice(1));
      const limit=Math.min(tol,a.c.fitTolerance,b.c.fitTolerance);
      if(findCorners(source,false,limit).some(i=>dist(source[i],node.p)<3))continue;
      const seeds=[];
      for(const e of pair.sort((u,v)=>u.c.fitTolerance-v.c.fitTolerance)) {
        const sign=e===a?1:-1,t=outward(e.c,e.start);
        seeds.push(Math.atan2(t.y*sign,t.x*sign));
        const supplied=e.c[e.start?'tangentA':'tangentB'];
        if(supplied)seeds.push(Math.atan2(supplied.y*sign*(e.start?1:-1),supplied.x*sign*(e.start?1:-1)));
      }
      seeds.push(Math.atan2(a.direction.y-b.direction.y,a.direction.x-b.direction.x));
      const angles=[];
      for(const step of [0,.025,-.025,.05,-.05,.075,-.075,.1,-.1,.125,-.125,.15,-.15])for(const seed of seeds) {
        const angle=seed+step;
        if(!angles.some(previous=>Math.abs(Math.atan2(Math.sin(angle-previous),Math.cos(angle-previous)))<.005))angles.push(angle);
      }
      for(const e of [a,b])e.terminal=prepareJunctionTerminal(e.c,e.start,node.p);
      if(!a.terminal||!b.terminal)continue;
      const third=arms.find(e=>e!==a&&e!==b);
      // The third arm depends only on node position. All angle recipes share
      // this detached branch while the batch reserves every incident chain.
      const positions=[{trialNode:node,branch:null}];
      const position=junctionNormalPosition(g,a,b,node,Math.min(tol,...arms.map(e=>e.c.fitTolerance)));
      if(position) {
        const trialNode={...node,p:position};
        const branch=transportJunctionTerminal(third,trialNode),limit=Math.min(tol,third.c.fitTolerance);
        if(branch&&bidirectionalError(third.c.samples,branch.flat,limit)&&clearancePreserved(third.c.samples,branch.flat,third.c.clearanceTolerance))
          positions.unshift({trialNode,branch});
      }
      const materialize=({trialNode,branch},angle)=>{
        const position=trialNode.p,moved=!!branch,tangent={x:Math.cos(angle),y:Math.sin(angle)},replacements=new Map();let ok=true;
        if(moved)replacements.set(third.id,branch);
        for(const e of [a,b]) {
          const sign=(e===a?1:-1)*(e.start?1:-1),constraint={x:tangent.x*sign,y:tangent.y*sign};
          const prepared=moved?{...e.terminal,c:{...e.c,[e.start?'a':'b']:trialNode},points:[position,...e.terminal.points.slice(1)]}:e.terminal;
          const trial=fitJunctionTerminal(prepared,constraint,Math.min(tol,e.c.fitTolerance));
          if(!trial){ok=false;break;}
          const other=e.terminal.otherTangent;
          const terminal=trial.segments[e.start?0:trial.segments.length-1];
          if(trial.exact||trial.sampleFallback||!tangentsAgree(terminal,e.start?constraint:null,e.start?null:constraint)||
            !tangentsAgree(trial.segments[e.start?trial.segments.length-1:0],e.start?null:other,e.start?other:null)||
            !bidirectionalError(e.c.samples,trial.flat,Math.min(tol,e.c.fitTolerance))||!clearancePreserved(e.c.samples,trial.flat,e.c.clearanceTolerance)) {ok=false;break;}
          for(let i=1;i<trial.segments.length;i++)if(
            segmentTangent(trial.segments[i-1],false).x*segmentTangent(trial.segments[i],true).x+
            segmentTangent(trial.segments[i-1],false).y*segmentTangent(trial.segments[i],true).y<Math.cos(.08)) {
            const p=trial.segments[i].a;
            const turn=segmentTangent(trial.segments[i-1],false).x*segmentTangent(trial.segments[i],true).x+
              segmentTangent(trial.segments[i-1],false).y*segmentTangent(trial.segments[i],true).y;
            const oldCorner=e.c.segments.some((s,j)=>j&&dist(s.a,p)<2&&
              segmentTangent(e.c.segments[j-1],false).x*segmentTangent(s,true).x+
              segmentTangent(e.c.segments[j-1],false).y*segmentTangent(s,true).y<=turn+1e-8);
            if(dist(p,node.p)<8||!oldCorner){ok=false;break;}
          }
          if(!ok)break;
          replacements.set(e.id,trial);
        }
        if(!ok)return null;
        return replacements;
      };
      // Keep only ranked recipes while batches are pending. Full trial chains
      // are materialized lazily, one alternative per node at a time.
      const recipes=[];
      // Ranking belongs to this pass; replayed recipes need only their geometry.
      for(const position of positions)for(const angle of angles) {
        const replacements=materialize(position,angle);
        if(!replacements)continue;
        let score=0;
        for(const e of [a,b]) {
          const trial=replacements.get(e.id),points=e.terminal.scoringSamples;
          score+=points.reduce((sum,p)=>sum+sq(nearestPolyline(p,trial.flat)),0)/points.length;
        }
        recipes.push({position,angle,score});
      }
      recipes.sort((a,b)=>a.score-b.score);
      let cursor=0;
      const next=()=>{
        while(cursor<recipes.length) {
          const {position,angle}=recipes[cursor++],replacements=materialize(position,angle);
          if(replacements)return {replacements,positions:position.branch?new Map([[node.id,position.trialNode.p]]):new Map()};
        }
        return null;
      };
      const first=next();
      if(first)batch.submit(first.replacements,first.positions,next,entries.map(e=>e.id));

    }
    batch.flush();return batch.accepted;
  }

  function fitGraph(g,faces,tol,guides=true,exact=false) {
    for(const n of g.nodes.values()){n.p=exact?n.original:n.evidence||n.original;n.locked=false;}
    for(const c of g.chains){
      c.guide=null;c.curveGuide=null;c.guideKind=null;c.primitive=null;c.retry=0;c.tangentA=null;c.tangentB=null;c.repairTangentA=null;c.repairTangentB=null;
      c.detailTolerance=tol;c.clearanceTolerance=null;
      c.preserveStraight=g.preserveDetails&&!exact&&c.samples!==c.raw;
      if(g.preserveDetails&&!exact) {
        // Opposite boundaries can each consume their error allowance. Limit
        // visible width changes as well as preventing an outline from closing.
        // Retain the quarter-pixel floor for noisy, one-pixel-wide features.
        for(const [side,id] of [[0,c.right],[1,c.left]])if(id>=0&&faces[id].color>=0&&!faces[id].omit) {
          const depth=faces[id].needsLocalDepth&&Number.isFinite(c.localDepth?.[side])?c.localDepth[side]:faces[id].depth;
          if(depth<=2) {
            c.detailTolerance=Math.min(c.detailTolerance,Math.max(.25,.15+.1*depth));
            c.preserveStraight=true;
          }
        }
      }
    }
    const primitiveFits=guides&&!exact&&g.smoothJunctions?new Map():null;
    const guideCount=guides&&!exact?installPolygonGuides(g,faces,tol,primitiveFits):0;
    g.primitiveGuides=primitiveFits?installPrimitiveGuides(g,faces,tol,primitiveFits):0;
    g.junctionJoins=!exact&&g.smoothJunctions?installJunctionTangents(g):0;
    for(const c of g.chains)fitChain(c,tol,exact);
    return guideCount;
  }
  function repairGraph(g,faces,tol,progress) {
    let validation=validate(g,faces),passes=0,globalExactFallback=false;
    const repaired=new Set();let incident;
    // Retry only implicated interfaces. One tiny feature must not force every
    // unrelated circle and smooth curve in the document down to raster stairs.
    while(!validation.ok&&passes<12) {
      passes++;
      const affected=new Set(validation.bad),reset=new Set();
      // Endpoints keep their identities throughout repair. Build their index
      // only when a displaced node requires neighboring chains to be reached.
      for(const id of affected) {
        const c=g.chains[id];if(c.freeLoop)continue;
        for(const n of [c.a,c.b]) {
          if(same(n.p,n.original)||reset.has(n.id))continue;
          reset.add(n.id);
          if(!incident) {
            incident=new Map();
            for(const chain of g.chains)if(!chain.freeLoop)for(const endpoint of [chain.a,chain.b]) {
              let ids=incident.get(endpoint.id);
              if(!ids){ids=[];incident.set(endpoint.id,ids);}
              ids.push(chain.id);
            }
          }
          for(const id of incident.get(n.id))affected.add(id);
        }
      }
      for(const id of reset){const n=g.nodes.get(id);n.p=n.original;n.locked=false;}
      progress(`Repairing ${affected.size} boundary chains locally (pass ${passes})`);
      for(const id of affected) {
        const c=g.chains[id];repaired.add(id);c.guide=null;c.curveGuide=null;c.guideKind=null;c.retry=Math.min(5,c.retry+1);
        // Coverage samples can pass within .02px of an ownership witness.
        // Four bounded refinements take the usual .25px detail budget below
        // that gap before exact fallback; each still passes every graph check.
        fitChain(c,c.fitTolerance/2,c.retry===5);
      }
      validation=validate(g,faces);
    }
    if(!validation.ok) {
      // Last-resort safety net, after local repairs have been exhausted.
      globalExactFallback=true;fitGraph(g,faces,0,false,true);validation=validate(g,faces,true);
    }
    return {validation,repairPasses:passes,repairedChains:repaired.size,globalExactFallback};
  }
  function orientationSign(a,b,c) {
    const dx=b.x-a.x,dy=b.y-a.y,cx=c.x-a.x,cy=c.y-a.y;
    // Zero factors give the exact sign without multiplication, even at the
    // limits of binary64. Shared endpoints and raster axes take these paths.
    if(dx===0||cy===0)return -Math.sign(dy)*Math.sign(cx)||0;
    if(dy===0||cx===0)return Math.sign(dx)*Math.sign(cy);
    if(equalCoordinates(b,c))return 0;
    const left=dx*cy,right=dy*cx,det=left-right;
    // Each product includes two rounded coordinate differences. Bound their
    // combined error and the final subtraction, including subnormal products.
    const error=8*Number.EPSILON*(Math.abs(left)+Math.abs(right))+8*Number.MIN_VALUE;
    if(Math.abs(det)>error)return Math.sign(det);
    const [ax,ay,bx,by,px,py]=scaledIntegers([a.x,a.y,b.x,b.y,c.x,c.y]);
    const exact=(bx-ax)*(py-ay)-(by-ay)*(px-ax);
    return exact>0n?1:exact<0n?-1:0;
  }
  function segmentConflict(a,b,c,d,allowEndpoint=false) {
    const tol=1e-8;
    const minX=Math.min(a.x,b.x),maxX=Math.max(a.x,b.x),minY=Math.min(a.y,b.y),maxY=Math.max(a.y,b.y);
    if(maxX<Math.min(c.x,d.x)-tol||Math.max(c.x,d.x)<minX-tol||maxY<Math.min(c.y,d.y)-tol||Math.max(c.y,d.y)<minY-tol)return false;
    const cSide=orientationSign(a,b,c),dSide=orientationSign(a,b,d);
    if(cSide*dSide<0&&orientationSign(c,d,a)*orientationSign(c,d,b)<=0)return true;
    // A true T contact is forbidden even when it is extremely close to an
    // allowed vertex. The metric near-contact allowance below is separate.
    if(cSide===0&&c.x>=minX&&c.x<=maxX&&c.y>=minY&&c.y<=maxY&&
      (!allowEndpoint||(!equalCoordinates(c,a)&&!equalCoordinates(c,b))))return true;
    if(dSide===0&&d.x>=minX&&d.x<=maxX&&d.y>=minY&&d.y<=maxY&&
      (!allowEndpoint||(!equalCoordinates(d,a)&&!equalCoordinates(d,b))))return true;
    if(cSide===0&&dSide===0&&!equalCoordinates(a,b)) {
      const axis=a.x===b.x?'y':'x';
      const lo=Math.max(Math.min(a[axis],b[axis]),Math.min(c[axis],d[axis]));
      const hi=Math.min(Math.max(a[axis],b[axis]),Math.max(c[axis],d[axis]));
      if(lo<hi||(!allowEndpoint&&lo===hi))return true;
    }
    // Keep the existing distance and area allowances for near contacts.
    const ab1=cross(a,b,c),ab2=cross(a,b,d),cd1=cross(c,d,a),cd2=cross(c,d,b);
    const touches=[];
    if(Math.abs(ab1)<=tol&&segmentDistance(c,a,b)<=tol)touches.push(c);
    if(Math.abs(ab2)<=tol&&segmentDistance(d,a,b)<=tol)touches.push(d);
    if(Math.abs(cd1)<=tol&&segmentDistance(a,c,d)<=tol)touches.push(a);
    if(Math.abs(cd2)<=tol&&segmentDistance(b,c,d)<=tol)touches.push(b);
    if(!touches.length)return false;
    if(!allowEndpoint)return true;
    // An allowed common vertex must not extend to an overlapping interval.
    return touches.some(p=>!((same(p,a)||same(p,b))&&(same(p,c)||same(p,d))))||
      (touches.some(p=>dist(p,touches[0])>tol));
  }
  function crossesRay(p,a,b) {
    if((a.y>p.y)===(b.y>p.y))return false;
    if(p.x<Math.min(a.x,b.x))return true;
    if(p.x>=Math.max(a.x,b.x))return false;
    const side=orientationSign(a,b,p);
    return b.y>a.y?side>0:side<0;
  }
  function inside(p,poly) {
    let yes=false;
    const scan=(lo,hi)=>{
      for(let i=lo+1;i<=hi;i++)if(crossesRay(p,poly[i-1],poly[i]))yes=!yes;
    };
    if(poly.length<80)scan(0,poly.length-1);
    else {
      // Reuse the distance-query tree. A horizontal ray cannot cross an edge
      // whose half-open vertical interval excludes the query.
      const visit=n=>{
        if(p.y<n.minY||p.y>=n.maxY)return;
        if(!n.left)scan(n.lo,n.hi);else{visit(n.left);visit(n.right);}
      };
      visit(polylineTree(poly));
    }
    return yes;
  }
  function insideSwept(p,raw,flat) {
    // Walk the same closed band as raw + reversed fit + raw start. Avoid
    // copying long contours for every displaced ownership witness.
    let yes=inside(p,raw)!==inside(p,flat);
    for(const [a,b] of [[raw[raw.length-1],flat[flat.length-1]],[flat[0],raw[0]]])
      if(crossesRay(p,a,b))yes=!yes;
    return yes;
  }
  function witnesses(ids,w,h,faces,preserveDetails=false,rgb=null,palette=[],noise=0,g=null) {
    const d=new Int32Array(w*h);d.fill(w+h);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const p=y*w+x;if(!x||!y||x===w-1||y===h-1||(x&&ids[p-1]!==ids[p])||(y&&ids[p-w]!==ids[p])||(x+1<w&&ids[p+1]!==ids[p])||(y+1<h&&ids[p+w]!==ids[p]))d[p]=0;
      else d[p]=Math.min(d[p],d[p-1]+1,d[p-w]+1);
    }
    for(let y=h-1;y>=0;y--)for(let x=w-1;x>=0;x--){const p=y*w+x;if(x+1<w&&ids[p]===ids[p+1])d[p]=Math.min(d[p],d[p+1]+1);if(y+1<h&&ids[p]===ids[p+w])d[p]=Math.min(d[p],d[p+w]+1);}
    for(const f of faces){f.depth=-1;f.witness=point(f.seed%w+.5,Math.floor(f.seed/w)+.5);}
    for(let p=0;p<d.length;p++){const f=faces[ids[p]];if(d[p]>f.depth){f.depth=d[p];f.witness=point(p%w+.5,Math.floor(p/w)+.5);}}
    if(preserveDetails) {
      const cells=new Map(),stride=Math.ceil(w/24);
      const confidence=p=>{const color=faces[ids[p]].color;if(color<0||!rgb)return 0;const paint=palette[color].rgb;return sq(rgb[3*p]-paint[0])+sq(rgb[3*p+1]-paint[1])+sq(rgb[3*p+2]-paint[2]);};
      for(let p=0;p<d.length;p++) {
        const x=p%w,y=Math.floor(p/w),id=ids[p],key=(Math.floor(y/24)*stride+Math.floor(x/24))*faces.length+id;
        const old=cells.get(key);if(old===undefined||d[p]>d[old]||d[p]===d[old]&&confidence(p)<confidence(old))cells.set(key,p);
      }
      const byFace=faces.map(()=>[]);for(const p of cells.values())if(d[p]>=1||faces[ids[p]].depth<=2&&confidence(p)<3*sq(Math.max(12,noise*1.4)))byFace[ids[p]].push(p);
      for(const f of faces) {
        const list=byFace[f.id],step=Math.max(1,Math.ceil(list.length/160));f.probes=[];
        for(let i=0;i<list.length;i+=step){const p=list[i];f.probes.push(point(p%w+.5,Math.floor(p/w)+.5));}
      }
      if(g) {
        // A connected outline can have a thick miter and thin branches. Measure
        // boundary depth locally so the miter does not mask those narrow runs.
        // Restrict this to faces with a narrow area-to-perimeter ratio; corner
        // normals on a broad fill can otherwise produce misleading low depths.
        // Already thin faces retain their established tolerance; this only
        // recovers protection hidden by a thick part of a connected network.
        const boundaryEdges=new Uint32Array(faces.length);
        for(const c of g.chains)for(const id of new Set([c.right,c.left]))if(id>=0)boundaryEdges[id]+=c.raw.length-1;
        for(const f of faces)f.needsLocalDepth=f.depth>2&&f.size/Math.max(1,boundaryEdges[f.id])<=3;
        const depthAt=(x,y,id,dx,dy)=>{
          let depth=0;
          for(let step=0;step<=4;step++) {
            const px=x+step*dx,py=y+step*dy;
            if(px<0||px>=w||py<0||py>=h)break;
            const p=py*w+px;if(ids[p]!==id)break;
            depth=Math.max(depth,d[p]);
          }
          return depth;
        };
        const needsDepth=id=>id>=0&&faces[id].color>=0&&!faces[id].omit&&faces[id].needsLocalDepth;
        // Starting at a boundary pixel, four unit inward steps reach only
        // integer depths 0..4. Count them instead of retaining and sorting edges.
        const percentile=bins=>{
          const total=bins.reduce((sum,count)=>sum+count,0);
          if(!total)return null;
          let rank=Math.floor((total-1)*.2);
          for(let depth=0;depth<bins.length;depth++) {
            rank-=bins[depth];if(rank<0)return depth;
          }
        };
        for(const c of g.chains) {
          const right=needsDepth(c.right),left=needsDepth(c.left);
          if(!right&&!left)continue;
          const local=[[0,0,0,0,0],[0,0,0,0,0]];
          for(let i=1;i<c.raw.length;i++) {
            const a=c.raw[i-1],b=c.raw[i],mx=(a.x+b.x)/2,my=(a.y+b.y)/2,nx=a.y-b.y,ny=b.x-a.x;
            if(right) {
              const x=Math.floor(mx+.5*nx),y=Math.floor(my+.5*ny);
              if(x>=0&&x<w&&y>=0&&y<h&&ids[y*w+x]===c.right)local[0][depthAt(x,y,c.right,nx,ny)]++;
            }
            if(left) {
              const x=Math.floor(mx-.5*nx),y=Math.floor(my-.5*ny);
              if(x>=0&&x<w&&y>=0&&y<h&&ids[y*w+x]===c.left)local[1][depthAt(x,y,c.left,-nx,-ny)]++;
            }
          }
          const depths=local.map(percentile);
          if(depths[0]!==null||depths[1]!==null)c.localDepth=depths;
        }
      }
    }
  }
  // Preserve command *occurrences* at the sparse boundaries of the flattened
  // path. flatten and the junction splices retain each command-end object.
  // An interior subdivision vertex has no entry on either side of its join.
  const intersectionPaths=new WeakMap();
  function intersectionGeometry(c) {
    const saved=intersectionPaths.get(c.flat);
    if(saved&&saved.segments===c.segments&&saved.tolerance===c.flatTolerance)return saved;
    const p=c.flat,starts=new Map(),ends=new Map(),unsafe=new Set();
    let first=0,last=0,cursor=0;
    for(let index=0;index<c.segments.length;index++) {
      const s=c.segments[index],begin=cursor;
      if(!p[begin]||!equalCoordinates(p[begin],s.a)){unsafe.add(index);break;}
      const constant=equalCoordinates(s.a,s.b)&&(s.type==='L'||
        (s.type==='C'&&equalCoordinates(s.a,s.c1)&&equalCoordinates(s.a,s.c2)));
      do {
        cursor++;
        if(cursor>=p.length){unsafe.add(index);break;}
        if(equalCoordinates(p[cursor-1],p[cursor])&&!constant)unsafe.add(index);
      } while(p[cursor]!==s.b);
      if(cursor>=p.length)break;
      if(constant)continue;
      if(s.type==='C'&&cubicSelfIntersects(s))unsafe.add(index);
      const occurrence={s,count:cursor-begin,tolerance:c.flatTolerance};
      starts.set(begin+1,{occurrence,start:true});ends.set(cursor,{occurrence,start:false});
      if(!first)first=begin+1;
      last=cursor;
    }
    if(cursor!==Math.max(0,p.length-1))unsafe.add(Math.max(0,c.segments.length-1));
    const result={segments:c.segments,tolerance:c.flatTolerance,starts,ends,first,last,unsafe};
    intersectionPaths.set(p,result);return result;
  }
  function sectionPoints(part) {
    if(part.points)return part.points;
    const {s}=part.occurrence;
    const points=s.type==='C'?[s.a,s.c1,s.c2,s.b]:[s.a,s.b];
    return part.points=part.start?points:points.reverse();
  }
  function cubicTerminalScale(part) {
    if(part.scale)return part.scale;
    const {s,count,tolerance}=part.occurrence;
    let a=s.a,h=s.c1,k=s.c2,b=s.b,scale=1;
    // Replay the original flatness decisions in the original direction. Only
    // the dyadic parameter is used below, never the rounded child controls.
    if(count>1)while(scale<2**18&&Math.max(segmentDistance(h,a,b),segmentDistance(k,a,b))>tolerance) {
      const mid=(p,q)=>({x:(p.x+q.x)/2,y:(p.y+q.y)/2});
      const u=mid(a,h),v=mid(h,k),w=mid(k,b),f=mid(u,v),g=mid(v,w),m=mid(f,g);
      if(part.start){h=u;k=f;b=m;}else{a=m;h=g;k=w;}
      scale*=2;
    }
    return part.scale=scale;
  }
  // With the shared point at the origin, the convex hull of these rays
  // contains every outgoing secant. A weak supporting line suffices when
  // one open branch, including its far endpoint, is strictly on its side.
  function separatedSigns(a,b) {
    return (a.every(v=>v>=0)&&b.every(v=>v<=0)&&(a[a.length-1]>0||b[b.length-1]<0))||
      (a.every(v=>v<=0)&&b.every(v=>v>=0)&&(a[a.length-1]<0||b[b.length-1]>0));
  }
  function polynomialHullsSeparate(a,b) {
    const origin=a[0],left=a.slice(1),right=b.slice(1);
    for(const axis of ['x','y'])if(separatedSigns(left.map(p=>p[axis]-origin[axis]),right.map(p=>p[axis]-origin[axis])))return true;
    for(const end of [...left,...right]) {
      if(equalCoordinates(origin,end))continue;
      const side=p=>orientationSign(origin,end,p);
      if(separatedSigns(left.map(side),right.map(side)))return true;
    }
    return false;
  }
  function integerSection(part,values) {
    const points=sectionPoints(part);
    const relative=points.slice(1).map((_,i)=>[values[2*i+2]-values[0],values[2*i+3]-values[1]]);
    if(part.occurrence.s.type==='L')return relative;
    // Exact controls on [0,1/k] in outgoing order, all multiplied by k³.
    const k=BigInt(cubicTerminalScale(part)),j=k-1n,[a,b,c]=relative;
    return [a.map(v=>v*k*k),a.map((v,i)=>(2n*j*v+b[i])*k),
      a.map((v,i)=>3n*j*j*v+3n*j*b[i]+c[i])];
  }
  const exactInterval=v=>[v,v];
  const addInterval=(a,b)=>[a[0]+b[0],a[1]+b[1]];
  /** @param {bigint[]} a @param {bigint[]} b */
  const subtractInterval=(a,b)=>[a[0]-b[1],a[1]-b[0]];
  /** @param {bigint[]} a @param {bigint} k */
  const scaleInterval=(a,k)=>k<0n?[a[1]*k,a[0]*k]:[a[0]*k,a[1]*k];
  /** @param {bigint[]} a @param {bigint[]} b */
  function multiplyInterval(a,b) {
    const p=[a[0]*b[0],a[0]*b[1],a[1]*b[0],a[1]*b[1]];
    let lo=p[0],hi=lo;for(const value of p){if(value<lo)lo=value;if(value>hi)hi=value;}
    return [lo,hi];
  }
  /** @param {bigint} n @returns {bigint} */
  function integerSqrt(n) {
    if(n<=1n)return n;
    let upper=1n<<BigInt(Math.ceil(n.toString(2).length/2));
    for(;;){const next=(upper+n/upper)>>1n;if(next>=upper)return upper;upper=next;}
  }
  // A rotated ellipse needs only an enclosure of its quadratic form.
  // Reduce the emitted degree angle before evaluating sin(2θ), cos(2θ).
  // On |x| <= π/2 the omitted Taylor terms are below 3e-17. The absolute
  // sum of terms is < 5; rounding the argument and 11 recurrences costs
  // < 2e-13. Four units at 2^-43 also cover the final conversion.
  /** @param {{angle:number}} s @param {bigint} rx @param {bigint} ry */
  function ellipseMatrix(s,rx,ry) {
    const x=ry*ry,y=rx*rx,deg=s.angle*180/Math.PI;
    if(x===y)return {xx:exactInterval(x),xy:exactInterval(0n),yy:exactInterval(y),scale:1n};
    if(!Number.isFinite(deg)||Math.abs(deg)>720)return null;
    const quadrant=Math.round(deg/90),r=deg-90*quadrant,odd=Math.abs(quadrant)%2;
    if(r===0)return {xx:exactInterval(odd?y:x),xy:exactInterval(0n),yy:exactInterval(odd?x:y),scale:1n};
    if(Math.abs(r)===45) {
      const diagonal=exactInterval(x+y),skew=(odd?-1n:1n)*(r<0?-1n:1n)*(x-y);
      return {xx:diagonal,xy:exactInterval(skew),yy:diagonal,scale:2n};
    }
    const angle=r*Math.PI/90,z=-angle*angle,unit=2**43;
    let st=angle,ct=1,sn=st,cs=ct;
    for(let k=1;k<=11;k++){st*=z/((2*k)*(2*k+1));ct*=z/((2*k-1)*(2*k));sn+=st;cs+=ct;}
    const bound=v=>[BigInt(Math.floor(v*unit))-4n,BigInt(Math.ceil(v*unit))+4n];
    const factor=(odd?-1n:1n)*(x-y),diagonal=scaleInterval(bound(cs),factor);
    const sum=exactInterval((x+y)*BigInt(unit));
    return {xx:addInterval(sum,diagonal),xy:scaleInterval(bound(sn),factor),
      yy:addInterval(sum,scaleInterval(diagonal,-1n)),scale:2n*BigInt(unit)};
  }
  /** @param {any} part @param {bigint[]} v */
  function arcSection(part,v,exactRadical=false) {
    const {s,count}=part.occurrence,[x,y,bx,by,rx,ry]=v,ex=bx-x,ey=by-y;
    if(rx<=0n||ry<=0n||count<2||(!ex&&!ey))return null;
    const matrix=ellipseMatrix(s,rx,ry);if(!matrix)return null;
    const {xx,xy,yy,scale}=matrix,k=rx*ry*scale;
    const hx=addInterval(scaleInterval(xx,ex),scaleInterval(xy,ey));
    const hy=addInterval(scaleInterval(xy,ex),scaleInterval(yy,ey));
    const d=addInterval(scaleInterval(hx,ex),scaleInterval(hy,ey));
    if(d[0]<=0n)return null;
    // SVG endpoint-to-center conversion. After radius correction kappa=0.
    // The conic through 0 and e has quadratic matrix H and linear gradient
    // -H e + sign(large==sweep) rx ry kappa J e, J(x,y)=(-y,x).
    const diameter=4n*rx*rx*ry*ry*scale;let unit=1n<<52n;
    const root=(den,up)=>{
      if(den>=diameter)return 0n;
      const n=(diameter-den)*unit*unit,lo=integerSqrt(n/den);
      return up&&lo*lo*den<n?lo+1n:lo;
    };
    let kappa=[root(d[1],false),root(d[0],true)];
    if(exactRadical&&d[0]===d[1]&&kappa[0]!==kappa[1]) {
      // A rational cotangent can have an odd denominator. On the rare
      // conic-pair fallback retain it exactly by changing the common scale.
      const disc=d[0]*(diameter-d[0]),t=integerSqrt(disc);
      if(t*t===disc){unit=d[0];kappa=exactInterval(t);}
    }
    const sweep=part.start?s.sweep:1-s.sweep,sign=sweep?1n:-1n;
    const centerSide=s.large===sweep,skew=scaleInterval(kappa,(centerSide?1n:-1n)*k);
    const gx=addInterval(scaleInterval(hx,-unit),scaleInterval(skew,-ey));
    const gy=addInterval(scaleInterval(hy,-unit),scaleInterval(skew,ex));
    const tx=scaleInterval(gy,-sign),ty=scaleInterval(gx,sign);
    // In the ellipse's unit-circle coordinates each secant turns from the
    // tangent by half its swept angle. With x=|sweep angle|/2, bound the
    // last secant using cot(x/2)=cot(x)+sqrt(1+cot²(x)). Rounded-down
    // integers enclose the true cotangents even for a near-diameter arc.
    const ux=scaleInterval(addInterval(multiplyInterval(xy,tx),multiplyInterval(yy,ty)),-sign);
    const uy=scaleInterval(addInterval(multiplyInterval(xx,tx),multiplyInterval(xy,ty)),sign);
    const n=BigInt(count);let divisor=1n,cot=s.large?-kappa[1]:kappa[0];
    while(2n*divisor<=n){cot+=integerSqrt(unit*unit+cot*cot);divisor*=2n;}
    // tan is convex on [0,π/2), so tan(x/n) <= divisor/n * tan(x/divisor).
    // If the cotangent enclosure reaches zero, the conjugate radius alone
    // still bounds the turn on an arc leaf (n >= 2).
    const target=cot===0n?[ux,uy]:[addInterval(scaleInterval(tx,n*k*cot),scaleInterval(ux,divisor*unit)),
      addInterval(scaleInterval(ty,n*k*cot),scaleInterval(uy,divisor*unit))];
    return {rays:[[tx,ty],target],xx:scaleInterval(xx,unit),xy:scaleInterval(xy,unit),yy:scaleInterval(yy,unit),gx,gy,centerSide};
  }
  function sectionValues(part) {
    const v=sectionPoints(part).flatMap(p=>[p.x,p.y]),s=part.occurrence.s;
    if(s.type==='A')v.push(s.rx,s.ry);
    return v;
  }
  function sectionRays(part) {
    if(part.rays)return part.rays;
    const values=scaledIntegers(sectionValues(part));
    const rays=part.occurrence.s.type==='A'?arcSection(part,values)?.rays:integerSection(part,values).map(v=>v.map(exactInterval));
    return part.rays=rays||[];
  }
  function rayHullsSeparate(left,right) {
    if(!left.length||!right.length)return false;
    const normals=[[1n,0n],[0n,1n]];
    // A separating support passes through an extreme corner, which can
    // differ from the center of the enclosure for an SVG ellipse tangent.
    for(const [x,y] of [...left,...right]) {
      normals.push([y[0],-x[0]]);
      if(x[0]!==x[1])normals.push([y[0],-x[1]]);
      if(y[0]!==y[1])normals.push([y[1],-x[0]],[y[1],-x[1]]);
    }
    for(const [nx,ny] of normals) {
      const side=([x,y])=>addInterval(scaleInterval(x,nx),scaleInterval(y,ny));
      const a=left.map(side),b=right.map(side);
      if((a.every(v=>v[0]>=0n)&&b.every(v=>v[1]<=0n)&&(a.at(-1)[0]>0n||b.at(-1)[1]<0n))||
         (b.every(v=>v[0]>=0n)&&a.every(v=>v[1]<=0n)&&(b.at(-1)[0]>0n||a.at(-1)[1]<0n)))return true;
    }
    return false;
  }
  // Only ambiguous finite portions reach elimination. Powers are ascending
  // integer coefficients in the original outgoing parameter of the command.
  const scalePolynomial=(p,k)=>p.map(v=>v*k);
  function addPolynomial(a,b,sign=1n) {
    return Array.from({length:Math.max(a.length,b.length)},(_,i)=>(a[i]||0n)+sign*(b[i]||0n));
  }
  function multiplyPolynomial(a,b) {
    const out=Array(a.length+b.length-1).fill(0n);
    for(let i=0;i<a.length;i++)for(let j=0;j<b.length;j++)out[i+j]+=a[i]*b[j];
    return out;
  }
  /** @param {bigint[]} values @returns {bigint[][]} */
  function commandPowers(values) {
    return [0,1].map(i=>{
      const o=values[i],z=values[values.length-2+i]-o;
      if(values.length===4)return [0n,z];
      const h=values[2+i]-o,k=values[4+i]-o;
      return [0n,3n*h,3n*(k-2n*h),z+3n*(h-k)];
    });
  }
  /** @param {bigint[][]} curve @param {bigint[][]} other */
  function curveResultant(curve,other) {
    const [x,y]=curve,[px,py]=other;
    // The symmetric Bézout matrix for x(u)-px(t), y(u)-py(t) has at
    // most three rows. A finite common point makes its determinant zero.
    let degree=x.length-1;while(degree&&!x[degree]&&!y[degree])degree--;
    if(!degree)return [0n];
    const entry=i=>addPolynomial(scalePolynomial(px,y[i]),scalePolynomial(py,x[i]),-1n);
    const det=(i,j)=>x[i]*y[j]-y[i]*x[j];
    const a=entry(1);if(degree===1)return a;
    const b=entry(2),bb=multiplyPolynomial(b,b),d=det(2,1);
    if(degree===2)return addPolynomial(scalePolynomial(a,d),bb,-1n);
    const c=entry(3),e=addPolynomial(c,[d]),f=det(3,1),g=det(3,2);
    // det [[a,b,c],[b,e,f],[c,f,g]]
    const first=multiplyPolynomial(a,addPolynomial(scalePolynomial(e,g),[f*f],-1n));
    const middle=multiplyPolynomial(b,addPolynomial(scalePolynomial(b,g),scalePolynomial(c,f),-1n));
    const last=multiplyPolynomial(c,addPolynomial(scalePolynomial(b,f),multiplyPolynomial(e,c),-1n));
    return addPolynomial(addPolynomial(first,middle,-1n),last);
  }
  /** @param {any} arc @param {bigint[][]} curve */
  function conicExcludes(arc,curve,scale,allowFar) {
    if(!arc)return false;
    const [x,y]=curve,terms=[[multiplyPolynomial(x,x),arc.xx],
      [scalePolynomial(multiplyPolynomial(x,y),2n),arc.xy],[multiplyPolynomial(y,y),arc.yy],[x,arc.gx],[y,arc.gy]];
    // For t>=0 the lower/upper coefficient polynomials bound the true
    // implicit value, including any uncertainty in ellipse rotation/center.
    const lo=[],hi=[];
    for(const [poly,coefficient] of terms)for(let i=0;i<poly.length;i++) {
      const bound=scaleInterval(coefficient,poly[i]);lo[i]=(lo[i]||0n)+bound[0];hi[i]=(hi[i]||0n)+bound[1];
    }
    return (lo.find(v=>v!==0n)>0n&&noInteriorRoot(lo,scale,allowFar))||
      (hi.find(v=>v!==0n)<0n&&noInteriorRoot(hi,scale,allowFar));
  }
  function noInteriorRoot(p,scale,allowFar) {
    if(!p)return false;
    let first=0,last=p.length-1;
    while(first<=last&&!p[first])first++; // Factor just the authorized t=0.
    while(last>=first&&!p[last])last--;
    if(first>last)return false;
    const degree=last-first,k=BigInt(scale),factorial=[1n],weights=[];
    for(let i=1;i<=degree;i++)factorial.push(factorial[i-1]*BigInt(i));
    for(let i=0;i<=degree;i++)weights.push(p[first+i]*k**BigInt(degree-i)*factorial[degree-i]);
    // Bernstein coefficients of the remaining polynomial over [0,1/k],
    // multiplied by k^degree * degree! to keep every operation integral.
    const controls=Array.from({length:degree+1},(_,j)=>{
      let sum=0n,falling=1n;
      for(let i=0;i<=j;i++){sum+=weights[i]*falling;falling*=BigInt(j-i);}
      return sum;
    });
    if(!allowFar&&controls[degree]===0n)return false;
    let budget=96;
    function excludes(values,depth) {
      if(values.every(v=>v>=0n)||values.every(v=>v<=0n))return true;
      if(--budget<=0||depth>=32)return false;
      const left=[],right=[];let row=values;
      while(row.length) {
        const shift=BigInt(row.length-1);left.push(row[0]<<shift);right.unshift(row[row.length-1]<<shift);
        row=row.slice(1).map((v,i)=>v+row[i]);
      }
      return left[degree]!==0n&&excludes(left,depth+1)&&excludes(right,depth+1);
    }
    return excludes(controls,0);
  }
  /** @param {bigint} x @param {bigint} y @param {bigint} r @param {boolean} negative */
  function rationalCircleCenter(x,y,r,negative) {
    // Relative to the shared point, 2C = e ± sqrt(D(4r²-D))/D Je.
    // SVG radius correction puts the center at e/2. Keep the denominator
    // for exact comparisons even when the half-angle cotangent is nondyadic.
    const d=x*x+y*y,slack=4n*r*r-d,disc=slack>0n?d*slack:0n;
    const root=integerSqrt(disc);
    if(root*root!==disc)return null;
    const skew=negative?-root:root;
    return {x:d*x-skew*y,y:d*y+skew*x,d};
  }
  function scaledArcSupports(a,b,va,vb,swap=false) {
    const r=va[4],s=vb[swap?5:4];
    if(a.centerSide!==b.centerSide||va[5]*s!==vb[swap?4:5]*r)return false;
    const ax=(va[2]-va[0])*s,ay=(va[3]-va[1])*s,bx=(vb[2]-vb[0])*r,by=(vb[3]-vb[1])*r;
    // In common axes a signed scaling about the shared boundary point
    // maps one complete ellipse to the other, including radius correction.
    // Negative scale gives external tangency; +1 would give coincidence.
    return (ax===-bx&&ay===-by)||(r!==s&&ax===bx&&ay===by);
  }
  /** @param {any} a @param {any} b @param {bigint[]} va @param {bigint[]} vb */
  function tangentCircles(a,b,va,vb) {
    if(!a||!b||va[4]!==va[5]||vb[4]!==vb[5])return false;
    if(scaledArcSupports(a,b,va,vb))return true;
    const r=va[4],s=vb[4],ax=va[2]-va[0],ay=va[3]-va[1],bx=vb[2]-vb[0],by=vb[3]-vb[1];
    // Otherwise tangent centers must be rational. The identity 2C·e=|e|² fixes their
    // ratio if one center is rational. For two uncorrected circles that
    // ratio is ±s/r; nonparallel chords then fix both center coordinates.
    const u=rationalCircleCenter(ax,ay,r,a.centerSide),v=rationalCircleCenter(bx,by,s,b.centerSide);
    return !!u&&!!v&&u.x*v.y===u.y*v.x&&(u.x*v.d!==v.x*u.d||u.y*v.d!==v.y*u.d);
  }
  function isolatedEllipseSupports(a,b,va,vb,sa,sb) {
    if(!a||!b)return false;
    if(va[4]===va[5]&&vb[4]===vb[5])return tangentCircles(a,b,va,vb);
    // Compare the actual emitted degree values. Subtract in common integer
    // units so a near-quarter-turn never rounds into an exact axis swap.
    const left=sa.angle*180/Math.PI,right=sb.angle*180/Math.PI;
    if(left===right) {
      if(scaledArcSupports(a,b,va,vb))return true;
    } else {
      const [x,y,quarter]=scaledIntegers([left,right,90]),turn=x-y;
      if(turn%quarter===0n&&scaledArcSupports(a,b,va,vb,(turn/quarter)%2n!==0n))return true;
    }
    const nonzero=v=>v[0]>0n||v[1]<0n;
    const parallel=(ax,ay,bx,by)=>{
      const d=subtractInterval(multiplyInterval(ax,by),multiplyInterval(ay,bx));
      return d[0]===0n&&d[1]===0n;
    };
    if(!parallel(a.gx,a.gy,b.gx,b.gy))return false;
    const k=nonzero(a.gx)?'gx':'gy';if(!nonzero(a[k]))return false;
    // F(p) = pᵀHp + g·p. Exact gradient proportionality cancels both
    // linear terms in g1[k] F2 - g2[k] F1, leaving a quadratic form Q.
    const difference=key=>subtractInterval(multiplyInterval(a[k],b[key]),multiplyInterval(b[k],a[key]));
    const xx=difference('xx'),xy=difference('xy'),yy=difference('yy');
    const det=subtractInterval(multiplyInterval(xx,yy),multiplyInterval(xy,xy));
    if(det[0]>0n)return true; // A definite Q vanishes only at the origin.
    if(det[0]!==0n||det[1]!==0n)return false;
    // A nonzero rank-one Q forces every common point onto its kernel. If
    // that line is the common tangent, pᵀHp is strictly positive elsewhere.
    if(nonzero(xx))return parallel(xx,xy,a.gx,a.gy);
    return nonzero(yy)&&parallel(xy,yy,a.gx,a.gy);
  }
  function chordSide(part,points) {
    const {s}=part.occurrence;
    if(s.type==='L')return 0;
    if(s.type==='A')return (part.start?s.sweep:1-s.sweep)?-1:1;
    const a=orientationSign(points[0],points[3],points[1]),b=orientationSign(points[0],points[3],points[2]);
    return a*b<0?null:a||b;
  }
  function endpointContactIsolated(a,b,allowFar) {
    const sa=a.occurrence.s,sb=b.occurrence.s,pa=sectionPoints(a),pb=sectionPoints(b);
    if(!equalCoordinates(pa[0],pb[0]))return false;
    if(sa.type==='L'&&sb.type==='L')return true; // The finite chord test is exact.
    if(equalCoordinates(pa.at(-1),pb.at(-1))&&(allowFar||a.occurrence.count>1||b.occurrence.count>1)) {
      // The open sweep of a nondegenerate ellipse is strictly to one side
      // of its full chord, including complementary arcs of a closed ring.
      const left=chordSide(a,pa),right=chordSide(b,pb);
      if(left!==null&&right!==null&&left!==right&&left*right<=0)return true;
    }
    const aArc=sa.type==='A',bArc=sb.type==='A';
    if(!aArc&&!bArc&&polynomialHullsSeparate(pa,pb))return true;
    if(rayHullsSeparate(sectionRays(a),sectionRays(b)))return true;
    const av=sectionValues(a),bv=sectionValues(b),integers=scaledIntegers(av.concat(bv));
    const va=integers.slice(0,av.length),vb=integers.slice(av.length);
    const ka=sa.type==='C'?cubicTerminalScale(a):1,kb=sb.type==='C'?cubicTerminalScale(b):1;
    const ellipsePair=aArc&&bArc&&(sa.rx!==sa.ry||sb.rx!==sb.ry);
    const ca=aArc?arcSection(a,va,ellipsePair):null,cb=bArc?arcSection(b,vb,ellipsePair):null;
    if(aArc&&bArc)return isolatedEllipseSupports(ca,cb,va,vb,sa,sb);
    if(aArc)return conicExcludes(ca,commandPowers(vb),kb,allowFar);
    if(bArc)return conicExcludes(cb,commandPowers(va),ka,allowFar);
    const x=commandPowers(va),y=commandPowers(vb);
    // Either parameter can exclude the support root. This also handles a
    // line whose infinite extension, beyond the finite edge, hits the curve.
    return noInteriorRoot(curveResultant(x,y),kb,allowFar)||noInteriorRoot(curveResultant(y,x),ka,allowFar);
  }
  function intersectionPair(c,i,isCurved,other,j,otherCurved,incidences) {
    // Keep the full graph's ordering and its metric near-contact tie breaks.
    if(c.id<other.id)return intersectionPair(other,j,otherCurved,c,i,isCurved,0);
    const p=c.flat,q=other.flat,a=p[i-1],b=p[i],ta=q[j-1],tb=q[j];
    let cg,og;
    if(c===other&&(incidences&4)&&!equalCoordinates(b,ta))incidences&=~4;
    if(c.id!==other.id&&(c.a===other.a||c.a===other.b||c.b===other.a||c.b===other.b)) {
      cg=intersectionGeometry(c);og=intersectionGeometry(other);
      if(i===cg.first&&j===og.first&&c.a===other.a&&equalCoordinates(a,ta))incidences|=1;
      if(i===cg.first&&j===og.last&&c.a===other.b&&equalCoordinates(a,tb))incidences|=2;
      if(i===cg.last&&j===og.first&&c.b===other.a&&equalCoordinates(b,ta))incidences|=4;
      if(i===cg.last&&j===og.last&&c.b===other.b&&equalCoordinates(b,tb))incidences|=8;
    }
    const bothEnds=incidences===6||incidences===9;
    if(segmentConflict(a,b,ta,tb,!!incidences)&&!(bothEnds&&(isCurved||otherCurved)))return 1;
    if(incidences&&(isCurved||otherCurved)) {
      cg??=intersectionGeometry(c);og??=c===other?cg:intersectionGeometry(other);
      for(let bit=0;bit<4;bit++)if(incidences&(1<<bit)) {
        const left=(bit<2?cg.starts:cg.ends).get(i),right=(bit%2?og.ends:og.starts).get(j);
        if(!left&&!right&&c===other)continue; // Intra-command subdivision join.
        if(left&&right&&c===other&&left.occurrence===right.occurrence)continue;
        if(!left||!right||!endpointContactIsolated(left,right,bothEnds))return 2;
        if(bothEnds&&left.occurrence.s.type==='L'&&right.occurrence.s.type==='L')return 1;
      }
    } else if(!incidences&&(isCurved||otherCurved)&&Math.min(segmentDistance(a,ta,tb),segmentDistance(b,ta,tb),segmentDistance(ta,a,b),segmentDistance(tb,a,b))<
      (isCurved?c.flatTolerance:0)+(otherCurved?other.flatTolerance:0)+.0001)return 2;
    return 0;
  }
  function visitChordRows(a,b,margin,visit) {
    // Enlarge each row in y before clipping, then enlarge its x interval.
    // This retains every possible contact while avoiding a diagonal's full box.
    const cell=12;
    const xmin=Math.floor((Math.min(a.x,b.x)-margin)/cell),xmax=Math.floor((Math.max(a.x,b.x)+margin)/cell);
    const ymin=Math.floor((Math.min(a.y,b.y)-margin)/cell),ymax=Math.floor((Math.max(a.y,b.y)+margin)/cell);
    if(xmax-xmin<=1||ymax-ymin<=1) {
      for(let y=ymin;y<=ymax;y++)visit(y,xmin,xmax);
      return;
    }
    const dx=b.x-a.x,dy=b.y-a.y;
    for(let y=ymin;y<=ymax;y++) {
      const t0=clamp((y*cell-margin-a.y)/dy,0,1),t1=clamp(((y+1)*cell+margin-a.y)/dy,0,1);
      const x0=a.x+t0*dx,x1=a.x+t1*dx;
      const first=Math.max(xmin,Math.floor((Math.min(x0,x1)-margin-1e-8)/cell));
      const last=Math.min(xmax,Math.floor((Math.max(x0,x1)+margin+1e-8)/cell));
      visit(y,first,last);
    }
  }
  function createIntersectionIndex(initialCapacity=0) {
    // Versioned records let accepted chains change without rebuilding the
    // unchanged graph. Stale records are ignored and compacted when they
    // outnumber active records; this affects storage, never validation gates.
    let hash=new Map(),chains=[],curved=[],versions=[],counts=[],capacity=Math.max(8,initialCapacity),used=0,active=0,stamp=0;
    let chainIds=new Uint32Array(capacity),pointIndices=new Uint32Array(capacity),generations=new Uint32Array(capacity),seen=new Uint32Array(capacity);
    let minXs=new Float64Array(capacity),minYs=new Float64Array(capacity),maxXs=new Float64Array(capacity),maxYs=new Float64Array(capacity);
    const grow=()=>{
      capacity*=2;
      const copy=(old,Type)=>{const next=new Type(capacity);next.set(old);return next;};
      chainIds=copy(chainIds,Uint32Array);pointIndices=copy(pointIndices,Uint32Array);generations=copy(generations,Uint32Array);seen=copy(seen,Uint32Array);
      minXs=copy(minXs,Float64Array);minYs=copy(minYs,Float64Array);maxXs=copy(maxXs,Float64Array);maxYs=copy(maxYs,Float64Array);
    };
    function addChord(c,i) {
      const a=c.flat[i-1],b=c.flat[i];if(equalCoordinates(a,b))return;
      if(used===capacity)grow();
      const id=used++,minX=Math.min(a.x,b.x),maxX=Math.max(a.x,b.x),minY=Math.min(a.y,b.y),maxY=Math.max(a.y,b.y);
      chainIds[id]=c.id;pointIndices[id]=i;generations[id]=versions[c.id]||0;
      minXs[id]=minX;maxXs[id]=maxX;minYs[id]=minY;maxYs[id]=maxY;
      counts[c.id]++;active++;
      visitChordRows(a,b,.026,(y,first,last)=>{for(let x=first;x<=last;x++) {
        const key=x+','+y;let bin=hash.get(key);if(!bin){bin=[];hash.set(key,bin);}bin.push(id);
      }});
    }
    function beginChain(c) {
      chains[c.id]=c;curved[c.id]=c.segments.some(s=>s.type!=='L');counts[c.id]=0;
      if(versions[c.id]===undefined)versions[c.id]=0;
    }
    function addChain(c) {beginChain(c);for(let i=1;i<c.flat.length;i++)addChord(c,i);}
    function query(c,i,isCurved,excluded,visit) {
      const a=c.flat[i-1],b=c.flat[i],minX=Math.min(a.x,b.x),maxX=Math.max(a.x,b.x),minY=Math.min(a.y,b.y),maxY=Math.max(a.y,b.y);
      if(++stamp===4294967296){seen.fill(0);stamp=1;}
      visitChordRows(a,b,.026,(y,first,last)=>{for(let x=first;x<=last;x++) {
        const bin=hash.get(x+','+y);if(!bin)continue;
        for(const record of bin)if(seen[record]!==stamp) {
          seen[record]=stamp;
          const id=chainIds[record];if(generations[record]!==versions[id]||excluded?.has(id))continue;
          const other=chains[id],otherCurved=curved[id],margin=(isCurved?c.flatTolerance:0)+(otherCurved?other.flatTolerance:0)+.0001;
          if(maxX+margin<minXs[record]||maxXs[record]+margin<minX||maxY+margin<minYs[record]||maxYs[record]+margin<minY)continue;
          visit(other,pointIndices[record],otherCurved);
        }
      }});
    }
    function replace(c) {
      active-=counts[c.id]||0;
      versions[c.id]=(versions[c.id]||0)+1;
      addChain(c);
    }
    function compact() {
      if(used-active<=active)return;
      const retained=chains.filter(Boolean);
      hash=new Map();chains=[];curved=[];versions=[];counts=[];used=0;active=0;stamp=0;seen.fill(0);
      for(const c of retained)addChain(c);
    }
    return {beginChain,addChord,addChain,query,replace,compact,count:id=>counts[id]||0,get checkedSegments(){return active;}};
  }
  function checkIntersectionChains(g,chains,index,excluded=null) {
    const bad=new Set(),uncertain=new Set();
    const capacity=chains.reduce((n,c)=>n+Math.max(0,c.flat.length-1),0),local=createIntersectionIndex(capacity);
    const outside=p=>p.x< -1e-7||p.y< -1e-7||p.x>g.w+1e-7||p.y>g.h+1e-7;
    for(const c of chains) {
      const p=c.flat,isCurved=c.segments.some(s=>s.type!=='L');local.beginChain(c);
      // The local index contains earlier nonzero chords of this chain.
      // Repeated vertices do not interrupt adjacency, including at the seam.
      if(isCurved&&intersectionGeometry(c).unsafe.size){bad.add(c.id);uncertain.add(c.id);}
      let first=0,previous=0,last=p.length-1;
      if(c.closed)while(last>0&&equalCoordinates(p[last-1],p[last]))last--;
      for(let i=1;i<p.length;i++) {
        const a=p[i-1],b=p[i];if(equalCoordinates(a,b))continue;
        if(outside(a)||outside(b))bad.add(c.id);
        const visit=(other,j,otherCurved)=>{
          const incidences=other.id===c.id?((j===previous?2:0)|(c.closed&&i===last&&j===first?4:0)):0;
          const conflict=intersectionPair(c,i,isCurved,other,j,otherCurved,incidences);
          if(conflict){bad.add(c.id);bad.add(other.id);if(conflict===2){uncertain.add(c.id);uncertain.add(other.id);}}
        };
        if(index)index.query(c,i,isCurved,excluded,visit);
        local.query(c,i,isCurved,null,visit);local.addChord(c,i);
        if(!first)first=i;
        previous=i;
      }
    }
    return {bad,uncertain,checkedSegments:local.checkedSegments};
  }
  function validateIntersections(g) {
    return checkIntersectionChains(g,g.chains,null);
  }
  function createIntersectionValidator(g) {
    // Unchanged pairs already passed the accepted graph's validation. Recheck
    // every pair touching a replacement, including replacement-to-replacement
    // pairs, with exactly the same predicates and spatial margins.
    const capacity=g.chains.reduce((n,c)=>n+Math.max(0,c.flat.length-1),0),index=createIntersectionIndex(capacity);
    for(const c of g.chains)index.addChain(c);
    return {
      validate(replacements) {
        const chains=[...replacements.values()].sort((a,b)=>a.id-b.id),excluded=new Set(replacements.keys());
        const result=checkIntersectionChains(g,chains,index,excluded);
        result.checkedSegments+=index.checkedSegments-chains.reduce((n,c)=>n+index.count(c.id),0);
        return result;
      },
      commit(replacements) {for(const c of replacements.values())index.replace(c);index.compact();},
    };
  }
  function validate(g,faces,exact=false,allowRefinement=true,context=null) {
    // Let each intersection pass release its spatial index before refinement
    // or ownership checks allocate their own working data.
    let {bad,uncertain,checkedSegments}=context?.intersections||validateIntersections(g);
    const mark=(a,b)=>{bad.add(a);if(b!==undefined)bad.add(b);};
    // Resolve chord uncertainty locally before changing otherwise valid curves.
    // Any ambiguity remaining after this one refinement still requires repair.
    if(allowRefinement) {
      let refined=false;
      for(const id of uncertain) {
        const c=g.chains[id];
        if(c.flatTolerance<=.001||!c.segments.some(s=>s.type!=='L'))continue;
        c.flatTolerance=.001;
        c.flat=flatten(c.segments,c.flatTolerance);
        refined=true;
      }
      if(refined)({bad,uncertain,checkedSegments}=validateIntersections(g));
    }
    let ownershipPaths;
    if(!context?.ownership||allowRefinement) {
      const index=ownershipIndex(faces);
      ownershipPaths=g.chains.map(c=>{
        const path=index.geometry(c);if(path.uncertainAt)mark(c.id);return path;
      });
    }
    // Preserve the cyclic order of incident boundaries at every junction.
    const incident=new Map();
    for(const c of g.chains)if(!c.freeLoop)for(const [n,atStart] of [[c.a,true],[c.b,false]]){
      const p=atStart?c.flat:c.flat.slice().reverse(),q=p.find(v=>dist2(v,p[0])>1e-8);if(!q){mark(c.id);continue;}
      if(!incident.has(n.id))incident.set(n.id,[]);
      const raw=atStart?c.raw:c.raw.slice().reverse();incident.get(n.id).push({id:c.id,token:c.id*2+(atStart?0:1),original:Math.atan2(raw[1].y-raw[0].y,raw[1].x-raw[0].x),angle:Math.atan2(q.y-p[0].y,q.x-p[0].x)});
    }
    for(const entries of incident.values())if(entries.length>=3){
      const a=entries.slice().sort((u,v)=>u.original-v.original).map(e=>e.token),b=entries.slice().sort((u,v)=>u.angle-v.angle).map(e=>e.token),off=b.indexOf(a[0]);
      if(a.some((id,i)=>id!==b[(off+i)%b.length]))entries.forEach(e=>mark(e.id));
    }
    if(context?.ownership&&!allowRefinement) {
      for(const id of context.ownership.bad)bad.add(id);
      return {ok:bad.size===0,bad,checkedSegments};
    }
    const models=faces.map(f=>{
      const rings=g.loops[f.id].map(r=>ringPoints(r,ownershipPaths,'flat'));
      let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
      const bounds=rings.map(ring=>{
        const box={minX:Infinity,minY:Infinity,maxX:-Infinity,maxY:-Infinity};
        for(const p of ring){box.minX=Math.min(box.minX,p.x);box.maxX=Math.max(box.maxX,p.x);box.minY=Math.min(box.minY,p.y);box.maxY=Math.max(box.maxY,p.y);}
        minX=Math.min(minX,box.minX);maxX=Math.max(maxX,box.maxX);minY=Math.min(minY,box.minY);maxY=Math.max(maxY,box.maxY);
        return box;
      });
      const signed=rings.reduce((s,p)=>s+area(p),0);if(signed<=1e-8)g.loops[f.id].flat().forEach(h=>mark(h>>1));
      return {rings,bounds,minX,minY,maxX,maxY};
    });
    // Index individual rings, including background holes. Scanning every face
    // or every hole for every witness makes separated marks quadratic even
    // when their bounds immediately reject almost all containment tests.
    // Each ring is stored once; broad outer rings do not fill a spatial grid.
    const entries=[];
    for(let face=0;face<models.length;face++)for(let ring=0;ring<models[face].rings.length;ring++)entries.push({face,ring,...models[face].bounds[ring]});
    function indexRings(items) {
      if(!items.length)return null;
      let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
      for(const item of items){minX=Math.min(minX,item.minX);minY=Math.min(minY,item.minY);maxX=Math.max(maxX,item.maxX);maxY=Math.max(maxY,item.maxY);}
      if(items.length<=8)return {minX,minY,maxX,maxY,items};
      const axis=maxX-minX>=maxY-minY?'X':'Y';
      items.sort((a,b)=>(a['min'+axis]+a['max'+axis])-(b['min'+axis]+b['max'+axis]));
      const middle=Math.floor(items.length/2);
      return {minX,minY,maxX,maxY,left:indexRings(items.slice(0,middle)),right:indexRings(items.slice(middle))};
    }
    const ringIndex=indexRings(entries);
    function collectOwners(node,p,owners) {
      if(!node||p.x<node.minX||p.x>node.maxX||p.y<node.minY||p.y>node.maxY)return;
      if(node.items) {
        for(const item of node.items)if(p.x>=item.minX&&p.x<=item.maxX&&p.y>=item.minY&&p.y<=item.maxY&&inside(p,models[item.face].rings[item.ring])) {
          if(owners.has(item.face))owners.delete(item.face);else owners.add(item.face);
        }
      } else {collectOwners(node.left,p,owners);collectOwners(node.right,p,owners);}
    }
    // Detect vanished features and changed nesting, which intersections alone miss.
    // All faces, including transparent / removed background faces, participate.
    // The index rejects only impossible ring bounds; even-odd parity is unchanged.
    for(const f of faces)for(const p of [f.witness,...(f.probes||[])]){
      const ownerSet=new Set();collectOwners(ringIndex,p,ownerSet);
      const owners=[...ownerSet].sort((a,b)=>a-b);
      if(owners.length!==1||owners[0]!==f.id) {
        // A face can have many unrelated hole boundaries. Blaming all of a
        // background face's loops makes one vanished speck degrade the whole
        // drawing. Blame only loops whose containment changed at this witness.
        if(!g.rawRings)g.rawRings=g.loops.map(rs=>rs.map(r=>ringPoints(r,g.chains)));
        let found=false;
        for(const id of new Set([f.id,...owners]))for(let j=0;j<g.loops[id].length;j++) {
          if(inside(p,models[id].rings[j])!==inside(p,g.rawRings[id][j])){
            // A loop may itself contain long, perfectly good chains. Attribute
            // this displacement to the swept band of each individual interface:
            // raster chain -> fitted endpoint -> reversed fit -> raster start.
            // Connectors cancel in pairs around the face, so an odd containment
            // change must be explained by at least one of these bands. This
            // avoids blaming an entire body outline for a tiny adjacent sliver.
            let localized=false;
            for(const he of g.loops[id][j]) {
              const c=g.chains[he>>1];
              if(insideSwept(p,c.raw,ownershipPaths[c.id].flat)){mark(c.id);localized=true;}
            }
            if(!localized)g.loops[id][j].forEach(h=>mark(h>>1));
            found=true;
          }
        }
        if(!found)g.loops[f.id].flat().forEach(h=>mark(h>>1));
      }
    }
    return {ok:bad.size===0,bad,checkedSegments};
  }
  function segmentString(s) {
    if(s.type==='L')return `L${xy(s.b)}`;
    if(s.type==='C')return `C${xy(s.c1)} ${xy(s.c2)} ${xy(s.b)}`;
    return `A${fmt(s.rx)} ${fmt(s.ry)} ${fmt(s.angle*180/Math.PI)} ${s.large} ${s.sweep} ${xy(s.b)}`;
  }
  function faceSegments(ring,chains) {const out=[];for(const he of ring){const ss=chains[he>>1].segments;if(he&1){for(let i=ss.length-1;i>=0;i--)out.push(reverse(ss[i]));}else{for(const s of ss)out.push(s);}}return out;}
  function pathString(segments) {return segments.length?`M${xy(segments[0].a)}${segments.map(segmentString).join('')}Z`:'';}
  function polygonVertices(segments) {
    if(!segments.length||segments.some(s=>s.type!=='L'))return null;
    const pts=segments.map(s=>s.a),n=pts.length;
    if(n<=3)return pts;
    const previous=new Int32Array(n),next=new Int32Array(n),pending=new Uint8Array(n),heap=[];
    for(let i=0;i<n;i++){previous[i]=(i+n-1)%n;next[i]=(i+1)%n;}
    const removable=i=>segmentDistance(pts[i],pts[previous[i]],pts[next[i]])<1e-9;
    const enqueue=i=>{
      if(pending[i]||!removable(i))return;
      pending[i]=1;let at=heap.length;heap.push(i);
      while(at){const parent=(at-1)>>1;if(heap[parent]<=i)break;heap[at]=heap[parent];at=parent;}
      heap[at]=i;
    };
    for(let i=0;i<n;i++)enqueue(i);
    let count=n;
    // Removing a point changes only its two neighbors. Original index order
    // preserves the first-removable choice, including the cyclic seam, without
    // rescanning every unaffected vertex or shifting the remaining array.
    while(heap.length&&count>3) {
      const i=heap[0],last=heap.pop();
      if(heap.length) {
        let at=0;
        while(at*2+1<heap.length) {
          let child=at*2+1;if(child+1<heap.length&&heap[child+1]<heap[child])child++;
          if(heap[child]>=last)break;heap[at]=heap[child];at=child;
        }
        heap[at]=last;
      }
      pending[i]=0;
      // A queued neighbor can stop being collinear before its turn arrives.
      if(!removable(i))continue;
      const a=previous[i],b=next[i];next[a]=b;previous[b]=a;next[i]=-1;count--;
      enqueue(a);enqueue(b);
    }
    if(count>128)return null;
    return pts.filter((_,i)=>next[i]>=0);
  }
  function exportSVG(g,faces,palette,options) {
    const visible=f=>f.color>=0&&!f.omit,parts=[],counts={circle:0,ellipse:0,rect:0,polygon:0,path:0,lines:0,arcs:0,cubics:0};
    for(const f of faces)if(visible(f)){
      const rings=g.loops[f.id],fill=palette[f.color].hex;
      if(!rings.length)continue;
      const all=rings.map(r=>faceSegments(r,g.chains));
      for(const s of all.flat())counts[s.type==='L'?'lines':s.type==='A'?'arcs':'cubics']++;
      if(rings.length===1){
        const ring=rings[0],c=ring.length===1?g.chains[ring[0]>>1]:null;
        const neighbor=c?(c.right===f.id?c.left:c.right):-1;
        // Basic ellipses and path arcs are rasterized differently by some engines.
        // Use the exact same arc commands on BOTH painted sides of a shared border.
        // A native circle/ellipse element is safe when the other face is not painted.
        if(c&&c.primitive&&(c.primitive.model.angle===0||c.primitive.type==='roundedRect')&&(neighbor<0||!visible(faces[neighbor]))){
          const {type,model:m}=c.primitive;counts[type==='roundedRect'?'rect':type]++;
          if(type==='roundedRect')parts.push(`<rect fill="${fill}" x="${fmt(m.x)}" y="${fmt(m.y)}" width="${fmt(m.width)}" height="${fmt(m.height)}" rx="${fmt(m.r)}"/>`);
          else if(type==='circle')parts.push(`<circle fill="${fill}" cx="${fmt(m.cx)}" cy="${fmt(m.cy)}" r="${fmt(m.rx)}"/>`);
          else parts.push(`<ellipse fill="${fill}" cx="${fmt(m.cx)}" cy="${fmt(m.cy)}" rx="${fmt(m.rx)}" ry="${fmt(m.ry)}"/>`);
          continue;
        }
        const poly=polygonVertices(all[0]);
        if(poly){
          const xs=poly.map(p=>p.x),ys=poly.map(p=>p.y),minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys);
          if(poly.length===4&&poly.every(p=>(p.x===minX||p.x===maxX)&&(p.y===minY||p.y===maxY))){counts.rect++;parts.push(`<rect fill="${fill}" x="${fmt(minX)}" y="${fmt(minY)}" width="${fmt(maxX-minX)}" height="${fmt(maxY-minY)}"/>`);}
          else {counts.polygon++;parts.push(`<polygon fill="${fill}" points="${poly.map(p=>`${fmt(p.x)},${fmt(p.y)}`).join(' ')}"/>`);}
          continue;
        }
      }
      counts.path++;parts.push(`<path fill="${fill}" fill-rule="evenodd" d="${all.map(pathString).join('')}"/>`);
    }
    const ow=options.outputWidth,oh=options.outputHeight;
    // Resizing can round the working dimensions to a different aspect ratio.
    // Restore the requested viewport in that case, while ordinary exports keep
    // SVG's aspect-preserving behavior when embedded in a differently sized box.
    const ratio=g.w/g.h;
    const aspect=Math.abs(ow/oh-ratio)<=2*Number.EPSILON*ratio?'':' preserveAspectRatio="none"';
    const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${ow}" height="${oh}" viewBox="0 0 ${g.w} ${g.h}"${aspect}>\n${parts.join('\n')}\n</svg>`;
    return {svg,counts};
  }
  function smoothnessReport(chains) {
    let smoothJoins=0,maxSmoothJoinAngle=0;
    for(const c of chains)for(let i=0;i<c.segments.length;i++) {
      const b=c.segments[i],a=c.segments[(i+c.segments.length-1)%c.segments.length];
      if(!b.smoothStart||a.type!=='C'||b.type!=='C')continue;
      const u=unit(a.b.x-a.c2.x,a.b.y-a.c2.y),v=unit(b.c1.x-b.a.x,b.c1.y-b.a.y);
      smoothJoins++;maxSmoothJoinAngle=Math.max(maxSmoothJoinAngle,Math.acos(clamp(u.x*v.x+u.y*v.y,-1,1))*180/Math.PI);
    }
    return {smoothJoins,maxSmoothJoinAngleDegrees:maxSmoothJoinAngle};
  }
  function trace(image,options={},progress=()=>{}) {
    if(!image||typeof image!=='object')throw Error('Expected RGBA data with valid width and height.');
    const {width:w,height:h}=image;
    if(!Number.isInteger(w)||!Number.isInteger(h)||w<1||h<1)throw Error('Expected RGBA data with valid width and height.');
    if(w*h>4_000_000)throw Error('The working raster is limited to 4 million pixels.');
    let data=image.data;
    const kind=ArrayBuffer.isView(data)?typedArrayKind.call(data):null,array=Array.isArray(data);
    const length=kind?typedArrayLength.call(data):array?data.length:undefined;
    if(length!==w*h*4)throw Error('Expected RGBA data with valid width and height.');
    // Native unsigned byte views (including Buffer and other realms) already
    // enforce this range. Intrinsic getters use the real view kind and length,
    // ignoring shadowed public metadata. Snapshot other numeric containers as
    // they are validated, so accessors cannot change a channel after its check.
    if(kind!=='Uint8Array'&&kind!=='Uint8ClampedArray') {
      const bytes=new Uint8Array(length);
      for(let i=0;i<length;i++) {
        if(array&&!Object.prototype.hasOwnProperty.call(data,i))throw Error('Expected RGBA data as an array of integer bytes.');
        const value=data[i];
        if(!Number.isInteger(value)||value<0||value>255)throw Error('Expected RGBA data as an array of integer bytes.');
        bytes[i]=value;
      }
      data=bytes;
    }
    const opts={colors:0,tolerance:1.25,noise:10,minArea:6,removeBackground:false,preserveDetails:true,smoothJunctions:true,...options};
    if(opts.preserveDetails===undefined)opts.preserveDetails=true;
    for(const key of ['colors','tolerance','noise','minArea']) {
      const value=+opts[key];
      if(!Number.isFinite(value))throw Error(`Invalid ${key}.`);
      opts[key]=value;
    }
    opts.colors=clamp(Math.round(opts.colors),0,64);opts.tolerance=clamp(opts.tolerance,.15,6);opts.noise=clamp(opts.noise,0,40);opts.minArea=clamp(Math.round(opts.minArea),0,10000);
    opts.outputWidth=Number(opts.outputWidth??w);opts.outputHeight=Number(opts.outputHeight??h);
    if(!Number.isFinite(opts.outputWidth)||!Number.isFinite(opts.outputHeight)||opts.outputWidth<=0||opts.outputHeight<=0)throw Error('Invalid SVG output dimensions.');
    // Keep ambiguous-fragment recovery at its established trigger while allowing
    // denser source-supported artwork through the independent capacity guard.
    const autoRecoveryRegions=5000,maxRegions=20000;
    const regionLimitError=count=>Error(`More than 20,000 regions (${count.toLocaleString('en-US')} detected). Reduce the working size or clean up unwanted speckles.`);
    const started=Date.now();progress('Denoising and finding flat colors');
    const {rgb,opaque,alpha}=prepare(data,w,h,opts.noise),{palette,labels,relabeledPixels:decodedRelabeledPixels=0,uncertainPixels=0,recoveredPaints=0,weakPaintPixels=0,mixtures=new Map(),sourceCoverageVerified=false}=quantize(rgb,opaque,w,h,opts.colors,opts.noise,opts.preserveDetails,alpha,opts.noise>0?data:null);
    progress('Separating regions and removing small speckles');
    let autoRecovery={pixels:0,fragments:0},partition=null;
    if(!opts.colors&&opts.noise>0&&opts.minArea>1) {
      partition=components(labels,w,h);
      const {ids,list:faces}=partition;
      if(faces.length>autoRecoveryRegions) {
        // Reconcile mixture shades before area cleanup can erase fragments
        // of one continuous source contour or open its enclosed holes.
        progress('Resolving mixture-color fragments in Auto');
        autoRecovery=recoverAutoFragments(data,labels,ids,faces,palette,w,h,opts.noise,mixtures);
        if(autoRecovery.pixels)partition=null;
      }
    }
    const cleanup=removeSpeckles(labels,w,h,opts.minArea,palette,opts.preserveDetails,mixtures,partition);
    const removedPixels=cleanup.removed;
    partition=cleanup.partition||components(labels,w,h,maxRegions);
    let {ids,list:faces}=partition;
    if(partition.count>maxRegions)throw regionLimitError(partition.count);
    const sourceRelabeledPixels=refineSourceOwnership(data,labels,ids,faces,palette,w,h,opts.noise,mixtures);
    if(sourceRelabeledPixels) {
      partition=components(labels,w,h,maxRegions);
      ({ids,list:faces}=partition);
      if(partition.count>maxRegions)throw regionLimitError(partition.count);
    }
    const relabeledPixels=decodedRelabeledPixels+sourceRelabeledPixels+autoRecovery.pixels;
    let retainedThreePaintPixels=0;
    for(const mixture of mixtures.values())if(mixture.paints.length===3)retainedThreePaintPixels++;
    let background=-1;
    if(opts.removeBackground){const border=new Map();const add=p=>{border.set(labels[p],(border.get(labels[p])||0)+1);};
      for(let x=0;x<w;x++){add(x);if(h>1)add((h-1)*w+x);}for(let y=1;y<h-1;y++){add(y*w);if(w>1)add(y*w+w-1);}
      if(border.size)background=[...border.entries()].sort((a,b)=>b[1]-a[1])[0][0];
      for(const f of faces)f.omit=f.touch&&f.color===background;
    }
    progress('Building one shared boundary network');
    const g=graphOf(ids,w,h,faces);g.noise=opts.noise;g.preserveDetails=!!opts.preserveDetails;g.smoothJunctions=!!opts.smoothJunctions;
    sampleBoundaries(g,sourceCoverageVerified?data:rgb,faces,palette,alpha,mixtures,data,ids,sourceCoverageVerified?4:3);witnesses(ids,w,h,faces,opts.preserveDetails,rgb,palette,opts.noise,g);
    const warnings=[],tolerance=opts.tolerance;
    progress('Fitting primitives and tangent-continuous curves');
    const guideCount=fitGraph(g,faces,tolerance);
    progress('Checking crossings, junctions, holes, and region ownership');
    const repair=repairGraph(g,faces,tolerance,progress);
    const {repairPasses,repairedChains,globalExactFallback}=repair;
    let validation=repair.validation;
    if(!validation.ok)throw Error('Internal topology validation failed; no potentially overlapping SVG was exported.');
    let sharedStraightFits=0,sharedSmoothFits=0;
    if(g.preserveDetails&&g.smoothJunctions) {
      progress('Refining shared junctions against original source samples');
      sharedStraightFits=fitSharedStraightJunctions(g,faces,tolerance);
      sharedSmoothFits=fitSharedSmoothJunctions(g,faces,tolerance);
      if(sharedStraightFits||sharedSmoothFits)validation=validate(g,faces,false,false);
      if(!validation.ok)throw Error('Internal topology validation failed; no potentially overlapping SVG was exported.');
    }
    const fallbackChains=g.chains.filter(c=>c.exact).length;
    const minimumTolerance=g.chains.reduce((m,c)=>Math.min(m,c.fitTolerance),tolerance);
    if(globalExactFallback)warnings.push('Used exact pixel geometry for the whole network after local repairs were exhausted.');
    else if(fallbackChains)warnings.push(`${fallbackChains} boundary chains required exact pixel geometry; unrelated fits were retained.`);
    else if(repairedChains)warnings.push(`Tightened fits on ${repairedChains} boundary chains; unrelated fits were retained.`);
    if(autoRecovery.fragments)warnings.push(`Auto merged ${autoRecovery.fragments} mixture-color fragments after the 5,000-region recovery trigger; source-supported interiors and coherent thin marks were retained. Set a known color count to control ambiguous thin shades.`);
    if(!opts.colors)warnings.push('Automatic color count is heuristic; set the known count to retain tiny accents or distinguish similar paints.');
    if(opts.removeBackground)warnings.push(background<0?'Transparency dominates the border; no opaque background paint was removed.':'Removed only border-connected regions of the most frequent border color; enclosed regions of that color remain.');
    const result=exportSVG(g,faces,palette,opts);
    const stats={version:4,width:w,height:h,colors:palette.length,palette:palette.map(p=>p.hex),regions:faces.length,visibleRegions:faces.filter(f=>f.color>=0&&!f.omit).length,
      recoveredPaints,autoMergedFragments:autoRecovery.fragments,autoMergedPixels:autoRecovery.pixels,threePaintPixels:retainedThreePaintPixels,weakPaintPixels,alphaBoundarySamples:g.alphaSamples||0,primitiveGuides:g.primitiveGuides,junctionJoins:g.junctionJoins,sharedStraightFits,sharedSmoothFits,
      featureProbes:faces.reduce((n,f)=>n+(f.probes?.length||0),0),detailLimitedChains:g.chains.filter(c=>c.detailTolerance<tolerance).length,
      sampleFallbackChains:g.chains.filter(c=>c.sampleFallback).length,
      sharedChains:g.chains.length,rawEdges:g.edgeCount,segments:g.chains.reduce((s,c)=>s+c.segments.length,0),removedPixels,relabeledPixels,uncertainPixels,guideCount,tolerance,
      exactFallback:fallbackChains>0,fallbackChains,minimumTolerance,repairPasses,repairedChains,globalExactFallback,validation:'passed (adaptive flattening within 0.0125 working pixels)',checkedSegments:validation.checkedSegments,
      ...smoothnessReport(g.chains),elements:result.counts,primitives:{circle:g.chains.filter(c=>c.primitive?.type==='circle').length,ellipse:g.chains.filter(c=>c.primitive?.type==='ellipse').length,roundedRect:g.chains.filter(c=>c.primitive?.type==='roundedRect').length},ms:Date.now()-started,warnings};
    const output={svg:result.svg,stats};
    if(opts.debug)output.debug={labels:Array.from(labels),componentIds:Array.from(ids),faces:faces.map(f=>({id:f.id,color:f.color,omit:!!f.omit,witness:f.witness})),chains:g.chains.map(c=>({id:c.id,right:c.right,left:c.left,raw:c.raw,samples:c.samples,segments:c.segments,flat:c.flat,fitTolerance:c.fitTolerance,exact:c.exact,retry:c.retry,sampleFallback:c.sampleFallback,guideKind:c.guideKind,tangentA:c.tangentA,tangentB:c.tangentB,clearanceRetries:c.clearanceRetries||0,clearanceGuideDrops:c.clearanceGuideDrops||0})),loops:g.loops};
    return output;
  }
  return {trace};
}
if (typeof module !== 'undefined' && module.exports) module.exports = {createTracer};
