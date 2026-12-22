import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { encodeBinary, encodeText, QRCapacityError, renderPng } from '../src/index.js';

// Generated with `python3 test/interop-verify.py --fingerprints`, without
// executing/importing this encoder. A row is [L, M, Q, H data codewords,
// SHA-256 of all 32 complete matrices at this version]. Each cell is 00/01,
// row-major, level order L/M/Q/H, then mask 0..7, no borders or separators.
const VERSIONS = [
  [19, 16, 13, 9, "16f0a0fa50a559536a12267cc6e96d427490dac88024e8aa2495aff228a375ad"],
  [34, 28, 22, 16, "93d0d9ab8b25e54c825c8a7279bec3179d34d86a9cb73313f3e82906d22dccfe"],
  [55, 44, 34, 26, "e657b58324cc4da4e8fc6ff3d2652bc77371cdbd1a119ed76835fea5cb84f75c"],
  [80, 64, 48, 36, "9eee8a556d2cb4d99e395bffc0c96e923ef2ce31ec705d29f74800735ee5b882"],
  [108, 86, 62, 46, "bc6b6161e7fc2a805404ec2f63b6aa4540bd9449b358f54f355dea02f561bbf1"],
  [136, 108, 76, 60, "1b257afd6158208879966e90373e5f995819f5bfa43b2d0a31274ff1a3c33bda"],
  [156, 124, 88, 66, "68b120a84b613f2e844680aa80c70bde22da3074331ba72a1ab45ca841318dd2"],
  [194, 154, 110, 86, "b0b7d0468579681f7a383dc4db573787c5c4f9cfdfe13f613d75f513c064feef"],
  [232, 182, 132, 100, "255318387646cb8f1494916d08e469730531bb6c14647f4223081987a9d9b51e"],
  [274, 216, 154, 122, "396c90ef637d6d2a8a3f05e815d2efa9ed1933429d2b934c17179e0dda3b1fdc"],
  [324, 254, 180, 140, "428db9b5f37430dbffeb22d5ad4f0d621329793122dc12a5fe479c80e0ead502"],
  [370, 290, 206, 158, "eec5ebf347b051bcffc710baa925bc4a44107aea49c5e8f27764f1fbfe5066b2"],
  [428, 334, 244, 180, "2a48f0f2ae2540ae9444b1f11ea69cf9dbb58babba342b02f3561e3f06db29b0"],
  [461, 365, 261, 197, "f165a697866933c69c900d93c738f278a78f1659ec8d6a2e3960263f5ea68f55"],
  [523, 415, 295, 223, "ab49f28db5a90d7053c81de66a12a721796d1c3bbef6d284c5f22036da8244ef"],
  [589, 453, 325, 253, "ce4378f08284c1408741fd6f8dbe9285307f292de0a94bdfa40fb2f191bc0bde"],
  [647, 507, 367, 283, "ed8b907fb19ca6d07d98b320965a764a56ec8e1b8189d9f4742f1ffda45df48c"],
  [721, 563, 397, 313, "c39a3a28bbfdc5e79fcfb068d211559e24a52371a184ed8d352447ad23091b2a"],
  [795, 627, 445, 341, "e4b9b3536d0799505d4b331550368284f2aefce33c9633ebe5dcb9361541f42a"],
  [861, 669, 485, 385, "abcf5c00cfdf18afd1e6f4112dc2eac69732925bd55634686dc5ce9dbf8ec84e"],
  [932, 714, 512, 406, "cece25f914c27ed3e865bf297ccf32f313bd666f11a9f3c0329ab2afb0f0e443"],
  [1006, 782, 568, 442, "b7a41b419b47f200b6353879c2d42b8d610d616c1d3493cc838dff680d23e20a"],
  [1094, 860, 614, 464, "165746c28ebcd4a49b1294a24ce4cff5e232d746adb088912ca0d2a976675b83"],
  [1174, 914, 664, 514, "a63d6ede9ef077910acfd1c92ad13592b4befd525c9956420a0b2d0ee4ac3922"],
  [1276, 1000, 718, 538, "c510c6f37777b2d74ea361d232ce6d2a5262f9af0fb772659ddd8f961b0dda30"],
  [1370, 1062, 754, 596, "7db5982c75a7d4bbc41615873e60c94f5e60952290a05cb1d59e2e826c97b447"],
  [1468, 1128, 808, 628, "8c93a276bfd98dccf7fe5871b2f0aefd7f8acc8c4a66d9ec39a8a17828d037d8"],
  [1531, 1193, 871, 661, "2167940e133740e53edbba462467a3216fd4a714a39e961680802cdd0c5d1f87"],
  [1631, 1267, 911, 701, "404e83aa6e083c41f4df3c6c8e56342c8dab1d89d99c411657397f1b39a7bd62"],
  [1735, 1373, 985, 745, "a72ed088241823ff7e60777a75b3247cdf774fe363ca43d454c792220523afa4"],
  [1843, 1455, 1033, 793, "0ee6382de0c8b9cd55b3ec96d6dd65c7fdea2dca65c788f922a9d7b0152f9478"],
  [1955, 1541, 1115, 845, "8e56b4518246277321e2997bf0d2027a1f15b216c7574a09ffcd2a093ef6279c"],
  [2071, 1631, 1171, 901, "f465f3c055409eaa3c07b9f68ae112691b1aa93e4c8897f9d995bc29e679f145"],
  [2191, 1725, 1231, 961, "16e6fec78196fb8378ada626875a52278675d541ead327487663b354126e4b65"],
  [2306, 1812, 1286, 986, "09cbdcca9b64d8abf364b453a70e9725f9a45b9bc32d5d9641711ddd0ed88e4f"],
  [2434, 1914, 1354, 1054, "00bcdb0d67d342d0def7b9a8e9f63fa24ba6bf2223146f903e2364115891548c"],
  [2566, 1992, 1426, 1096, "3a5a3cb8df9e1783762691a3a3ddbf073ff947f821df1d91717b9ed7523b701a"],
  [2702, 2102, 1502, 1142, "35e81e8f9a104bcbb9a9164786ab0aaea20a262e119b79e2d96e9f79edb250fd"],
  [2812, 2216, 1582, 1222, "1e34fc544a3fe0e141f50853afe71acc0cfcb39ed8b09b69b2b4b341ba017a5a"],
  [2956, 2334, 1666, 1276, "07b6fa256ccaddd70774017d2883c768d207ae5c7a70bbd27031213aed1f31d4"],
];
const EXPECTED = {
  "numeric": [41, "c8a0e5d195b8a385d4418c217f86af977447b59a66e3bbfcb4d53ca59ccbe10c"],
  "alphanumeric": [123, "44622c6f50a46660293b09107365686e457a427b7ada593b0c0b934920a605f8"],
  "sample": [380, "42752ee74fef39b738c942e4c50840d5e95789f95f19f76577ba39ab54548756"],
  "latin1": [68, "f44b1d6419f6e67e09c24fcfee165c5c7630ae52242790c7b5c0ba76b97c38b0"],
  "utf8": [80, "df2fd29de43b8d5b4d5d78eab85fc721885f6ef630298101ff6530f7cce6e78a"],
  "shiftjis": [64, "946ce82630ee0646ea2baa2ce73a478f8c044f439ee4a293adfffff0c9c9d098"],
  "kanji": [128, "132aaad177981e66724f0417e22f364366723474040a5d98fea86ac686e9511f"],
  "mixed": [664, "01cf2c85f10f97d06dcd91c503e9888625dd5694209578ff1ba20e6ba1c400d9"],
  "utf8-unlabeled": [60, "c9244cd5328231229220fa91ed40a6fd605fe87db142eae31323a6d294b7369c"],
};
const LEVELS = 'LMQH';
const SAMPLE = 'MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide';
const INPUTS = {
  numeric: ['01234567', 1, 'M', 2],
  alphanumeric: ['HELLO WORLD $%*+-./:', 2, 'M', 4],
  sample: [SAMPLE, 4, 'Q', 1],
  latin1: ['Grüße\0ÿ', 2, 'Q', 0, { encodings: ['latin1'] }],
  utf8: ['🙂\\é', 3, 'M', 3, { encodings: ['utf8'] }],
  shiftjis: ['ｱｲｳｴｵ', 2, 'Q', 5, { encodings: ['shift-jis'] }],
  kanji: ['点茗'.repeat(4), 2, 'M', 6, { encodings: ['shift-jis'] }],
  mixed: ['é'.repeat(12) + '😀'.repeat(4) + '点茗'.repeat(10) + 'ñ'.repeat(12), 6, 'M', 7],
  'utf8-unlabeled': ['🌍é', 2, 'M', 2, { utf8WithoutEci: true }],
};

