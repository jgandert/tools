'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js'),'utf8');
const exposed=source.replace('return {trace};','return {fmt};');
assert.notEqual(exposed,source);
const {fmt}=Function(exposed+'\nreturn createTracer();')();

for(const index of [1,-1,3,10,-1234567,8343586,Number.MAX_SAFE_INTEGER,-Number.MAX_SAFE_INTEGER]) {
    const value=index/65536,word=fmt(value);
    assert.equal(Number(word),value);
    assert.match(word,/^-?\d+\.\d{1,16}$/);
    const [whole,fraction]=word.split('.');
    assert.equal(BigInt(whole+fraction)*65536n,BigInt(index)*10n**BigInt(fraction.length),
        'the written decimal equals the exact lattice rational');
    assert(!fraction.endsWith('0'));
}
const outside=2**37+2**-15;
for(const value of [0,-0,2,-4,1e21,Number.MAX_VALUE,outside,-outside,
    .10000000000000002,1+2**-24,95.33713749396976,51.442492973824464,Number.MIN_VALUE,-Number.MIN_VALUE]) {
    assert.equal(fmt(value),String(value),'retain the existing spelling for integers and off-lattice or unsafe indices');
}
console.log('PASS exact SVG fractional lattice and full-precision number spellings');
