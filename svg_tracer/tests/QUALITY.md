# Contour and paint quality study

Use these studies to explain specific tracing decisions and reproduce the remaining geometric diagnostics. Passing a finite fixture set is evidence for those controls, not a guarantee for arbitrary artwork.

## Sources and measurement

Analytic fixtures keep source geometry and paint ownership independent of the traced SVG. Compare both contour directions, side bow and offset, immediate segment turns, shared endpoints, paint widths, connected regions, holes, fallback use, and topology. Whole-image pixel error, paint counts, and region counts are useful diagnostics but do not establish that a contour or paint is semantically correct.

The raster stress inputs are [generated-quality-sheet.png](fixtures/generated-quality-sheet.png), [generated-mechanical.png](fixtures/generated-mechanical.png), [generated-night.png](fixtures/generated-night.png), and [generated-transparent.png](fixtures/generated-transparent.png). They were created without reference images. They are not vector ground truth: raster shading, antialiasing, and color variation remain despite flat-fill requests, and the transparent source retains alpha.

Run the supplied-image diagnostic with an unused output path:

```sh
bun tests/quality-study.js --input tests/fixtures/generated-quality-sheet.png --out .quality-work/generated-sheet.json
```

This runner decodes the full source, traces at a bounded working size, exports at the source dimensions, and measures premultiplied RGBA error. Its resize, codec, paint, and contour effects can be entangled; an opaque source is required for meaningful JPEG comparisons. Use authored-source studies for geometric claims. Reports are revision-specific and include the core and browser identity; compare those identifiers before interpreting changed measurements.

## Full-image reconstruction

An earlier paired Skia diagnostic found that joint fitting restored straight coverage across the six measured side interiors at 2000 working pixels, with no gaps, a selected D tangent jump under 0.004 radians, and no exact or whole-chain sample fallback. The 1024-pixel Skia controls still failed. These measurements cover selected side interiors and a local join, so run the Chromium controls on the complete uncropped image to check the maintained acceptance gates. Cropping changes the background available to palette discovery.

Run these commands from `svg_tracer/` to capture and replay the complete Chromium working rasters.

```sh
bun tests/capture-sharp-raster.mjs
bun tests/verify-sharp-raster.cjs .quality-work/sharp-chromium
bun test tests/sharp-geometric.browser.test.js
```

