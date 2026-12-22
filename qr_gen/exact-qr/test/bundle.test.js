import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { encodeText, renderSvg } from '../src/index.js';

const source = readFileSync(new URL('../dist/exact-qr.js', import.meta.url), 'utf8');
test('standalone build matches the ESM runtime offline', () => {
  const context = { TextEncoder, TextDecoder };
  runInNewContext(source, context);
  assert.ok(Object.isFrozen(context.ExactQR));
  const text = 'MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide';
  const options = { minEcc: 'Q' };
  const expected = encodeText(text, options);
  const actual = context.ExactQR.encodeText(text, options);
  assert.equal(actual.version, 4);
  assert.equal(actual.ecc, 'Q');
  assert.equal(actual.usedBits, 380);
  assert.equal(actual.mask, expected.mask);
  assert.deepEqual(Array.from(actual.modules), Array.from(expected.modules));
  assert.equal(context.ExactQR.renderSvg(actual), renderSvg(expected));
});
