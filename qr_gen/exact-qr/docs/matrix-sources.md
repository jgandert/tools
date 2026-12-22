# Matrix, parity and mask verification

The runtime code in `src/matrix.js` starts with **already padded data codewords**. It does not choose modes, add headers or render pixels. A light module is 0; a dark module is 1. The returned array contains the symbol in reading order (top to bottom, left to right), without a quiet zone.

## Where the constants come from

- [ISO/IEC 18004:2024, fourth edition](https://www.iso.org/standard/83389.html): Tables 1 and 9 give symbol capacity, remainder bits and the shortened Reed-Solomon block structures. Each source row in `MATRIX_RS` condenses Table 9 to total codewords and four pairs: block count and parity codewords per block. Short data blocks precede the longer blocks. Each longer block contains one extra data codeword and the same number of parity codewords. All **160 derived data capacities** were separately checked against Table 7; the Table 7 numbers are retained in the test. These are **not** payload lengths: the V1-L data capacity of 19 codewords includes headers and padding.
- Sections 7.5-7.10 and Annexes A, C and D define the byte field, parity generator roots, interleaving, placement, eight data-mask predicates, format word and version word. The runtime calculates its parity generators rather than storing copied polynomials. Table E.1 gives the alignment coordinates. V32 specifically uses **6, 34, 60, 86, 112, 138**; the usual round-up formula alone would be wrong.
- [DENSO WAVE's version and capacity guide](https://www.qrcode.com/en/about/version.html) describes the 40 regular symbol sizes and the distinction between symbol capacity, data type and correction level. No QR generator is bundled as a dependency.

## Reproducing the external matrix fixtures

`node --test test/matrix.test.js` runs offline with Node's built-in test runner. For each version and correction level a deterministic byte sequence fills **every** data-codeword slot. Its bytes do not need to be a valid text bitstream: this test is deliberately downstream of segmentation and upstream of Reed-Solomon coding. It checks every emitted module, including the two level/mask fields, version fields, remainder cells, alternating sweeps and fixed patterns. The package's end-to-end tests separately use decodable payloads.

The expected fingerprints came from [python-qrcode 8.2](https://pypi.org/project/qrcode/8.2/), not from this project. A fingerprint covers the eight equal-size matrices for one version and level, in mask order 0 to 7, as row-major bytes 0 and 1. For example, run the following in a disposable Python environment with that pinned package to regenerate the fingerprint array (no image library is needed):

```python
from hashlib import sha256
from itertools import chain
import qrcode
from qrcode import base, constants, util

for version in range(1, 41):
    row = []
    for level_index, ecc in enumerate("LMQH"):
        level = getattr(constants, "ERROR_CORRECT_" + ecc)
        blocks = base.rs_blocks(version, level)
        count = sum(b.data_count for b in blocks)
        raw = util.BitBuffer()
        for i in range(count):
            if i % 37 == 0:
                value = 0
            elif i % 41 == 0:
                value = 255
            else:
                value = ((197*i + 29*version + 53*level_index)
                         ^ ((i*i) >> 3) ^ (i >> 5)) & 255
            raw.put(value, 8)
        symbol = qrcode.QRCode(version=version, error_correction=level, border=0)
        symbol.data_cache = util.create_bytes(raw, blocks)
        digest = sha256()
        for mask in range(8):
            symbol.makeImpl(False, mask)
            digest.update(bytes(chain.from_iterable(symbol.modules)))
        row.append(digest.hexdigest())
    print(*row)
```

As a second external check, [ReportLab 4.4.10](https://pypi.org/project/reportlab/4.4.10/) produced identical interleaved streams for 159 version/level pairs and identical module arrays for their **1,272** fixed-mask symbols. Its V15-H block table is incomplete: it returns 11 short blocks (132 data codewords) and omits the seven longer ones. ISO Table 9 requires 11 × (36 total, 12 data) plus 7 × (37 total, 13 data), or 655 total and **223 data**. This case was checked against ISO and python-qrcode, not against the known-wrong ReportLab output. These are two external packages; they are not claimed to have unrelated implementation lineages.

## Why an automatic mask may differ

The standard's four penalties apply to the **complete symbol**. ExactQR scores each candidate with its real format and version fields. It charges long runs once, counts overlapping monochrome 2×2 blocks, and uses the smallest enclosing five-percentage-point band around half dark. The quiet zone is not added to symbol area, dark count, 2×2 blocks or same-color run lengths.

For the finder-like pattern, Table 11 expresses the core as a ratio and describes a four-module light flank. Its explanatory wording is not completely unambiguous about boundary handling, scaling and the two orientations; external implementations differ. This implementation measures an exact integer-scale dark/light/dark/light/dark core of widths `u,u,3u,u,u`. A light flank at least `4u` wide counts when the other flank is at least `u` wide. The exterior is treated as open light space **only for this rule**. It charges 40 per qualifying orientation (80 when both qualify). This is an explicit optical interpretation, not a claim that every encoder chooses the same mask. See the [libqrencode scoring discussion](https://github.com/fukuchi/libqrencode/issues/220). Ties go to the lower mask number.

In addition to the 1,280 fixed-mask comparisons, the test independently pins all four penalty components for **three** sets of eight complete symbols. Those expectations were computed from external matrices with a Python scorer that compares literal module strings, rather than sharing the runtime's run-length implementation. The fixtures include the mixed-case project example (V4-Q, mask 1), a tie (V1-M, masks 2 and 4 both cost 1,051), and the numeric `01234567` example ([ISO/IEC 18004:2015](https://www.iso.org/standard/62021.html), Annex I.2). The illustrated numeric symbol uses fixed mask 2; applying this implementation's documented selector to those same data instead chooses mask 0. Both are tested.