Replay checks the captured pixels independently of the browser. The browser test checks Chromium rendering and resizing. See the [README](../README.md#development-and-verification) for runtime prerequisites and the combined regression runner.

The exterior measurement in [helpers/sharp-geometric.cjs](helpers/sharp-geometric.cjs) associates fitted curvature with the enclosing source ring and its ordered visits through the D window. Closed chains may choose different seams, but their window entrances and exits must have one consistent cyclic alignment. All passages used to establish that alignment receive endpoint, monotone vertex-reachability and bidirectional chord-distance checks. A nearby ring, inward notch or duplicate traversal cannot supply curve credit merely by passing through the same window. Collinear cubic commands also earn no curved length. Short straight bridges remain eligible when their joins and source support satisfy the same checks.

`exteriorJoinTurnSum` sums discontinuities at actual command joins, including graph-chain joins, under the existing 0.08-radian ceiling. This detects many individually small facet turns without penalizing smooth turning within a primitive. The reverse-distance certificate uses convexity and a Lipschitz bound, with at most eight subdivisions per chord and a 0.02-pixel allowance reserved for flattening. Inconclusive certification fails the gate. Ordered vertex reachability is a necessary correspondence check, not a full continuous Fréchet-distance proof; finite bisection may conservatively reject an exact boundary contact. The focused tests include unrelated and partial decoys, notch swaps, independent seams, winding reversal, balanced passage changes, retracing and a supported tangent-connected line. These are local geometric controls, not whole-artwork reconstruction claims.

## Polygon and junction evidence

The polygon controls compare independent analytic shapes with fitted output. [polygon-contours.test.js](polygon-contours.test.js) covers sharp and rounded regular hexagons at several radii, rotations, fractional placements, binary samples, and square-pixel coverage. It measures side bow and offset separately from vertex and contour distance. [polygon-guides.test.js](polygon-guides.test.js) covers a rectangle joined to a semicircle, a split paint interface, immediate tangents at both exterior graph endpoints, and genuine triangular-cap corners. It measures each immediate turn, including short segments near a junction, instead of averaging across the junction.

Polygon proposals also need local turning evidence: the input contour turn near a proposed vertex must be at least half the fitted vertex turn. This rejects a many-sided polygon that approximates a smooth D while preserving analytic sharp and rounded controls. At a supported interior junction, partitioning may use a nearby fitted vertex only when the already eligible proposal has candidate-relative support from both incident open chains, the remaining interior guide corners agree with the existing corner detector, and all original distance, frame, displacement, fitting-budget, and locked-node checks pass. The shared vertex is then used by all incident chains. The adjustment is limited to interior three-edge junctions with sufficient chain support; it does not change palette discovery or topology rules.

Candidate-relative support matters because lattice-relative support can bias a split-D corner and leave a short connector aligned to the paint interface rather than the exterior cap. In the triangular-cap control, the lattice-relative proposal produced a 120.128-degree exterior turn; candidate-relative support produced turns of 45.341 and 45.188 degrees, with no repair pass or fallback. Unrestricted nearby-vertex snapping is rejected: smooth-bend controls then acquire 53.10-53.13-degree cusps. The retained support estimate spans up to nine pixels, so these tests do not prove that every adjusted endpoint is a true source corner.

The smooth-junction controls preserve genuine shallow corners and coherent smooth turns while limiting refits to an eight-pixel terminal neighborhood. Shared-node displacement stays within every incident branch's existing fitting budget, original source samples remain immutable, and remote returns of looping contours cannot select the local source window. These controls are finite and should remain alongside any future junction or polygon change.

## Rejected experiments

- Unrestricted polygon snapping and near-junction line preferences were rejected after analytic smooth bends developed cusps of roughly 48-53 degrees; the retained counterexamples are in [campaign-smooth-junction.test.js](campaign-smooth-junction.test.js). Keep the conservative corner guard and run this suite when changing endpoint or partition support.
- A local RGB-profile reconstruction improved an outer contour but worsened an independently authored shade termination from 0.188118 to 0.284892 pixels. The source-profile holdout in [source-profile-holdouts.test.cjs](source-profile-holdouts.test.cjs) protects the shade cut, outer contour, width, palette, connected regions, and shared endpoints.
- An isolated total-least-squares antialiased straight-support candidate with fixed graph endpoints did not resolve the 2000-pixel Auto case: only one long hole side remained straight, while its segment count increased from 20 to 23. This rejects that candidate as a sufficient repair; it does not rule out source-supported line fitting combined with shared-junction reconstruction.
- Broader node merging and corner editing improved aggregate pixel scores while hiding local outline damage. A stricter merge-only study removed 18 segments but added handles and 222 SVG bytes; exact-line and joint-deletion searches saved only 28 and 50 bytes. These bounded gains did not justify the search cost or complexity. Retain ordinary cubic coalescing rather than a separate image-score optimizer.
- Lower paint-separation thresholds, distinct-color seeding, and unconditional coherent-run weighting recovered selected weak paints but fragmented JPEG or transparency controls. Exact repetition and directional support also occur in codec and correlated-color plateaus. Do not relax admission gates from a few recovered accents; use the paint adversary and independent noisy/blank controls together.
- Strict flat-core admission reduced JPEG fragmentation but erased genuine jittered accents. Source-gradient promotion and recoloring invented shades or lost real accents. An exact-source support model also lost reserved JPEG accents and fragmented correlated blanks. Better global error or fewer regions cannot justify these losses.
- Circle-based tangent estimation did not resolve binary-cap waviness. Wider shallow-corner line preferences created false cusps on smooth controls; imposing a common tangent avoided the cusp but worsened local contour fidelity. Retain the binary-terminal and concentrated smooth-bend controls together when changing corner or tangent inference.

## Remaining diagnostics

The following are bounded unresolved cases recorded by the studies, not fresh failures established for every subsequent revision. Reproduce them against the candidate core before attributing a new failure or changing a gate.

**Weak paints and compression.** Palette admission, explicit-count allocation, label ownership, and final geometry can fail separately. Named targets such as `touching-tjunctions`, `thin-outline-mixed-accent`, and `noisyMidpointAccent` include missing low-contrast paints, off-mixture hairlines, and jittered small accents. `campaign-paint-adversary.js` and `campaign-paints.js` retain independent controls. A palette center's presence alone does not establish that its intended region survived; check source-supported ownership and contour probes as well.

**Caps and narrow openings.** `bent-contours.test.js` and `campaign-contour-study.js` retain unsupported binary caps, shallow near-junction corners, and tapered openings. In `spiral-gap1.3-limit`, the end's narrow source cross-sections disappear at the ownership cutoff before fitting despite subthreshold RGB evidence. Tighter curve fitting cannot recover that passage by itself. Any coverage-based reconstruction must independently test passage connectivity and intentionally disconnected paints.

**Dark boundaries and alpha.** The dark-boundary studies distinguish wrong source-paint assignment and early separator closure from later fit displacement. A generated fallback can originate in a real near-black tonal strip, a partial-alpha pixel below the ownership cutoff, or a short fringe; clean controls do not reproduce every correlated generated artifact. A long unmatched transect crossing can also be a correspondence error rather than a large normal contour error. Diagnose source coverage, ownership, and local correspondence before changing fitting or palette rules.

**Reserved artwork.** `campaign-study.js` rounds `validation3` and `validation4` retain shallow-fan, tiny-paint, JPEG-accent, and transparent-hairline failures. Some explicit hairline cases preserve probes but still require exact fallback. Separate missing palette centers from mismatched palette correspondence and local ownership damage. Reserve new authored shapes before tuning another admission model rather than treating these already inspected cases as independent validation.

Useful diagnostic commands, from `svg_tracer/`, are:

```sh
bun tests/campaign-contour-study.js --out .quality-work/contour-limits.json
bun tests/quality-study.js --input tests/fixtures/generated-quality-sheet.png --jpeg-quality 0.6 --noise 10,20,40 --out .quality-work/heavy-jpeg.json
bun tests/campaign-study.js --round validation3 --out .quality-work/validation3-limits.json
bun tests/campaign-study.js --round validation4 --out .quality-work/validation4-limits.json
```

Choose unused output paths. JPEG recompression happens before working-size reduction, so its image-wide error includes codec and resampling damage. Keep only outputs needed for an identified unresolved question after checking the conclusions.
