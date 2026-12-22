// Centered-logo policy for a real Model 2 symbol. Geometry is independent of
// the payload, chosen data mask, display colors and pixels of the supplied art.
import { protectedModuleMask, matrixCodewordPlacement } from './matrix.js';
export { protectedModuleMask };

function logoGeometryError(message, code) {
  const error = new RangeError(message);
  error.code = code;
  return error;
}

// Once a ring exceeds the per-block error budget, every larger square fails.
// Visibility, unlike the error count, is NOT monotone: a larger plate can leave
// more useful artwork visible around a center alignment pattern.
function selectPlate(version, n, protectedModules) {
  const { wordAt, blockOfWord, blockCount, parity } = matrixCodewordPlacement(version, 'H');
  const seenWord = new Uint8Array(blockOfWord.length);
  const affected = new Uint8Array(blockCount);
  // A decoder does not know the affected positions. Reserve at least half the
  // floor(parity/2) correctable unknown codeword errors in *each* RS block.
  const budget = Math.floor(parity / 4);
  const middle = (n - 1) / 2;
  let open = 0, overflow = false, best = 0;

  function visit(x, y) {
    const pos = n * y + x;
    if (protectedModules[pos]) return; // renderer must preserve both colors exactly
    open++;
    const word = wordAt[pos];
    if (word < 0 || seenWord[word]) return; // remainder bits carry no codeword
    seenWord[word] = 1;
    if (++affected[blockOfWord[word]] > budget) overflow = true;
  }
  visit(middle, middle);
  // Inset nine symbol modules on all four sides: no finder/separator, format,
  // timing, version or fixed dark module can be inside. Remaining function
  // cells, including true central alignment patterns, are never artwork.
  // Quarter-width is a visual cap, not an ECC percentage. Actual protection
  // is the independent per-block check below, including every touched parity byte.
  const maxSide = Math.min(n - 18, Math.floor(n / 4));
  for (let r = 1; 2 * r + 1 <= maxSide; r++) {
    const low = middle - r, high = middle + r;
    const visibleArt = open; // the entire previous square, before adding its 1-cell moat
    for (let x = low; x <= high; x++) { visit(x, low); visit(x, high); }
    for (let y = low + 1; y < high; y++) { visit(low, y); visit(high, y); }
    if (overflow) break;
    const inner = 2 * r - 1;
    // At least 3x3 nominal artwork and two thirds of its square visible.
    // This is a presentation constraint, NOT an error-correction estimate.
    if (inner >= 3 && 3 * visibleArt >= 2 * inner * inner) best = 2 * r + 1;
  }
  return best;
}

// Cache only scalar geometry by version (40 bounded entries). Every caller gets
// a fresh function mask; mutating a returned plan cannot alter future results.
const plateByVersion = new Int16Array(41).fill(-1);

/** Outer plate, including one module of backing around the contained logo. */
export function planLogoGeometry(qr) {
  if (qr == null || typeof qr !== 'object') throw new TypeError('Logo requires a QR symbol');
  const { version, size, ecc } = qr;
  if (!Number.isInteger(version) || version < 1 || version > 40 || size !== 17 + 4 * version) {
    throw new RangeError('Logo requires matching Model 2 QR version and size');
  }
  if (ecc !== 'H') throw logoGeometryError('Logo requires error correction H', 'LOGO_REQUIRES_H');
  const protectedModules = protectedModuleMask(version);
  let side = plateByVersion[version];
  if (side < 0) plateByVersion[version] = side = selectPlate(version, size, protectedModules);
  if (!side) {
    throw logoGeometryError('No sufficiently visible centered logo fits the per-block safety budget for QR version ' + version,
      'LOGO_GEOMETRY_UNAVAILABLE');
  }
  const inset = (size - side) / 2;
  return { x: inset, y: inset, side, protectedModules };
}
