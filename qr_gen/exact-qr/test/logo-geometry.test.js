import test from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { buildMatrix, dataCodewords, matrixCodewordPlacement } from '../src/matrix.js';
import { protectedModuleMask, planLogoGeometry } from '../src/logogeometry.js';

// python-qrcode 8.2, not results from this encoder. See logo-geometry-oracle.py.
const GOLD = {
  protected: '8f084bd3d304fd473200c7a8294e49cd5eea6e203f8f658820147f4e1c960a13',
  wires: '4048ea0ff118145714d537709a948796e4c427c4502db0374eed630731600cb7',
  blocks: 'b71e958edc03849439a16b3036d4d24ef1c94ce2293c3c44546254dba5d20ced',
  sides: [0,5,5,7,9,9,11,11,13,13,15,15,15,17,15,19,21,21,23,23,25,25,27,27,29,29,31,31,33,33,35,35,37,37,39,39,41,41,43,43],
};
const shape = version => ({ version, size: 17 + 4 * version, ecc: 'H' });

test('all 40 light/dark function maps, wire byte placements and H block identities match the external encoder', () => {
  const digest = () => createHash('sha256');
  const functions = digest(), wires = digest(), blocks = digest();
  for (let version = 1; version <= 40; version++) {
    const mask = protectedModuleMask(version);
    const { wordAt, blockOfWord } = matrixCodewordPlacement(version, 'H');
    const words = Buffer.alloc(wordAt.length * 2);
    for (let i = 0; i < wordAt.length; i++) words.writeUInt16LE(wordAt[i] + 1, i * 2);
    functions.update(mask); wires.update(words); blocks.update(blockOfWord);
  }
  assert.equal(functions.digest('hex'), GOLD.protected);
  assert.equal(wires.digest('hex'), GOLD.wires);
  assert.equal(blocks.digest('hex'), GOLD.blocks);
});

test('each centered plate matches an independent exhaustive search, including V1 refusal and each block limit', () => {
  for (let v = 1; v <= 40; v++) {
    const qr = shape(v);
    if (!GOLD.sides[v - 1]) {
      assert.throws(() => planLogoGeometry(qr), {code:'LOGO_GEOMETRY_UNAVAILABLE'});
      continue;
    }
    const { x, y, side, protectedModules } = planLogoGeometry(qr);
    const { wordAt, blockOfWord, blockCount, parity } = matrixCodewordPlacement(v, 'H');
    assert.equal(side, GOLD.sides[v - 1], 'version ' + v);
    assert.deepEqual(protectedModules, protectedModuleMask(v));
    assert.equal(x, y); assert.equal(x * 2 + side, qr.size); assert(x >= 9); assert(4 * side <= qr.size);
    const wordsByBlock = Array.from({length: blockCount}, () => new Set());
    let visibleInner = 0;
    for (let dy = 0; dy < side; dy++) for (let dx = 0; dx < side; dx++) {
      const p = (y + dy) * qr.size + x + dx;
      if (protectedModules[p]) {
        assert.equal(wordAt[p], -1, 'a protected cell must never belong to a word');
        continue;
      }
      if (dx !== 0 && dy !== 0 && dx !== side - 1 && dy !== side - 1) visibleInner++;
      if (wordAt[p] >= 0) wordsByBlock[blockOfWord[wordAt[p]]].add(wordAt[p]);
    }
    assert(side >= 5 && 3 * visibleInner >= 2 * (side - 2) ** 2);
    assert(wordsByBlock.every(words => words.size <= Math.floor(parity / 4)));
  }
});

test('V7 real center alignment: all 17 dark AND eight light cells are protected for each QR mask', () => {
  const qr = shape(7), center = (qr.size - 1) / 2;
  const { x, y, side, protectedModules } = planLogoGeometry(qr);
  assert.deepEqual([x,y,side], [17,17,11]);
  const data = new Uint8Array(dataCodewords(7, 'H')).fill(0xa6);
  for (let m = 0; m < 8; m++) {
    const { modules } = buildMatrix(7, 'H', data, m);
    let dark = 0, light = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const p = (center + dy) * qr.size + center + dx;
      assert.equal(protectedModules[p], 1);
      const ink = Math.max(Math.abs(dx), Math.abs(dy)) !== 1 ? 1 : 0;
      assert.equal(modules[p], ink);
      if (ink) dark++; else light++;
    }
    assert.deepEqual([dark,light], [17,8]);
  }
});

test('wire identity includes uneven final data column and all parity columns, not just modulo block count', () => {
  const { blockOfWord, blockCount, parity } = matrixCodewordPlacement(5, 'H');
  // V5-H: two 11-byte blocks then two 12-byte blocks; each has 22 parity bytes.
  assert.deepEqual([blockCount, parity, blockOfWord.length], [4,22,134]);
  assert.deepEqual([...blockOfWord.slice(40,54)], [0,1,2,3,2,3,0,1,2,3,0,1,2,3]);
  assert.deepEqual([...blockOfWord.slice(-4)], [0,1,2,3]);
});

test('invalid geometry fails closed, and returned maps/plans cannot corrupt later matrix or layout calls', () => {
  for (const v of [0,41,NaN,'7',3.5,null]) assert.throws(() => protectedModuleMask(v), RangeError);
  for (const ecc of ['L','M','Q',undefined,'h']) assert.throws(() => planLogoGeometry({...shape(7), ecc}), {code:'LOGO_REQUIRES_H'});
  for (const qr of [null, {}, {...shape(7), size:44}, {...shape(7), version:'7'}]) assert.throws(() => planLogoGeometry(qr));
  const plan = planLogoGeometry(shape(7)), saved = plan.protectedModules.slice();
  plan.protectedModules.fill(0); plan.side = 999;
  const metadata = matrixCodewordPlacement(5, 'H');
  const ordinal = metadata.wordAt.slice(), blocks = metadata.blockOfWord.slice();
  metadata.wordAt.fill(42); metadata.blockOfWord.fill(90);
  assert.equal(planLogoGeometry(shape(7)).side, 11);
  assert.deepEqual(planLogoGeometry(shape(7)).protectedModules, saved);
  assert.deepEqual(matrixCodewordPlacement(5,'H').wordAt, ordinal);
  assert.deepEqual(matrixCodewordPlacement(5,'H').blockOfWord, blocks);
});
