'use strict';

// Express every finite binary64 coordinate in minimum-subnormal units. This
// independent test oracle uses the same fixed denominator for every point.
const bits = Buffer.alloc(8);
function units(value) {
    bits.writeDoubleLE(value);
    const word = bits.readBigUInt64LE(), exponent = (word >> 52n) & 2047n;
    const fraction = word & ((1n << 52n) - 1n);
    const unsigned = exponent ? ((1n << 52n) + fraction) << (exponent - 1n) : fraction;
    return value < 0 ? -unsigned : unsigned;
}
function determinant(a, b, c) {
    const x = units(a.x), y = units(a.y);
    return (units(b.x) - x) * (units(c.y) - y) - (units(b.y) - y) * (units(c.x) - x);
}
module.exports = { determinant };
