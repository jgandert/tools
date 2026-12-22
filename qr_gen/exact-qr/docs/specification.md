# What "exact" means in ExactQR

ExactQR finds the shortest text bitstream **within the selected encoding profile**, then fits it into a regular square QR symbol. It does not shorten the input, change its case, normalize Unicode, or infer what a URL ought to say. A raw byte array is a different input: it asks the encoder to preserve the bytes, not guess their character set. See the [API reference](api.md) for the controls.

The target is the regular QR format in [ISO/IEC 18004:2024, fourth edition](https://www.iso.org/standard/83389.html), commonly called Model 2. Versions 1 through 40 have side lengths of `17 + 4 × version` modules, excluding the quiet zone. This encoder is not a Micro QR, rMQR, Model 1, GS1/FNC1 or Structured Append encoder. Interoperability results are not a print-quality certification or a promise about every scanner.

## Why the example fits version 4-Q

```text
MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide
```

The final slash belongs in the **first** segment: it is one of the 45 QR alphanumeric characters. The lowercase tail is not.

| Segment | Count | Mode + count | Payload | Total |
|---|---:|---:|---:|---:|
| Alphanumeric, through the slash | 50 characters | 4 + 9 | 25 pairs × 11 | 288 bits |
| Byte, `eventguide` | 10 bytes | 4 + 8 | 10 × 8 | 92 bits |

That is **380 bits**, no ECI change. At level Q, version 3 has only 272 data bits; version 4 has 384. Four zero terminator bits finish the 48th data codeword exactly. No bits are needed for byte alignment, and no pad codewords are needed. A byte-only encoding costs `4 + 8 + 60 × 8 = 492` bits and needs version 5-Q. The optimized symbol is 33 × 33 modules, or 41 × 41 including a four-module quiet zone on every side. [DENSO WAVE: capacities for versions 1-10](https://www.qrcode.com/en/about/versionPage/versionPage1_10.html) · [DENSO WAVE: quiet zone](https://www.qrcode.com/en/faq.html)

## Mode, character set and count are different things

The four data modes specify **how bytes are packed**. An Extended Channel Interpretation (ECI) designates **how to interpret those bytes**. A change to numeric, alphanumeric, byte or Kanji mode does not reset a character-set ECI. The default is ISO-8859-1 (ECI 3); an initial indicator for it is unnecessary. The planner accounts for each transition to another character set, including a return to 3. Assignments 3, 20 and 26 each cost 12 bits when signaled. See ISO clauses 7.3.1-7.3.7, 7.4.2-7.4.8 and 14.3, the [AIM ECI register](https://web.aimglobal.org/external/wcpages/wcecommerce/eComItemDetailsPage.aspx?Category=0&ItemID=805), and [Zint's public assignment list](https://zint.org.uk/manual/chapter/4/).

| Data mode | Count field, in bits: v1-9 / v10-26 / v27-40 | Payload |
|---|---|---|
| Numeric | 10 / 12 / 14 | Three digits take 10 bits; a final one or two take 4 or 7. |
| Alphanumeric | 9 / 11 / 13 | Two characters take 11 bits; a last odd character takes 6. |
| Byte | 8 / 16 / 16 | Eight bits per **encoded byte**, not per JavaScript string element. |
| Kanji | 8 / 10 / 12 | Thirteen bits per eligible Shift JIS double-byte character. |

Each data segment also costs four mode bits. A split can therefore lose even if it gives some characters a cheaper payload. Count-field limits apply to each segment. The optimizer considers whole Unicode scalar boundaries and the active ECI, with costs for the applicable version band. Its search is over these text encodings:

* **Latin-1 (3).** U+0000 through U+00FF have the matching byte values. Do not check these bytes by calling a browser's `TextDecoder('latin1')`: the web label selects Windows-1252; for example, byte 80 hex can become a euro sign instead of U+0080. [Unicode's ISO-8859-1 mapping](https://www.unicode.org/Public/MAPPINGS/ISO8859/8859-1.TXT) · [WHATWG label definitions](https://encoding.spec.whatwg.org/#names-and-labels)
* **UTF-8 (26).** Any Unicode scalar is representable without a byte-order mark. An emoji outside the Basic Multilingual Plane is one scalar, two JavaScript UTF-16 code units and four UTF-8 bytes. An isolated surrogate is not a Unicode scalar and cannot be losslessly encoded as UTF-8. [IETF RFC 3629, §3](https://www.ietf.org/rfc/rfc3629.html)
* **Reversible Shift JIS (20).** The planner can use either byte mode or Kanji mode with this interpretation. Halfwidth kana are single-byte characters, not 13-bit Kanji-mode values. For double bytes it uses assigned JIS X 0208 characters in rows 1-8 and 16-84, excluding eight historically conflicting byte pairs. For example, 8160 hex can mean either a wave dash or a fullwidth tilde after conversion to Unicode. Neither meaning is guessed. Vendor extensions and private-use characters are not made eligible merely because a browser decodes them. The Shift JIS route also avoids single-byte 5C/7E and the 1A/1C/7F controls; other permitted encodings can carry those characters unchanged. Double-byte lookup uses the host's Shift_JIS decoder, with repertoire restrictions; if that decoder is missing when a lookup is needed, explicitly select `encodings: ['latin1', 'utf8']` to search without it. No alternate optimum is silently substituted. [Japanese Standards Association working group's mapping comparison, Appendix C](https://www.w3.org/TR/2000/NOTE-japanese-xml-20000414/) · [WHATWG Shift_JIS](https://encoding.spec.whatwg.org/#shift_jis)

**Why not compact arbitrary bytes as Kanji?** ISO clauses 7.3.6 and 7.4.3.1 permit eligible byte pairs to be packed in Kanji mode even if their text interpretation is not Japanese. A raw-byte/ECI reader can undo this. A reader that instead treats the segment itself as a command to decode Japanese can display unrelated characters. ExactQR's automatic text planner uses Kanji compaction only for an actual two-byte Shift JIS scalar under ECI 20. It never pairs unrelated bytes across characters. Thus the optimum is not over every ISO-permitted packing, every registered ECI or every vendor mapping. [BWIPP maintainer's explanation](https://github.com/bwipp/postscriptbarcode/discussions/267) · [Zint's multibyte compatibility warning](https://zint.org.uk/manual/chapter/4/)

For a manual segment test, the two characters `点茗` illustrate both QR Kanji ranges: their 13-bit values are 0D9F and 1AAA hex (ISO §7.4.7). To encode that text for ECI-aware interchange, supply ECI 20 before the Kanji segment. The manual API writes the segments you specify; a byte segment's optional encoding label is metadata, not an ECI instruction. The automatic text API handles these transitions for you.

The explicit UTF-8-without-ECI compatibility policy (`utf8WithoutEci: true`) assumes the receiver will interpret byte data as UTF-8. It avoids Shift JIS and Kanji; it is not the standard default interpretation. Older readers may ignore ECI, reject a symbol containing ECI, or guess an untagged encoding. Test the actual receiver when non-ASCII text is important. For binary payloads, compare returned bytes rather than the phone's text preview.

**A one-bit capacity trap:** the [version 40-L table](https://www.qrcode.com/en/about/versionPage/versionPage31_40.html) lists 1,817 Kanji characters and 23,648 data bits. Its character limit assumes no explicit ECI. For a symbol consisting only of one eligible repeated double-byte character, the interoperable text route costs `12 (ECI) + 4 (mode) + 12 (count) + 13 × n`. At 1,817 that is 23,649 bits, one too many. **1,816** fit. This is a distinction between the capacity of the compaction mode and the capacity of a particular self-describing text stream.

## From bitstream to printed symbol

ISO clauses 7.4.10-7.7 cover finishing the data, generating parity for each Reed-Solomon block, interleaving and placement. If room remains, the terminator takes up to four bits. The encoder then fills the current byte with zeros and alternates pad bytes EC and 11 hex as needed. The stream of data and parity codewords goes into the reserved layout, most significant bit first, in alternating two-column sweeps. Remainder modules are not extra payload. Formats and versions have their own protected fields (clauses 7.9-7.10; Annexes C and D). Explicit version fields start at version 7.

Alignment positions are version-specific (Annex E), not equally spaced by rounding. Version 1 has none. Version 7 uses centers from 6, 22 and 38 on both axes except the three occupied finder corners. Version 32 uses 6, 34, 60, 86, 112 and 138. L, M, Q and H trade data capacity for error correction. The familiar 7%, 15%, 25% and 30% figures concern **codeword recovery**, not a safe fraction of the printed area to cover. Keep the finders and quiet zone clear. [DENSO WAVE: error correction](https://www.qrcode.com/en/about/error_correction.html)

## Why two encoders can choose different masks

The data mask changes eligible data, parity and remainder modules, not the finder, timing, alignment, format or version fields. Automatic selection here scores all eight **completed candidate matrices**, including each candidate's actual format bits. It selects the lowest score; on a tie, the lower mask number wins. ISO clause 7.8.3.1, Table 11 gives the four penalty types. The following details pin the interpretation used in this implementation:

1. A horizontal or vertical run of length `r ≥ 5` costs `r − 2` once. Each overlapping solid 2 × 2 square costs 3.
2. Scan both axes for the dark-light-dark-light-dark run lengths `u, u, 3u, u, u`, where `u` is a positive integer. Require light space of at least `4u` at one end and at least `u` at the other. Count 40 for each qualifying orientation; both ends can qualify. For this test only, the exterior is treated as open light space.
3. Use only actual symbol modules for the dark fraction. The inclusive 45%-55% band costs zero; each next five-percentage-point band outward adds 10.

The specification's table and note have prompted different edge and run interpretations. Matching another implementation's **forced mask** tests the placement and format fields independently of its automatic scoring. For example, the informative worked example in [ISO/IEC 18004:2015, Annex I.2](https://www.iso.org/standard/62021.html) illustrates `01234567`, version 1-M, with mask 2. With the policy above the automatic winner for those same numeric segments is mask 0 (1,057 points vs. 1,117 for mask 2). Reproducing the illustration is a fixed-mask test; it is not a test of a universal tie-break or boundary interpretation. [Discussion of the scoring ambiguity](https://github.com/fukuchi/libqrencode/issues/220)

For the mixed version 4-Q example above, a separate scorer evaluated all eight fixed-mask matrices from qrcodegen 1.8.0. Scores, in mask order 0-7, were **1519, 1501, 1644, 1543, 1520, 1529, 1510, 1624**. Mask 1 wins. Its 33 × 33 matrix hashes to `42752ee74fef39b738c942e4c50840d5e95789f95f19f76577ba39ab54548756` (SHA-256 of one byte per module, 0x00 light / 0x01 dark, rows top to bottom, no quiet zone). See [verification](verification.md) for the project's test evidence.
