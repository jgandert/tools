// Internal mask for one data cell at its final pixel pitch. Never apply this to
// a function module (including light separators/format cells) or the quiet zone.
export function prepareModuleStyle(requestedScale = 4, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Rendering options must be an object');
  }
  const { moduleShape: shape = 'square', moduleGap: gap = false } = options;
  if (shape !== 'square' && shape !== 'rounded' && shape !== 'dots' && shape !== 'connected') {
    throw new TypeError("moduleShape must be 'square', 'rounded', or 'dots'");
  }
  if (typeof gap !== 'boolean') throw new TypeError('moduleGap must be boolean');
  if (shape === 'connected' && gap) throw new RangeError('Connected modules require touching edges');
  if (shape === 'square' && !gap) return null; // No work or output change for ordinary rendering.

  if (typeof requestedScale !== 'number') throw new TypeError('scale must be a number');
  // Even the smallest Model 2 symbol has 21 cells across. Reject impossible
  // tiles before allocating; the renderer also checks the actual symbol + margin.
  if (!Number.isSafeInteger(requestedScale) || requestedScale < 1 || requestedScale > Math.floor(4096 / 21)) {
    throw new RangeError('scale must be a positive integer that fits the 4096-pixel render limit');
  }
  const scale = Math.max(requestedScale, gap ? 12 : 4);
  // Whole, symmetric insets leave fully transparent pixels even at the default
  // size. The complete gap between two cells is never more than 20% of pitch.
  const inset = gap ? Math.min(Math.round(scale / 12), Math.floor(scale / 10)) : 0;
  const width = scale - 2 * inset;
  const radius = shape === 'connected' ? width * 0.4 : shape === 'dots' ? width / 2 : shape === 'rounded' ? width / 4 : 0;
  const coverage = new Uint8Array(scale * scale);
  const end = scale - inset;
  if (radius === 0) {
    for (let y = inset; y < end; y++) coverage.fill(255, y * scale + inset, y * scale + end);
  } else {
    // All geometry is centered on the unmodified cell grid. A circle spans the
    // full available width, not an arbitrary smaller fraction in dot mode.
    const center = scale / 2, straight = width / 2 - radius, r2 = radius * radius;
    const dist = point => Math.max(0, Math.abs(point - center) - straight);
    const square = n => n * n;
    // Only boundary pixels need 4×4 area sampling. The same per-tile mask is
    // reused for every data cell rather than supersampling an entire QR symbol.
    for (let y = inset; y < end; y++) {
      const cy = Math.abs(y + 0.5 - center);
      const nearY2 = square(Math.max(0, cy - 0.5 - straight));
      const farY2 = square(Math.max(0, cy + 0.5 - straight));
      for (let x = inset; x < end; x++) {
        const cx = Math.abs(x + 0.5 - center);
        if (square(Math.max(0, cx + 0.5 - straight)) + farY2 <= r2) {
          coverage[y * scale + x] = 255;
        } else if (square(Math.max(0, cx - 0.5 - straight)) + nearY2 < r2) {
          let count = 0;
          for (let sy = 0; sy < 4; sy++) {
            const dy2 = square(dist(y + (sy + 0.5) / 4));
            for (let sx = 0; sx < 4; sx++) {
              if (square(dist(x + (sx + 0.5) / 4)) + dy2 <= r2) count++;
            }
          }
          coverage[y * scale + x] = Math.round(count * 255 / 16);
        }
      }
    }
  }
  return { shape, gap, scale, coverage, inset, radius };
}

// Bits 1, 2, 4, 8 select the top-left, top-right, bottom-left and bottom-right
// corners. Round exposed dark corners and fill the inside of a three-cell bend.
// A diagonal pair alone must remain separated.
export function connectedCorners(grid, size) {
  const masks = new Uint8Array(grid.length);
  const dark = (x, y) => x >= 0 && x < size && y >= 0 && y < size && grid[y * size + x];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      for (let corner = 0; corner < 4; corner++) {
        const nx = x + (corner & 1 ? 1 : -1);
        const ny = y + (corner & 2 ? 1 : -1);
        const horizontal = dark(nx, y);
        const vertical = dark(x, ny);
        const round = grid[i] ? !horizontal && !vertical : horizontal && vertical && dark(nx, ny);
        if (round) masks[i] |= 1 << corner;
      }
    }
  }
  return masks;
}