function namedCode(name) {
  const [text, version, ecc, mask, options = {}] = INPUTS[name];
  return encodeText(text, { version, ecc, mask, ...options });
}
function limit(version, ecc) {
  return VERSIONS[version - 1][LEVELS.indexOf(ecc)] - (version <= 9 ? 2 : 3);
}
function sampleBytes(version, ecc, full = false) {
  const level = LEVELS.indexOf(ecc);
  const max = limit(version, ecc);
  const n = full ? max : Math.floor(max * 3 / 5);
  const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 149 + Math.floor(i * i / 8) + version * 19 + level * 53) % 256);
  bytes[0] = 0;
  bytes[1] = 255;
  return bytes;
}
const digest = data => createHash('sha256').update(data).digest('hex');

test('1,280 binary payload matrices match independent fixed-mask reference fingerprints', () => {
  for (let version = 1; version <= 40; version++) {
    const h = createHash('sha256');
    for (const [level, ecc] of [...LEVELS].entries()) {
      const bytes = sampleBytes(version, ecc);
      for (let mask = 0; mask <= 7; mask++) {
        const qr = encodeBinary(bytes, { version, ecc, mask });
        assert.deepEqual([qr.version, qr.ecc, qr.mask, qr.size, qr.usedBits, qr.capacityBits],
          [version, ecc, mask, version * 4 + 17, 4 + (version <= 9 ? 8 : 16) + bytes.length * 8,
            VERSIONS[version - 1][level] * 8], `v${version}-${ecc} mask ${mask}`);
        h.update(qr.modules);
      }
    }
    assert.equal(h.digest('hex'), VERSIONS[version - 1][4], `v${version}: exact grid mismatch. Run the live oracle to isolate the level and mask.`);
  }
});

