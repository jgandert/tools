# Sharp polygons with real thin shades

## Scope and decision

Palette recovery, paint assignment, and contour geometry are separate acceptance requirements. A straighter two-paint hole cannot establish faithful recovery of a source with three authored paints. The analytic controls require the exact palette and connected 1.5- and 3-pixel shade bands, with and without a separate swatch. Existing fitting budgets, corner evidence, and topology checks remain in force.

The analytic matrix exercises 108 cases. The 72 Auto and explicit-three cases must retain the exact palette, expected components, and both boundaries across 3,600 sampled width profiles. The 0.35-pixel width gate and the ban on exact and whole-chain sample fallback protect both the recovered paint and its geometry. Full-image Chromium geometry is checked separately using the [capture and replay procedure](QUALITY.md#full-image-reconstruction).

## Reproduce

Run from the repository root with Bun and Node; the browser suite additionally needs Playwright and Chromium:

```sh
bun test svg_tracer/tests/shaded-polygons.test.js
bun test svg_tracer/tests/thin-shade-recovery.test.js svg_tracer/tests/thin-shade-holdouts.test.js
bun test svg_tracer/tests/junction-source-support.test.js
node svg_tracer/tests/shared-chain-continuity.test.cjs
node svg_tracer/tests/source-profile-holdouts.test.cjs
bun svg_tracer/tests/shaded-polygons-study.js
bun test svg_tracer/tests/sharp-geometric.browser.test.js svg_tracer/tests/polygon-guides.test.js svg_tracer/tests/campaign-smooth-junction.test.js
```

The study prints a bounded summary of 108 deterministic traces using public debug output. Regenerate individual cases with `measureShadedHexagon` in `shaded-polygons.js`. The [README](../README.md#development-and-verification) describes Chromium capture and replay; use the complete uncropped source and retain the 1024 Auto, 2000 Auto/two-paint, curved-D, genuine-shade, shared-endpoint, corner, fidelity, and topology gates.

## Independent source geometry and measurements

The source is an opaque white regular hexagon of circumradius 48 working pixels inside a blue field, with center offset (0.23, -0.17). The blue paint is RGB (37, 116, 201); its lighter shade is (74, 145, 218). With apothem `a = 48*cos(pi/6)` and six outward normals `n_i`, the hole is `max(n_i dot p) <= a`. The shade is the mitered band `0 < max(n_i dot p) - a <= width`, restricted to `p.x >= 24 + junction`. Thus its normal width along a retained side is exactly `width`, independently of the tracer. The two shade-to-hole junctions lie on the hexagon at that vertical cut. Offsets -3, 0, and 3 place them before a vertex, at the vertex, and on the next side, respectively. Rotations 0, 0.49, and 1.13 vary the lattice alignment without changing the analytic geometry.

Each opaque RGB pixel averages independent 4x4 subpixel paint-containment samples. The source has no smoothing, compression, gradients, or hidden layers. A separate optional 12-by-12 shade swatch at image coordinates [2, 14) on both axes supplies a flat shade interior without touching the hole or band. Varying this swatch is a palette-evidence intervention, not a claim that geometry should be independent of the rest of an image. The matrix varies its presence, shade widths 1.5 and 3, the three rotations, the three cut positions, and requested colors Auto, 2, and 3.

The selected face comes from the hexagon center through `componentIds`; its actual loop supplies every hole chain. Contour error measures both analytic-to-output and output-to-analytic distance, sampling segments at intervals no larger than 0.5 pixels. The output uses the core's debug polyline with its 0.0125-pixel flattening bound. These are sampled distances rather than an exact Hausdorff proof. Twenty-five normal rays per side cover its middle 60%. Their intersections measure side offset and bow; rays on the two shaded slants also measure the difference between hole and shade/body intersections. There are 50 width profiles per case. Missing intersections are counted separately rather than treated as zero error. These profiles do not cover corner miters, band ends, or every point in the band.

## Why palette checks are insufficient

The no-swatch controls contain repeated exact shade pixels whose color is close to a mixture of the broad paints. Generic palette discovery can miss that shade; even a correct palette can split a connected thin band during mixture decoding. Independent exact colors, connected components, and width profiles are therefore all required. Every trace can pass topology validation without faithfully recovering the shade or straight sides.

A diagnostic with a known correct palette also isolates a shared-endpoint obstruction: a fixed lattice endpoint can lie 0.570 pixels from the analytic hexagon despite a 0.25-pixel thin-chain budget, while trimmed interior samples are within 0.125 pixels. Whole-loop polygon recognition does not establish that its partition satisfies each protected chain's budget. Moving endpoints alone also cannot establish valid interior geometry.

## Source-coverage reconstruction

The accepted stronger model requires a completely opaque source whose distinct RGB observations fit one well-conditioned three-paint coverage triangle with total squared RGB residual at most 0.750001. Independent channel rounding obeys this aggregate bound, but some admitted observations have no mixture that rounds to all three channels; the aggregate bound alone cannot provide a per-channel rounding witness. Repeated candidate paints, flat patches, and coherent isolated runs protect additional real paints and tiny marks before the model replaces ordinary spatial inference. Accepted assignments use greatest fitted coverage and retain boundary mixture evidence. Explicit two-paint requests, disabled detail protection, transparency, incompatible additional paints, or observations that fail the bounded residual screen retain ordinary inference. A positive noise setting does not itself disable the model. These observations cannot establish hidden object identity or recover an unobserved paint.

The 108-case regression requires exact palettes, expected connected components, a closed shared hole, all 50 width profiles per content-preserving case, width error below 0.35 pixels, and zero exact or whole-chain sample fallback. Independent 8-by-8-sampled oblique rectangles vary hues, paint roles, rotations, placement, and noise. Negative controls preserve intentional gaps, extra paints, small accents, isolated one-pixel marks, collinear palettes, and partial-alpha cutoff behavior.

## Shared geometry constraints

The lattice graph determines topology. At eligible three-face junctions, independently supported interfaces may constrain a common subpixel endpoint. Nonparallel supports identify their intersection; nearly opposite supports constrain only normal displacement. A branch without straight support retains its curved source evidence. Every incident branch must satisfy its own fidelity budget, and unsupported rays, a nearby fourth face, or inconsistent paint wedges reject reconstruction.

Assembled proposals must preserve original samples, shared endpoint identity, tangent continuity, and each span's budget. Testing isolated lines and curves is insufficient: endpoint projection can move their assembled joins outside the original budget. Check segment continuity before flattening, since flattening can conceal a small gap that makes adjacent paints serialize different boundaries. The shared-chain continuity controls exercise both serialized directions and an enclosed one-pixel hole.

The independent `source-profile-holdouts.test.cjs` control protects a shallow-parabolic outer contour, a curved shade termination, and shade width. A rejected RGB-profile prototype improved the outer contour but moved the cut to 0.284892 pixels, beyond its unchanged 0.25-pixel bound; the retained comparison measured 0.188118. Consistent channel crossings and spatially held-out samples can share the same biased paint normalization. Measure the cut and width independently rather than treating their agreement as source truth.

The short curved-shade, shallow-junction, bounded-node, and terminal-splice controls supplement this matrix with local shared-node and tangent checks. Rejected approaches and their counterexamples are summarized in the [quality study](QUALITY.md).
