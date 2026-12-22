"""Rebuild logo geometry fixtures from python-qrcode 8.2, not from ExactQR.

Set PYTHONPATH to the pinned oracle environment in docs/verification.md if needed.
The QR reference itself maps controlled wire bytes to modules and interleaves both
data and parity. This verifier never copies ExactQR's placement or block ordering.
"""

import hashlib
from importlib.metadata import version
import json
from struct import pack
from collections import Counter

import qrcode
from qrcode import base, constants, util


def module_maps(v, data_length):
    # A matrix captured immediately before the reference encoder writes data:
    # both fixed light and fixed dark modules are protected.
    class Reserved(qrcode.QRCode):
        def map_data(self, data, mask_pattern):
            pass
    fixed = Reserved(version=v, error_correction=constants.ERROR_CORRECT_H, border=0)
    fixed.data_cache = [0] * data_length
    fixed.makeImpl(False, 0)
    protected = [int(cell is not None) for row in fixed.modules for cell in row]

    # Assign 1-based binary IDs to entire wire bytes. Compare two real reference
    # symbols at the same mask so format, version, remainder and masked colors
    # cancel; no traversal or wire coordinate formula is duplicated here.
    qr = qrcode.QRCode(version=v, error_correction=constants.ERROR_CORRECT_H, border=0)
    def map_bytes(wire):
        qr.data_cache = wire
        qr.makeImpl(False, 0)
        return [v for row in qr.modules for v in row]
    zero = map_bytes([0] * data_length)
    word_at = [0] * len(zero)
    for k in range(data_length.bit_length()):
        tagged = map_bytes([255 if ((w + 1) >> k) & 1 else 0 for w in range(data_length)])
        word_at = [word | ((a != b) << k) for word, a, b in zip(word_at, zero, tagged)]
    counts = Counter(word_at)
    assert all(counts[w] == 8 for w in range(1, data_length + 1))
    assert not any(a and w for a, w in zip(protected, word_at))
    return protected, word_at


def block_map(rs):
    # Use actual interleave *and* RS encoding. For data, every tagged source
    # byte is nonzero. For parity, one trailing basis byte gives nonzero parity
    # in every column. Compare two nonzero tag values, so no reference block is empty.
    total = sum(b.total_count for b in rs)
    data = sum(b.data_count for b in rs)
    def wire(enabled, impulse):
        src = util.BitBuffer()
        for b, block in enumerate(rs):
            tag = 1 + int(bool(enabled(b)))
            if impulse:
                src.buffer.extend([0] * (block.data_count - 1) + [tag])
            else:
                src.buffer.extend([tag] * block.data_count)
        return util.create_bytes(src, rs)
    base_checks = wire(lambda b: False, True)[data:]
    other_checks = wire(lambda b: True, True)[data:]
    assert all(a != b for a, b in zip(base_checks, other_checks))
    result = [0] * total
    for bit in range(len(rs).bit_length()):
        def tag(b):
            return ((b + 1) >> bit) & 1
        data_tags = wire(tag, False)
        check_tags = wire(tag, True)
        changed = [x != 1 for x in data_tags[:data]] + [x != y for x, y in zip(check_tags[data:], base_checks)]
        result = [r | (diff << bit) for r, diff in zip(result, changed)]
    assert all(1 <= b <= len(rs) for b in result)
    assert Counter(result) == Counter({i + 1: b.total_count for i, b in enumerate(rs)})
    return bytes(b - 1 for b in result)


def centered_side(v, protected, words, owners, rs):
    # Independent exhaustive enumeration: count each block's DISTINCT WIRE BYTES
    # across the entire square (art and one-cell moat), not the changed dots.
    n = 17 + 4 * v
    limit = (rs[0].total_count - rs[0].data_count) // 4
    for width in range(n - 18, 4, -2):
        if 4 * width > n:  # visual cap, independent of ECC
            continue
        x = (n - width) // 2
        outer = {r * n + c for r in range(x, x + width) for c in range(x, x + width)}
        inner = {r * n + c for r in range(x + 1, x + width - 1) for c in range(x + 1, x + width - 1)}
        visible = sum(not protected[p] for p in inner)
        if visible * 3 < 2 * len(inner):
            continue
        affected = {words[p] for p in outer if words[p]}
        counts = Counter(owners[word - 1] for word in affected)
        if max(counts.values(), default=0) <= limit:
            return width
    return 0


def main():
    assert version('qrcode') == '8.2', 'Use python-qrcode 8.2'
    masks, places, interleaves = (hashlib.sha256() for _ in range(3))
    widths = []
    for v in range(1, 41):
        rs = base.rs_blocks(v, constants.ERROR_CORRECT_H)
        total = sum(b.total_count for b in rs)
        protected, word_at = module_maps(v, total)
        owner = block_map(rs)
        masks.update(bytes(protected))
        places.update(pack('<' + 'H' * len(word_at), *word_at))
        interleaves.update(owner)
        widths.append(centered_side(v, protected, word_at, owner, rs))
    print(json.dumps({'functionMasks': masks.hexdigest(), 'wirePlacement': places.hexdigest(),
                      'HBlockMap': interleaves.hexdigest(), 'plateSides': widths}, indent=2))


if __name__ == '__main__':
    main()