test('byte capacity: maximum payload fits and one additional byte is rejected at every version/level', () => {
  for (let version = 1; version <= 40; version++) {
    for (const [level, ecc] of [...LEVELS].entries()) {
      const mask = (version + level) % 8;
      const max = sampleBytes(version, ecc, true);
      const qr = encodeBinary(max, { version, ecc, mask });
      assert.deepEqual([qr.version, qr.ecc, qr.capacityBits - qr.usedBits], [version, ecc, 4], `maximum at v${version}-${ecc}`);
      assert.throws(() => encodeBinary(new Uint8Array(max.length + 1), { version, ecc, mask }), QRCapacityError, `overflow at v${version}-${ecc}`);
    }
  }
});

test('independently specified segments: binary representation of Unicode, ECI transitions, and published numeric vector', () => {
  for (const name of Object.keys(INPUTS)) {
    const qr = namedCode(name);
    assert.deepEqual([qr.usedBits, digest(qr.modules)], EXPECTED[name], name);
  }
});

test('literal sample fits v4-Q, byte-only needs v5-Q, no spelling or URL changes', () => {
  const optimized = encodeText(SAMPLE, { minEcc: 'Q' });
  assert.deepEqual([optimized.version, optimized.ecc, optimized.usedBits, optimized.capacityBits], [4, 'Q', 380, 384]);
  assert.throws(() => encodeText(SAMPLE, { ecc: 'Q', maxVersion: 3 }), QRCapacityError);
  assert.equal(optimized.mask, 1, 'independent fixed-grid score winner');
  assert.equal(digest(optimized.modules), EXPECTED.sample[1]);
  const raw = encodeBinary(new TextEncoder().encode(SAMPLE), { ecc: 'Q' });
  assert.deepEqual([raw.version, raw.usedBits, raw.capacityBits], [5, 492, 496]);
});

const helper = fileURLToPath(new URL('./interop-verify.py', import.meta.url));
function callPython(arg, input) {
  return spawnSync(process.env.QR_PYTHON || 'python3', ['-B', helper, arg], {
    input, encoding: 'utf8', timeout: 120_000, maxBuffer: 2 * 1024 * 1024,
  });
}
const instructions = 'See docs/verification.md to install the test-only Python oracles.';
function runBatch(records) {
  const result = callPython('--verify', records.map(r => JSON.stringify(r) + '\n').join(''));
  assert.ifError(result.error);
  assert.equal(result.status, 0, String(result.stderr));
  assert.deepEqual(JSON.parse(result.stdout), { rasterMatched: records.length, decoded: records.length });
  return records.length;
}
function png(qr) {
  return Buffer.from(renderPng(qr, { scale: 3 })).toString('base64');
}

test('live independent references and ZXing-C++: scan every forced grid, capacity boundary, and charset fixture', t => {
  const probe = callPython('--probe');
  const absent = probe.error?.code === 'ENOENT' || probe.status === 77;
  if (absent) {
    const reason = [probe.stderr?.trim() || 'Python 3 not available.', instructions].join(' ');
    if (process.env.QR_REQUIRE_INTEROP === '1') assert.fail(reason);
    return t.skip(reason);
  }
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, String(probe.stderr));
  const proof = JSON.parse(probe.stdout);
  let count = 0;
  // Batch by version so the independent scanner never needs all images in memory.
  for (let v = 1; v <= 40; v++) {
    const records = [];
    for (const [level, ecc] of [...LEVELS].entries()) {
      const bytes = sampleBytes(v, ecc);
      for (let mask = 0; mask <= 7; mask++) {
        records.push({ case: 'grid', v, ecc, mask, png: png(encodeBinary(bytes, { version: v, ecc, mask })) });
      }
      const mask = (v + level) % 8;
      records.push({ case: 'limit', v, ecc, mask, png: png(encodeBinary(sampleBytes(v, ecc, true), { version: v, ecc, mask })) });
    }
    count += runBatch(records);
  }
  count += runBatch(Object.keys(INPUTS).map(key => ({ case: key, png: png(namedCode(key)) })));
  const repertoire = callPython('--repertoire');
  assert.ifError(repertoire.error);
  assert.equal(repertoire.status, 0, String(repertoire.stderr));
  const jis = JSON.parse(repertoire.stdout);
  assert.equal(jis.length, 5);
  count += runBatch(jis.map(({ case: key, text, ...options }) => ({
    case: key, png: png(encodeText(text, { ...options, encodings: ['shift-jis'] })),
  })));
  assert.equal(count, 40 * 4 * (8 + 1) + Object.keys(INPUTS).length + 5);
  t.diagnostic(`${count} actual PNGs exactly matched independent rasters and decoded; qrcode ${proof.qrcode}, qrcodegen ${proof.qrcodegen}, ZXing-C++ ${proof['zxing-cpp']}, Pillow ${proof.pillow}.`);
});
