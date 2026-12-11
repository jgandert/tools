# Authored 16-bit PNG color controls

`profiled-srgb-16.png` and `profiled-p3-16.png` are original procedural fixtures created for the decoder audit. Each image is 56 by 8 pixels and contains seven adjacent 8-pixel squares. The input samples are these straight-alpha sRGB values:

| Square, from left | Red | Green | Blue | Alpha |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 240 | 30 | 20 | 255 |
| 2 | 20 | 230 | 30 | 255 |
| 3 | 30 | 40 | 230 | 255 |
| 4 | 200 | 100 | 20 | 255 |
| 5 | 40 | 100 | 180 | 255 |
| 6 | 120 | 90 | 160 | 255 |
| 7 | 200 | 100 | 20 | 96 |

The fixtures were encoded using Sharp 0.35.5 with `toColourspace('rgb16').withIccProfile(profile).png()`, once for `srgb` and once for `p3`. The explicit output-profile operation performs the encoding conversion. The embedded profile descriptors are `sRGB` and `sP3C`; both identify their profile data as CC0. No reference artwork was used.

| File | SHA-256 |
| --- | --- |
| `profiled-srgb-16.png` | `5fbeef8994db3ab62fa60043a33d89367618c818cc506fef8fa4ce57ba97e5fd` |
| `profiled-p3-16.png` | `f0cfde86fb09ffb6384806955cf98ea31cc0467017af5b24592aa713187773f3` |

The ordinary 0.35.5 decoding pipeline failed to convert the intermediate Display P3 values to sRGB before reducing channel depth. Across the authored paints, its maximum channel error was 86 on a 0-255 scale. Sharp 0.35.6 reduced that error to four. An independent audit decoded the PNG samples directly and used separate LittleCMS transforms to check the profile conversion. The native probes also checked the seventh square's alpha. The maintained CLI regression checks both original dimensions and all six distinct opaque paint colors with a six-level channel allowance for the quantized ICC round trip. It fails on the earlier decoder.

[Sharp 0.35.6 release notes](https://sharp.pixelplumbing.com/changelog/v0.35.6/) and the [upstream correction](https://github.com/lovell/sharp/pull/4652) describe the decoder change. These two small fixtures establish the measured profile conversion, not general colorimetric accuracy for every input profile.
