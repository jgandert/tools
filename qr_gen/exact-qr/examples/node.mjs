import { writeFile } from 'node:fs/promises';
import { encodeText, renderPngAsync, renderSvg } from '../src/index.js';

const text = process.argv[2] ?? 'MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide';
const qr = encodeText(text, { minEcc: 'Q' });
await writeFile('exact-qr.svg', renderSvg(qr));
await writeFile('exact-qr.png', await renderPngAsync(qr));
console.log({ version: qr.version, size: qr.size, ecc: qr.ecc, mask: qr.mask, usedBits: qr.usedBits });
