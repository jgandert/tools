# Floor Plan Optimizer

Floor-plan generator with two selectable algorithms. Simulated annealing is the default and produces rectangular rooms. `algo grid` explicitly selects constructive coarse-to-fine grid search with multipart grid geometry.

## DSL Specification

Optional positive parameters like `weight=1.5` can be appended to rules. For advisory raw weight `N`, SA first computes target `N <= 1 ? N : min(1 + log2(N), 25)`, then uses effective weight `1 + (target - 1) * min(initial_t / T / 100, 1)` during annealing. At `T=initial_t`, only 1% of target's offset from 1 applies; full target arrives at `T <= initial_t / 100`. For example, raw `weight=5` has compressed target `3.322`, starts at effective `1.023`, and final per-rule scores use `3.322`. SA `required` rules instead use `N * 50` and bypass compression and temperature ramp because hard-rule satisfaction is selected separately.

### 1. Global Settings

| Syntax                                                                     | Description                                                                                                                                                                                                                                |
|----------------------------------------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `algo grid`<br>`algo sa`                                                   | Selects optimizer. `sa` is the default when omitted. Use `algo grid` explicitly for multipart grid geometry. `algo` is root-only; even repeating it inside an `inside` block is an error.                                                                             |
| `canvas 500 500`<br>`canvas 500x500`<br>`canvas 500x500 flexible` | Strict SA overflow is stretched to fit the canvas. `flexible` lets SA compare uncompressed and fitted overflowing candidates. `canvas` is root-only; children use their delivered parent geometry. Grid ignores canvas and warns because its outline comes from relative room areas. |
| `ratio_max 3:1` | Global advisory aspect-ratio limit for room shape scoring. Delivered rooms can exceed it. |
| `side_min 10`<br>`side_min 10 flexible` | SA uses the non-flexible minimum as a soft shape penalty; an explicit per-room minimum takes precedence. Grid treats `side_min` as advisory. |
| `area_min 100` | Advisory minimum occupied room area in cm². Both solvers price a shortfall; a room can still finish below its floor. |
| `side_max 50` | Advisory maximum on each room side in cm. Grid measures the region's bounding box. Both solvers price an excess. |
| `cwl 100`<br>`cwc 2`                                                       | Sets default connected wall length (`cwl`) and minimum connected wall count (`cwc`). Grid supports `cwl` and warns that `cwc` is ignored.                                                                                                  |
| `shapes rect`<br>`shapes free`<br>`shape rect required` | *Grid optimizer only.* `rect` requests best-effort rectangles for ordinary rooms; `free` allows polyominoes. Hallway hubs default to free-form. `shape rect required` makes the inherited rectangular shape a hard requirement. Per room, use `shape=rect:required`. |

Numeric settings use complete decimal or exponent tokens, such as `12.5`, `.5`, or `1e3`. Values must be finite and representable. Areas, dimensions, ratios, `side_max`, `k`, `iter`, `initial_t`, and `min_t` are positive; fractional positive `k` and `iter` are allowed. `area_min`, `side_min`, and `cwl` may be zero. `cwc` is a nonnegative integer, and `seed` is an integer, including zero or a negative value. Integer settings reject literals that would silently round to a different integer. `cooling_rate` lies strictly between zero and one. `flexible` is available only on `canvas` and global `side_min`. Extra operands and unsupported flags are errors.

### 2. Rooms & Variables

| Syntax                                     | Description                                                                                                  |
|--------------------------------------------|--------------------------------------------------------------------------------------------------------------|
| `room A`                                   | Declare a room named `A`.                                                                                    |
| `room A area=200`<br>`room A area=10x20`   | Set target area or target dimensions for the room.                                                           |
| `room A side_min=5`                       | Override the global advisory minimum side for this room.                                                     |
| `room A area_min=50`                      | Override the scope's advisory area floor. An explicit zero disables the floor for this room.                  |
| `room A ratio=3:2`                         | Target aspect ratio for the room.                                                                            |
| `room A ratio_max=2:1`                     | Override global maximum aspect ratio for this room.                                                          |
| `room A shape=rect`<br>`room A shape=free`<br>`room A shape=rect:required` | *Grid optimizer only.* Replaces inherited mode and strength. `shape=rect` is advisory even under a required global rectangle setting. |
| `group = [A, B]`                           | Define a variable containing multiple rooms for rule expansion. Lists may reference other groups: `[g1, C]`. |
| `group = g1 + g2 + [A]`                    | Concatenate groups and/or lists (duplicates removed).                                                        |

Rooms and groups share a local namespace: declaring one over the other in the same scope is an error. A local room or group takes precedence over the same name in the enclosing scope. A room may be updated by another `room` declaration, preserving its rules and unrelated attributes. A scalar area update replaces earlier explicit width/height values; a shape update replaces both the mode and its required strength. A group can be redefined for subsequent statements; use `[]` for an explicit empty group.

In SA, an explicit room `side_min` retains its own value when the global minimum is flexible. Without that room override, a flexible global minimum adds no room minimum-side price. Grid uses the numeric global or local minimum as an advisory interest, including when the global setting is marked flexible.

Area floors and side caps inherit through child scopes, including partially specified programmatic configurations. A parent's room-specific area floor applies to its own footprint; its children inherit the enclosing scope's defaults unless they override them. Grid measures a subdivided parent from the union of its children and charges it once. These preferences contribute to geometry scoring without adding required-rule failures or changing an authored target area.

### 3. Rules & Constraints

Rules describe spatial preferences; the bare `required` flag requests a hard verdict for supported rules. Append `weight=1.5` to a rule or `cwl=50` to `connect`. SA uses the [weight formula above](#dsl-specification). Grid uses authored weights capped at 5 in its advisory objective, without the SA temperature ramp.

| Syntax                                                                            | Description                                                                                                                                                      |
|-----------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `A close B`                                                                       | Minimize distance between rooms.                                                                                                                                 |
| `A far B`                                                                         | Maximize distance between rooms.                                                                                                                                 |
| `A connect B`                                                                     | Prefer shared-wall contact. Append `cwl=50` to set its minimum length, and `required` to make the supported connection a hard rule.                                                                         |
| `A [rule] any [B, C]`<br>`A [rule] any list`                                      | The `any` modifier creates an **OR** condition. The rule is satisfied if it holds for *at least one* room in the list. Works with `connect`, `close`, and `far`. |
| `A [rule] [all but B]`<br>`A [rule] [all but B, C]`<br>`A [rule] [all but group]` | Expands to every declared room except those listed. Works as subject too: `[all but A] [rule] B`. Exclusion is comma-separated rooms and/or group names.         |
| `A at north`                                                                      | Prefer contact with the named layout wall. A verdict checks **every** listed direction. When two or more directions are listed, SA pricing also prefers the first on the longer side.                             |
| `A at edge`                                                                       | Prefer contact with any layout edge.                                                                                                                                    |
| `A not at north`<br>`A not at edge`<br>`A enclosed`                               | Penalize touching the specified layout bound.                                                                                                                    |

SA treats a wall clearance below 0.1 as contact and a clearance above 0.1 as separation. Exactly 0.1 satisfies neither test. When SA infers a delivered boundary frame, its east and south walls are the farthest room endpoints on their axes, measured from the represented origins and dimensions. Child boundary rules instead use the physical immediate-parent walls, as described below. A room can satisfy an avoidance rule and still incur a penalty when its clearance falls inside the `side_min` buffer.

Use the bare `required` flag to request a hard rule; forms such as `required=false`, missing operands, and trailing bare words are errors. The parser downgrades required cross-boundary `close` and `far` to advisory and warns; grid subsequently omits these unsupported relations with a warning. Lists can expand named groups in place. Explicit target lists retain their order and repetitions. An `any` subject or target must contain at least one room. An empty universal subject still receives syntax and operand validation. An `all but` expression requires a named exclusion, which may itself be an empty group.

### 4. Inside Blocks

Both algorithms resolve nested `inside` blocks recursively. SA child `at`, `not at`, and `enclosed` rules refer to the physical walls of the immediate parent rectangle, even when its children occupy less space. Wall penalties use that parent frame; compactness, room-to-room prices, and far-distance diagnostics keep the delivered child layout dimensions. SA projects visible outer rectangles into each child scope as fixed phantoms and scores cross-boundary `connect` against their real shared-wall spans. The nearest declaration owns a name, including when the containing room cannot itself serve as an exterior neighbor. An unreachable exterior rectangle remains an unsatisfied physical connection. A caller-supplied point without rectangle dimensions retains the directional approximation.

Matching parent connections retain conservative, target-specific individual width bounds for required children. Subject alternatives use their least demanding possible witness; target alternatives can use different exterior walls. The bounds do not add a minimum to the parent's perpendicular side. The existing position tolerance can let very thin children claim overlapping contact spans, so aggregate child widths are construction guidance rather than hard parent requirements. Inferred parent widths also account for actual overlap precision lost between global and child-local coordinates; authored parent widths and child requirements remain unchanged. At very large coordinates, contact tests measure gaps and overlaps from the original room origins and extents, so rounded endpoints cannot invent a shared wall or inflate its length. Ordinary authored-width arithmetic stays unchanged. The inferred-width correction uses the same original endpoints and cannot gain extra frontage by moving the coordinate origin.

When at least two children share a target or target alternative also declared by the parent, an advisory broad-face preference helps construction. Among parent attempts with equal authored hard outcomes, search prefers adequate estimated aggregate wall capacity before considering geometry and cost. An inadequate estimate keeps the normal retry budget open; it does not add a hard violation or increase the configured maximum attempts. The normal natural-success lookahead starts after a sufficiently fronted, unrepaired success. This can require more sampled attempts than an early parent-only success. Guided attempt results retain `parentFrontageShortfall` so ordered replay uses the same choice and stopping policy. A child's explicit `side_min`, including zero, precedes an inherited minimum; a flexible inherited minimum adds no physical connection width. Grid constructs child regions inside the delivered parent region. Its cross-boundary `connect` resolves a visible room in the immediate containing scope and measures a physical straight shared wall.

The following exterior-distance preferences are supported by SA; grid ignores them with warnings.

```
inside suite {
  room bed area=80000
  bed close kitchen       # kitchen is an outer room
  bed far loud            # loud is an outer room
  bed close any meal      # meal is an outer group
}
```

Blocks may put their opening brace on the header line or the next non-comment line. Braces may share a line with a statement, as in `inside suite { room bed }`; place successive statements on separate lines. Each room can have one `inside` block. Duplicate blocks, missing braces, and trailing invalid text produce errors with the original physical line numbers. Both `#` and `//` start end-of-line comments, including inside a block.

Child blocks can use their containing scope's rooms, groups, and inherited settings even when those declarations follow the block. Rules within one scope still use the group bindings and room declarations available when the rule is read.

In the parsed result, `insideBlocks[id]` and the corresponding module's `inside` property refer to the same child scope, containing `config`, `modules`, and `insideBlocks`. Structured cloning preserves these aliases. When exporting a JSON tree, traverse `module.inside` to avoid serializing both paths. Each emitted rule owns its object and array-valued literal operands; bare named target groups share their definition-time array across rules and nested references.

### Terminal SA child frontage

SA can try a frontage stripe after the ordinary selected attempt still misses a required connection in a terminal physical child scope. Each child must have a scalar area, flexible shape, and one eligible required connection to the same set of exterior rooms. A stripe divides the fixed parent into bands along one actual exterior contact window. For each eligible face, the solver assigns the proposed child rectangles and tests their doors against that face. It fully scores only the first stripe whose selected face supplies every child a valid door. It adopts that stripe if the score is usable and every native hard rule passes. An unsuccessful scan, unusable full score, or failed final check keeps the ordinary result. The solver uses the ordinary path for scopes containing other subdivisions.

### Grid child scopes

Grid uses `area=WxH` only for its area product and warns that the requested sides are ignored. At the root, each room without an area receives 7% of the measured-area sum. If every area is omitted, rooms share the full grid equally. Positive finite areas, including values whose total exceeds the numeric range, are scaled before calculating cell lengths; invalid direct-input areas return an error before search. Repeated relational targets represent one relationship, and `not at edge` excludes every canvas wall regardless of the position of `edge` in its direction list.

Within a grid `inside` scope, an unspecified child receives a relative weight equal to the measured child-area sum divided by the total child count. All unspecified children share equally when no area is measured. An empty or settings-only block keeps its parent region. A subdivision publishes its children only after checking that they form a complete, connected partition with no exterior changes. If the scope cannot be built, the solver reports its name and tries the remaining seed streams; it never publishes partially assigned children. Hard-rule and hard-shape improvements take precedence over the sibling-balance preference.

Grid deliberately ignores unsupported rules instead of rejecting otherwise portable DSL. Ignored semantics produce deduplicated warnings. Typical authored cases are `any [subjects] ...`, `at`/`not_at`/`enclosed` inside an `inside` block, and cross-boundary `close`/`far`. Unsupported required rules are omitted and reported as ignored; they are never presented as satisfied.

### Feasibility warnings

`[FEASIBILITY_INSIDE_FRONTAGE]` compares the children's combined demand for one external room with the longest possible wall of their rectangular parent in SA. A child required to connect to several external rooms counts once for each. With `connect any [left, right]`, different children can reach different walls, so the rule supplies no common-wall bound. Each child's strongest demand for a given external room comes from `cwl`, non-flexible `side_min`, and the minimum side implied by explicit dimensions or by `area` with `ratio` or `ratio_max`. A rule-level `cwl=0` overrides an inherited value. A subject-`any` group contributes its cheapest demand beyond the mandatory sum. Groups may overlap, so the calculation uses only the largest of those increments. This compares requested geometry against a single-wall estimate. Delivered geometry can depart from advisory area and shape requests, and position tolerance can allow apparent contact spans to overlap; the warning is not a proof that every physical layout is infeasible.

`[FEASIBILITY_REQUIRED_AT_CONFLICT]` identifies opposing required pins that force a room to span the full scope width or height. Full-span rooms can be deliberate. This check covers every SA scope and the top-level grid scope. `[FEASIBILITY_AREA_OVERFLOW]` compares known top-level room areas with a strict SA canvas. Both frontage and area checks compare unrounded values, allowing a tolerance of 0.000001 in their respective units. Measurements normally round to tenths. Positive values below 0.05 retain up to two significant digits. Parsing preserves the requested config and modules, and optimization results carry the parser warnings.

## Files

| File                     | Role                                                                       |
|--------------------------|----------------------------------------------------------------------------|
| `parser.js`              | DSL text → the parser result described below                              |
| `sa_optimized.js`        | Simulated annealing engine, NPE layout, cost function                      |
| `grid_optimizer.js`      | Constructive grid solver, refinement, nested scopes, result adapter        |
| `grid_worker.js`         | Browser worker wrapper for cancellable grid optimization                   |
| `orchestrator.js`        | Algorithm dispatch and SA nested-plan orchestration                        |
| `index.html`             | Browser UI; also the canonical DSL source for the cache                    |
| `update_cache.js`        | Bun script — pre-computes the default layout and embeds it in `index.html` |
| `test_sa_optimized.js`   | SA integration and unit tests                                              |
| `test_grid_optimizer.js` | Grid integration and unit tests                                            |
| `test_orchestrator.js`   | Default selection, dispatch, adapter, and recursive-grid tests             |
| `test_parser.js`         | Unit tests for the DSL parser                                              |
| `run_default_dsl.js`     | Quick orchestrated smoke run for the default DSL from `index.html`         |
| `dump_layout_json.js`    | Dumps the optimized room coordinates as JSON for inspection                |
| `run_grid.js`            | Prints a grid layout for a DSL file, its winning attempt and delivered seed |

## Data flow

`parseDSL(text)` returns `{ config, modules, errors, warnings, insideBlocks }`. Each parsed child scope is shared by its parent's `module.inside` and `insideBlocks[id]` references.

```mermaid
flowchart TD
    Text["DSL text"] --> Parser["parseDSL"]
    Parser --> Dispatch["optimizeParsed"]
    Dispatch --> SA["Recursive SA rectangles"]
    Dispatch --> Grid["optimizeGrid raw state"]
    Grid --> Adapter["gridResultToLayout parts"]
```

Grid runs in a dedicated browser Worker so Stop terminates active work. Grid results contain rectangular `parts` for each active room; multiple parts faithfully render free-form hallway polyominoes. UI labels grid objective as a refinement score because it is algorithm-specific and not comparable with SA cost. SA results retain nested rectangular `inside.rooms` output and draggable shared walls.

After each SA solve, **Per-rule scores** in the results panel and browser console show canonical rule text, satisfaction, final normalized penalty, and percentage of that recursive scope's total cost. Report metadata and its visible warning state raw-to-target compression, temperature-ramp formula, `weight=5` example, and required-rule exception. Final penalties use compressed target weight, not early-anneal effective weight. An unsatisfied advisory rule also gets a **Why not?** hint: up to three larger current rule penalties from the same recursive scope that share a named room. These are penalty-magnitude correlations, not causal counterfactuals; they identify stronger overlapping score pressure but do not prove satisfying one rule would prevent satisfying another. An empty hint says no larger same-room penalty was found. A satisfied rule can retain a non-zero optimization penalty: for example,
`far` is satisfied once rooms stop sharing a wall but continues rewarding more distance. Subject-`any` expansions appear once with the minimum price among eligible alternatives. Homogeneous groups use a compact subject list. Groups whose members have different predicates list their individual clauses with `or`. If a programmatic group mixes hard and advisory members, its verdict comes from the hard statement. Derived cross-boundary guides are labeled by origin. Grid reports per-rule penalties and dominance hints as unavailable because its refinement score does not provide stable rule attribution; ignored grid semantics remain warnings.

## Key types

**Module** (selected input fields; caller-supplied curves and other supported fields are omitted from this sketch):

```js
{
  id: string,
  area?: number,          // target area (sq units)
  w?: number, h?: number, // or explicit dimensions
  areaMin?: number,
  sideMin?: number,
  ratioMax?: number,
  rules: Rule[],
  inside?: { config, modules, insideBlocks } // shared parsed child scope
}
```

**Config** (DSL globals + algorithm settings):

```js
{
  algo,                    // "sa" (default) or "grid"
  canvasW, canvasH,        // SA bounding box; ignored by grid
  canvasFlexible,          // soft vs. hard canvas enforcement
  ratioMax, sideMin, sideMax, areaMin, cwl, cwc,
  seed,                    // integral PRNG seed; SA default = 0xDEADBEEF
  iter,                    // moves-per-temperature multiplier
  k,                       // annealing effort scale used in moves per temperature
  cooling_rate, initial_t, min_t,
  restarts, requiredMaxRetries // direct SA API controls; nonnegative integers
}
```

**Layout room** (SA output):

```js
{ id, x, y, w, h, centerX, centerY }
```

**Rule report** (public result envelope):

```js
{
  availability: "available",             // "unavailable" for grid
  metric: "sa-normalized-delivered-cost",
  percentBasis: "scope-total-cost",
  weightSemantics: {
    mode: "compressed-target-temperature-ramp",
    compressedTargetFormula, annealingEffectiveFormula,
    initialOffsetFraction, fullTargetTemperatureFraction,
    finalReportUses, requiredWeightFormula, requiredBypasses,
    example: { rawWeight, compressedTargetWeight, initialEffectiveWeight }
  },
  dominanceHintBasis: "shared-room-current-penalty-magnitude-correlation",
  dominanceHintLimit: 3,
  scopes: [{
    path: "top / suite",
    totalCost,
    topologicalPenalty,
    reportedPenalty,
    unreportedTopologicalPenalty,
    rules: [{
      id, text, subjects, participants, type, required, satisfied, penalty, percentOfTotal, origin,
      members?: [{ id, subject, text }],
      farPenaltyDecomposition?: {
        mode: "required-inverse-distance-floor",
        penaltyFormula, aggregation, distanceBasis, boundedSubjectAssumption,
        requiredWeight, penaltyScale, canvasDiagonal, resolvedTargetCount,
        floorTerms: [{ target, centerDistance, maximumCenterDistance, maximumDistanceBasis }],
        penaltyWitness?: { memberId, subject, text, target? },
        floorWitness?: { memberId, subject, text, target? },
        irreduciblePenalty, reduciblePenalty
      },
      dominanceHints?: [{
        kind: "penalty-magnitude-correlation",
        counterfactualComputed: false,
        ruleId, scopePath, text, sharedRooms, penalty, penaltyDifference
      }]
    }]
  }]
}
```

`participants` contains named subject and target rooms used for overlap matching. A resolved operand uses the delivered room ID, including its original primitive type. Rule text retains the authored operand labels and quotes literal names containing list punctuation. `dominanceHints` exists only on unsatisfied advisory rules and can be empty. Hints rank by descending penalty, then scoped rule ID; equal comparisons retain source order. Their shared-room lists retain the recipient's order. Candidate `ruleId` values include the recursive scope path. `satisfied: null` marks a hard-verdict exemption for a same-pair required `connect` plus required `far`; the `far` penalty remains part of the score and carries `farPenaltyDecomposition` when its bound is certified.

Required `far` keeps the inverse-distance penalty `requiredWeight * 1,000,000 / (1 + centerDistance / canvasDiagonal)`. Its report splits the exact final penalty into `irreduciblePenalty + reduciblePenalty`. Local room centers are assumed bounded by their scope, so their maximum center distance is the scope canvas diagonal and each resolved pair has a half-scale floor. A fixed external phantom target instead uses its distance to the farthest scope corner. Multi-target rules sum floors. Each target or subject choice independently minimizes the current penalty and the guaranteed floor over eligible alternatives. A split requires a certified bound for every viable alternative. When the split includes a choice, `penaltyWitness` and `floorWitness` identify the source members by scope-local rule ID and subject. A target choice also identifies the selected target. The distances in `floorTerms` belong to the floor witness. Advisory `far` has a zero cutoff at one canvas diagonal, or half a diagonal when an advisory `connect` exists, so it never receives an irreducible-floor field. Grid reports no per-rule score or invented split.

SA computes relation prices from center distance relative to the scope diagonal. Finite coordinates and weights can produce representable prices even when their absolute squares or the boosted weight overflow. The scorer retains those prices during search and in the final report. A target choice considers resolved targets distinct from its subject. A subject alternative with a target conjunction needs every operand to resolve to a distinct-from-subject room, and an empty conjunction contributes zero. Direct target conjunctions still sum each resolved operand in authored order, including repetitions. A fixed target with a center can contribute a distance price even when it has no rectangle for the hard verdict. A choice with no eligible witness contributes zero. An eligible infinite price remains infinite, and unpriceable witnesses yield `NaN` when no numeric witness exists. For caller-supplied external rectangles, SA infers each missing or nonfinite center component from the matching origin and side length. Finite supplied center components take precedence. Serial search, worker search, and reporting use the same snapshot of visible external geometry.

`cwc` counts distinct neighboring rooms in the delivered local scope. Facing edges must be less than 0.1 units apart, with a strictly positive overlap along the wall. A short contact can therefore count toward `cwc` while falling below the length threshold of a `connect` rule. Multiple contacts with the same room count once, and fixed outer rooms are excluded.

`unreportedTopologicalPenalty` gives the measured charge for unmet `cwc` counts, including when a much larger rule penalty absorbs that charge in floating-point addition. When the caller omits `topologicalPenalty`, the report adds the measured CWC charge to `reportedPenalty`. An explicitly supplied topology total is retained, and `totalCost` remains the percentage basis.

In the browser, hover over a displayed penalty, percentage, scope total or other topological charge to see its unrounded numeric value. The console table keeps penalties and percentages as numbers. Far-rule notes label the floor, the distance-reducible component and the total separately because display rounding can affect each value. Shared-room lists, witnesses and distance details quote ambiguous room names. For programmatic room IDs, two different symbols with the same description receive distinct labels such as `Symbol(T)` and `Symbol(T)#2` throughout a report.

Public SA diagnostics use the rules of the rooms present in the layout or slicing tree. Each call observes a used module binding and its rule fields once, including inherited or non-enumerable accessors, and sees caller edits on the next call. The topology score, per-rule report and NPE evaluator use the same advisory-connect cutoff as a solve. In a partial report, ordinary room declarations keep their original rule IDs. Delivered rooms with non-enumerable dictionary keys follow those declarations. Subject groups with numeric keys have IDs of the form `group:4`. For other keys, `group-member:2:3` identifies a group whose first delivered member is rule index 3 of room declaration index 2.

The standalone `isRuleSatisfied` predicate resolves live target bindings in authored order and stops when the physical verdict is known. It can read an applicable connection width before reaching a later missing target. Whole-layout pricing and reports check alternatives against their captured room bindings.

A solve captures its scheduling and scoring settings, room definitions, and shared rule operands before dispatch. Serial attempts, native workers, and the delivered report use the same captured values. A shared external-target set is retained once per solve. An external width is read once when a resolved connection target belongs to its set.

## Algorithm: constructive grid

Grid search samples coarse outlines, converts relative areas to cell quotas, paints corridor spines, places constrained seeds, constructs required connections, grows regions, repairs required rules, rectangularizes ordinary rooms, and refines twice. Nested scopes are solved inside their delivered parent masks. Hallway hubs default to free-form unless the room explicitly requests rectangles or inherits a required rectangle.

When grid search paints a corridor spine, every hub receives a nonempty connected segment. An orientation with fewer positions than hubs is discarded before painting, leaving the other attempts and staged placement available. Tether contacts require a neighboring cell owned by a different room, including when a `connect any` list names its own subject.

A required connection to any of several rooms can use a distinct room seeded later. In the final recovery pass, positive wall pins rank seed positions by the walls they reach, allowing later growth to complete the remaining pins. Negative wall restrictions, enclosure, anchors and final required checks remain binding. A quota-one room can give up its last opening when its physical obligations permit it. A surrounded singleton is already separated from a distinct room that will be seeded later. Incoming connection alternatives are checked against existing cells and their one-step legal frontiers; wider future growth is outside this local check. The search remains bounded and can still fail on a feasible plan.

Seed placement indexes the already painted cells once per nonempty search. Each call observes the current board; later tethering observes its own newly painted corridors. This avoids repeated full-board target scans while preserving candidate order and random draws.

Corridor search checks every proposed cell against its receiver's wall, enclosure and anchor restrictions. A guarded route preserves an opening for each previously open foreign room and paints only after validating the whole path. Each guarded pass uses at most nine searches, so it can miss a feasible detour. The existing required-attempt policy can then allow a sealing route. Coarse selection precedes refinement; a better coarse score can still produce worse delivered proportions or cost.

Growth guidance considers distinct local targets and exterior regions that actually contain cells. It prepares outstanding connection demands once per room frontier, then refreshes them after each ownership change. The authored connection alternatives remain intact for final hard verdicts. The nearest local alternative is selected in one stable pass; equal distances keep authored order. These corrections can change advisory proportions on affected inputs.

Required-door repair tries another connection alternative when a preferred target cannot make progress. Its routes can avoid singleton donors and receiver-forbidden cells, and a local target can donate a guarded cell to widen a two-room seam. Exterior regions remain fixed. Wall repair rechecks each pin after earlier transfers. Repair retains its twelve-round limit and can still stop at a later donor-connectivity veto.

Rectangularization retains the best completed-room state by native hard failures, then hard rectangle failures. It protects authored door widths even when construction uses a larger frontage estimate, and it keeps supplied exterior regions scoped to their declaring children. An unchanged rectangular board skips this protection work. Frontage measurements count only seams to a different hallway owner.

When ordinary growth stalls, standby absorbers first fill every currently legal frontier. Each claim updates the next quota comparison. A forced claim returns to ordinary growth as soon as it opens a legal neighbor; an entirely forbidden wall can be swept without repeated whole-board statistics. This remains a greedy construction heuristic and can make a choice that later requires another forced claim.

Grid retry streams use uint32 seed arithmetic even for large exact input integers. Returned seeds replay the chosen stream. Supported options are read on their original receiver, and inactive debugging hooks are decided once at entry. Inputs exceeding every coarse board's capacity receive a specific capacity error. The owner buffer supports registered IDs above 32,767 and ASCII reports extend their labels beyond the first 62. Preflight visits deep finite input with an explicit stack. Recursive cycles remain unsupported.

For a connection with alternative targets, grid uses the cheapest complete viable predicate in its advisory score. It derives that price from the logical footprint and the visible exterior scope. Child connections combine their individually compulsory widths by exterior target. A real same-scope `any` witness removes the exterior reservation for that predicate. Aggregate exterior demand remains advisory construction guidance. Final native verdicts use the authored widths and delivered regions.

Grid fragments preserve canonical physical grid edges. A merged rectangle is split if its far edge cannot be reconstructed from its origin and one floating-point extent. Logical room bounds are rounded from the underlying grid extrema. A split can show an internal outline or move the room label.

Grid ignores exact canvas size. `ratio_max`, `side_min`, `area_min`, and `side_max` are advisory geometry interests. Required supported rules retain their native hard verdicts. The area-floor price is `30 × (q + q²)`, where `q` is the area shortfall divided by the floor. Each side-cap price is `8 × (q + q²)`, where `q` is the excess divided by the measured side. Final strip polish considers these prices after rectangle, minimum-side and aspect interests, then hallway bloat and quota deviation. Native hard door verdicts and advisory minimum-side/aspect measurements compare the measured shortfall or excess directly with the shared tolerance. Candidate ranking reads each saved board without repainting the working layout.

## Algorithm: NPE + Simulated Annealing

SA represents a slicing floorplan as a **Normalized Polish Expression** (NPE) in a JSON array. Read it left to right. A room adds one subtree. Each cut combines the last two subtrees. The strings `"H"` and `"V"` denote horizontal and vertical cuts. Rooms with those names use `{"room":"H"}` and `{"room":"V"}` as operands. All other room IDs appear directly. For example, `[{"room":"H"},"Kitchen","V"]` places room `H` to the left of `Kitchen`. Both names appear as ordinary strings in the delivered layout and rule reports.

A complete expression leaves exactly one subtree. Operands must outnumber cuts at every nonempty prefix, and consecutive cuts must alternate. The zero-room solver returns an empty expression and an empty layout.

The public `evaluateCost(npe, modulesMap)` requires a complete expression with a distinct, declared room for each operand. Its lookup dictionary can also contain unused rooms. When a caller supplies a prebuilt tree bundle, the evaluator scores that tree directly.

SA lays out a slicing tree in left-to-right leaf order. Each cut assigns both children their own proportional spans. Coordinate assignment and structural boundary checks keep their JavaScript call depth bounded, so deeply skewed expressions can be evaluated beyond the call-stack limit.

A positive child span can disappear when added to a much larger coordinate. Solver-generated layouts detect this and recover representable cuts only where needed. Recovery reserves enough coordinate steps for the affected subtrees, preserves attainable parent endpoints, and leaves an already usable sibling unchanged when the other child can recover inside its original frame. Free and stretched modes qualify independently. A mode that cannot produce complete finite, advancing geometry is discarded.

For a caller-owned live tree, coordinate assignment records the actual left-first traversal once. A getter can choose the right subtree after observing left-side writes. Any correction uses that captured tree and commits only after a complete replay succeeds; a setter may therefore observe its original value followed by the correction. Public `evaluateCost` retains deliberate rounded-zero diagnostic leaves, and its `valid` flag continues to describe required wall pins. Coordinate helpers retain complete raw diagnostic geometry when recovery is impossible. These diagnostic results cannot become solver deliveries.

SA explores the space with four move types:

| Move | Operation                                                         |
|------|-------------------------------------------------------------------|
| M1   | Swap two adjacent operands                                        |
| M2   | Complement a maximal operator chain (`HVH` → `VHV`)               |
| M3   | Swap an adjacent operand–operator pair (validity-checked in O(1)) |
| M4   | Swap two non-neighboring operands                                 |

M4 samples its eligible operand pair by rank in linear time and space. It uses one random draw when a pair exists, keeps the same lexicographic sampling order, and marks both changed leaf positions for incremental rebuilding.

The cost function combines area deviation, advisory geometry penalties, canvas overflow, topological rule violations (connect/close/far/at), and required-rule hard penalties. Distance and canvas terms use canvas-relative normalization. Room aspect uses threshold excess, `side_min` uses relative shortfall, and target-area deviation remains an absolute-area term. An `area_min` shortfall divided by its floor and each `side_max` excess divided by the measured side contribute `10,000,000 × (q + q²)` before the common geometry multiplier.

Each SA result's `geometryViolations` counts a room once when any effective aspect, minimum-side, area-floor or side-cap preference misses its diagnostic tolerance. A nested `inside` result carries its own local count. Area-floor and side-cap comparisons use a strict `1e-6` physical tolerance and retain the original dimensions when rounded products would conceal a miss. Generated fixed-area curves include a feasible square when every ordinary sample misses an attainable side cap. Search still samples and prunes alternatives, so advisory limits do not guarantee an attainable result will be found.

SA auto-scales the iteration budget from rule count and room count (`weightedRules / √n`). Stagnation recovery reheats and tries NPE flips, candidate injection, or random perturbation.

The direct SA API validates the same finite positive schedule values as the DSL. It also rejects effective move counts or recovery counts that a numeric loop cannot represent safely. Setting `initial_t <= min_t` deliberately skips annealing. `requiredMaxRetries=0` makes one attempt, and `restarts=0` retains one run. Seeds and run offsets use modulo-32-bit arithmetic; each offset stream repeats after 2³² indices. The generator retains a 32-bit state throughout long searches.

Serial solves share an 8 ms cooperative-yield threshold across temperature steps, retries, restarts, and recursive child scopes, and reject cancellation with `AbortError`. The elapsed check runs at cooperative checkpoints; a synchronous evaluation can finish before the next yield, so 8 ms is not a hard blocking-time bound. Worker searches create bounded, ordered task windows and retain the established attempt-order selection and lookahead. The default eleven required attempts fit in one window; larger searches create another pool only when another window is needed. Every requested restart participates in the required-rule selection order, including two-room plans. Advisory-only searches select the cheapest restart.

The public dispatchers default an omitted configuration to SA and reject an unknown algorithm value. Grid runs in a browser worker when available; cancellation, request or response decoding errors, and dispatch failures settle the request and release its worker. Direct synchronous grid execution checks cancellation before solving and before publishing its result; it does not interrupt a running synchronous search. Recursive SA worker inputs contain only the current scope, and leaf scopes project only exterior targets referenced by their rules.

Rule-report scope paths escape `~`, `/`, and `:` inside room names as `~0`, `~1`, and `~2` before joining levels with ` / `. Ordinary paths such as `top / Suite / Bedroom` keep their spelling. A literal room named `Suite / Bedroom` therefore has a different path and scoped rule IDs from two nested rooms named `Suite` and `Bedroom`.

The ordinary swap repair evaluates at most 300 valid candidates per attempt across its improvement rounds. It generates operand swaps followed by legal operand/operator swaps in stable order, constructing a candidate only when budget remains. Named target groups share one detached array inside a solve; each returned unsatisfied-rule entry owns its exposed target array.

Programmatic room curves are copied from their visible width and height values, including inherited or nonenumerable dimensions. Only finite, positive alternatives are retained; a supplied curve with no usable alternatives is rejected. Unrelated point metadata is not read. Fresh `evaluateCost` calls apply the same validation to referenced rooms, while a supplied tree bundle remains authoritative. Multi-room search sorts and prunes private curves before merging them. A singleton retains its authored option order and dominated alternatives because room penalties can make a larger option preferable.

Finite room sides can exceed the numeric range when combined in a slicing tree. SA retains the magnitudes of those composite axes separately, so a finite canvas can still receive their proportional layout. Authored curve sides must remain finite and positive. Ordinary finite merges keep their arithmetic and child choices. Horizontal merges work directly on the child fronts, and an already ordered strict frontier avoids another sort.

A measured constant-area curve contributes to the residual area assigned to rooms without an area. This measurement uses the full usable supplied curve before pruning. Small multiplication-rounding differences do not turn such a curve into a variable-area curve. This inference does not add an area objective to the measured room. Explicit room aspect and side settings retain their precedence during automatic initialization. Standalone geometry counts use the same default aspect limit as initialization: 6 for an originally unsized room, 3 for a sized or custom-curve room, unless a local or global setting overrides it.

Final candidates, including one-room plans, share one delivered-geometry calculation. An overflowing strict-canvas candidate fills both canvas dimensions. Overflowing flexible candidates compare freestanding and stretched normalized costs, keeping the freestanding result on a tie. The chosen layout, cost breakdown, required verdicts, and geometry count describe that same candidate. A solver result must contain every requested room exactly once with finite, positive dimensions and finite coordinates and cost; unusable alternatives are discarded, and an error identifies a solve that cannot produce a usable result. Diagnostic helpers still accept partial layouts. Room names such as `_dummy` are ordinary user identifiers.

### Why the evaluator retains a root-shape sweep

The slicing tree offers discrete root-curve points with different descendant proportions. Replacing every offered point with the canvas dimensions would change those proportions and candidate choices. The current evaluator uses a cheap area/aspect/canvas bound before assigning coordinates and pricing the retained candidates in full; the cost of that work depends on the curve and rule set.

Strict-canvas scoring evaluates overflowing candidates at their delivered full-canvas dimensions, so post-SA stretching does not introduce a cost jump. Frontier pruning can still discard shapes with useful stretched proportions.

## Running tests

Install the pinned development tools with `npm ci`. Bun runs the complete test suite, including native worker cases; Node runs linting, JavaScript type checking, and syntax checks.

```sh
npm test
npm run lint
npm run typecheck
npm run check:syntax
```

`npm run check` runs all four gates. This is a static browser application with classic scripts, so there is no bundling or compilation step. The type checker checks JavaScript without emitting files. Test-generated helper modules live under `temp/` and are excluded from linting, type checking, and deliverables.

Individual programs can also be run directly:

```sh
bun test_parser.js
bun test_grid_optimizer.js
bun test_sa_optimized.js
bun test_sa_workers.js
bun test_sa_guidance.js
bun test_sa_schedule.js
bun test_sa_repair.js
bun test_orchestrator.js
bun test_browser_loading.js
bun bench/test_advisory_geometry.js
```

The worker tests exercise the production module, controlled startup and message failures, cancellation, resource cleanup, and ordered completion. Bun supplies the native `Worker` used by those integration cases. The browser-loading test checks the dependency order in `index.html`, loads the local classic scripts together in a VM, and checks startup registration and grid dispatch. The test runner preloads the main-thread completion guard. Each discovered program calls `finishTest()` after its final assertion and any awaited cleanup. The diagnostic CJS fixtures are included in syntax and type checks.

After `npm ci`, `bun run_default_dsl.js` reads the default example from the page beside the script, runs its selected algorithm with top-level smoke-test settings `k=2` and `iter=1`, and prints progress followed by the cost on standard output. To export the layout using the authored settings, run `bun dump_layout_json.js > rooms.json`. Only the dumper reserves standard output for a single JSON array and directs solver progress, warnings and errors to standard error. Both commands read the same decoded textarea value as the page.

`bun run_grid.js [dslFile] [--seed N] [--thorough]` prints the grid solver's ASCII layout. Its default file is the project's `bench/user.dsl`. An explicit path is relative to the invoking directory. For filenames beginning with a hyphen, use `./-plan.dsl` or place `--` after an option, as in `--seed 4 -- -plan.dsl`. Bun 1.4.5 consumes the first separator immediately after the script name, so a leading separator takes the form `bun run_grid.js -- -- -plan.dsl`. Each `--seed` must supply an exactly representable decimal integer, including signed values or exponent notation. The last supplied seed takes precedence. `--thorough` widens the post-success lookahead while retaining phase caps. The runner applies grid-specific diagnostics even when the file omits the algorithm or specifies SA. A returned layout lists any remaining required misses. Argument, read, parse and solver errors exit unsuccessfully.

The interest report accepts `bun bench/interest_report.js [--sa] [--thorough] [--dsl <file>] [seed...]`. Its stage and tail diagnostics use the model for each input DSL. Room labels include the containing rooms, with a literal `~` displayed as `~0` and a literal `/` as `~1`. Grid measurements include each room's directly painted cells and its painted descendants. A straight door along the outside of several children spans their continuous shared wall. SA required counts come from the native recursive rule report, with each subject-`any` statement counted once. A `null` connect/far hard-check exemption is reported separately and excluded from both the satisfied count and its denominator. Failed examples retain their actual scope.

Section E counts the native delivered required constraints: supported rules and mandatory rectangular shapes for grid, and the native hard statements for SA. Each successful requested seed contributes its own complete count, including subdivided logical parents; failed solves contribute none. Unsupported grid rules and advisory geometry preferences do not enter that denominator. Finite area and distance averages remain finite even when adding their observations directly would overflow, and tied worst examples keep the first observation.

Minimum-side diagnostics use the selected solver’s effective settings. Grid includes a flexible global minimum, while SA uses only an explicit room override when that global minimum is flexible. An explicit local zero disables the minimum for its room.

Section I measures active `area_min` and `side_max` preferences on every observed room, including configured parents. Grid area uses occupied cells, while its maximum side uses the region's bounding box; SA uses the delivered rectangle. A room's area floor overrides its scope's floor, including an explicit zero, and the side cap belongs to the scope. Child scopes inherit the enclosing scope's defaults. Shortfalls are reported in cm² and side excesses in cm, with a strict `1e-6` diagnostic tolerance. Comparisons retain the original dimensions before multiplication, so a rounded area or side does not conceal a physical miss. When any request fails, its worst example identifies a failing room even if its displayed difference ties a passing room. Small positive differences use scientific notation. Unobserved rooms supply no sample.

Area fidelity compares the delivered and requested relative shares of the same observed, measured leaves across the whole plan. Hallway bloat compares grid rooms with their allocated quotas. For SA the root reference is 7% of the sum of measured root declarations per area-less room. When every root area is unspecified, the SA report marks that reference unavailable. For a nested area-less child, its reference is the delivered parent area times the child's relative allocation share.

Door and advisory rule counts use one entry per subject-`any` statement. One subject must satisfy the entire target expression. A connection requires positive wall contact, including at `cwl=0`; the rule's own width overrides its declaring scope's setting. Self and containing-room pairs fail physical relations. In these interest metrics, an empty universal target expression is satisfied and supplies no width or distance measurement. Native grid compilation instead warns and omits a relation with no known targets. A stage can establish an existential witness or a universal counterexample before every room has been delivered. Undecided statements stay pending, and exact door-width statistics use complete measurements. Far-distance summaries retain every authored target occurrence in order. Nested SA measurements use delivered child-local geometry.

Run `bun bench/grid_seeds.js` after changing grid solver behavior. It rechecks native delivered required rules and hard shapes, quota deviation, and rectangularity on `bench/user.dsl` across seeds 1–20. Its rule checks reuse the solver predicates. It exits unsuccessfully if a solve fails, a delivered requirement fails, or a designated rectangular room is not rectangular. Quota averages use the active rooms actually measured; seeds with no layout contribute no geometry sample. Explicit seed arguments follow the DSL’s exactly representable decimal-integer contract, and repeated seeds remain separate observations.

`bun bench/stage_quality.js [--dsl <file>] [--thorough] [seed...]` measures each stage of the grid the optimizer actually delivers. The default seeds are 1–10. The report prints each requested seed, delivered seed, coarse attempt, and remaining required misses. Repeated requests count as separate runs. The runs column shows how many attempted runs reached each stage, including distinct subdivision paths. The final section groups delivered `side_min` limitations by room and identifies the run with the largest shortfall. An invalid input or failed solve exits nonzero. Use `bun bench/stage_quality_both.js [seed...]` to run both maintained DSLs.

`bun bench/tail_audit.js [--dsl <file>] [seed...]` attributes observed misses to stages in the delivered run and probes bounded single-strip, paired-strip, and multi-room repartition moves. By default it uses both maintained DSLs. It verifies the original satisfied rule identities on each proposed board. `bun bench/shared_frontage_probe.js [--dsl <file>] [seed...]` checks local parent and donor changes with native recursive geometry and required predicates. Each reported proposal is a separate diagnostic experiment.

`bun bench/notat_probe.js [k] [seed...]` diagnoses the default example's required south-wall exclusion using the production retry schedule, rule reports, and ordered winner selection. It validates every argument before solving and reports attempted, naturally satisfied, and repaired outcomes separately. Fractional positive effort is supported; seed literals must represent their stated integer exactly. Per-attempt costs remain unrounded until output aggregation.

`bun bench/parity_check.js [k] [seed...]` compares complete serial and worker results. It verifies that the serial reference dispatches no worker task and the forced-worker call dispatches at least one. Mismatches, invalid input, and unexercised worker paths exit nonzero. `LO_PATH=/absolute/path/to/sa_optimized.js` selects a snapshot using the same public result format; its completed serial result must be retained losslessly for comparison. The default effort is 2 and seeds are 42 and 43. Both diagnostics preserve fractional effort and exact integer seeds. The parity check verifies that the native submission matches the requested SA inputs and observes a corresponding worker result. It handles read-once packets and both native transfer forms. Commands that publish hard satisfaction counts require native verdict evidence.

For browser use, keep `index.html` in the repository so it can load the shared `one.js` and `one.css` files from the parent directory.

## Cache management

The default example in `index.html` is cached. `update_cache.js` dispatches through the selected algorithm and writes the result into the `<script id="default-result-cache" type="application/json">` slot. The page matches the DSL, algorithm marker, and result schema version. A solver revision can leave that key unchanged, so the shipped cache can still contain an earlier layout and report.

Cache and active-solve keys ignore blank lines, surrounding line whitespace, and both DSL comment markers (`#` and `//`). Adding an ordinary comment therefore retains the same normalized key.

Regenerate the cache after changing the default DSL or when you want the example to reflect solver changes:

```sh
bun update_cache.js
```

The updater reads the UTF-8 page beside the script and validates the DSL and JSON script element before solving. It escapes literal less-than signs in the serialized JSON and preserves the page bytes surrounding the cache body. It stages a file with the original permissions beside the page, compares the current page bytes with the original, and publishes with an atomic rename. An edit detected by that final comparison is preserved and reported as a conflict. The comparison and rename are separate operations, so this is not an atomic compare-and-swap against another writer.

## Adding a DSL rule

1. **Parser** (`parser.js`): extend `compileRule` and its operand/options validation. Validate each statement before expanding its subjects, retaining rule and array ownership.
2. **Grid** (`grid_optimizer.js`): add constructive enforcement, repair, or explicit ignore warning. Never silently treat an unsupported rule as satisfied.
3. **SA** (`sa_optimized.js`): add the price and the applicable delivered verdict, report, and hard-selection behavior. Use canvas-relative normalization for distance or boundary terms and threshold-relative normalization for room geometry. Add new operand fields to rule capture and verify serial/worker parity; a price alone does not establish a hard verdict.
4. **Tests**: add focused parser, grid, SA, and dispatch cases as applicable.
5. Update the syntax and maintainer guidance in this README and the DSL table in `index.html`.

## Future ideas and rejected directions

- **Top-K root-shape filter in `evaluateCost`** — implemented two-stage filter: cheap-cost (area + aspect + canvas) for all rootCurve shapes, full-eval only top-K. RootCurve mean 39 / max 76 on user's DSL. Tested K∈{1,2,3,5,10} across 7 seeds. K=2 was the best by a clear margin, with 1.3–1.7× speedup. **But:** apples-to-apples re-evaluation of K=2's final NPE through baseline (unfiltered)
  `evaluateCost` at cwm=1 showed 5/7 seeds improved (-7% to -59%) and 2/7 regressed (+43%, +51%). Doc gate is "≤ baseline across 5+ seeds" — fail. Increasing K to 3/5/10 was uniformly worse on the same metric (and on filtered-cost), so the standard escape hatch didn't apply. Per doc guidance, skipped. **Smell: ** larger K sometimes giving worse cost is a tuning-noise effect — the inner shape-pick reshapes the SA cost surface, so K is effectively a hyperparameter, not a strict superset of K-1 candidates. Future attempt should either redesign the filter (e.g. add Pareto-curve diversity rather than pure cheap-cost ranking) or change the SA acceptance to be filter-aware.
- `A above B` / `A left of B` directional rules
- MILP backend for ≤15-room problems (provably optimal)

## Current SA precision and physical-admission contracts

Room geometry prices retain finite weighted charges when intermediate area or aspect arithmetic exceeds the numeric range or loses a subnormal contribution. Only those exceptional cases use exact arithmetic; ordinary prices keep their operation order. A fixed aspect request disables the soft aspect-limit charge, including when a delivered aspect is too large to represent, and a zero geometry multiplier contributes zero.

Contact tolerance comparisons at very large coordinates use original endpoint differences before rounding the reported wall length. The limiting endpoint controls whether authored overlap arithmetic needs the precise path; extending a nonlimiting interval does not change an ordinary width verdict. Inferred parent widths compare their original width-minus-tolerance threshold with the correctly rounded original seam, preserving the separate authored minimum without an extra downward bias.

Rule-report percentages retain positive representable values even when dividing a tiny penalty by the total would round the intermediate ratio to zero. Ordinary percentages keep their established calculation order. Required connect/far conflict preparation intersects viable alternatives as it reads them, avoiding witness allocation for pairs that cannot be compulsory.


### Physical admission of required wall pins

SA checks unconditional required `at` pins on each candidate root shape’s delivered rectangles. Thin intervening rooms can still touch within the existing tolerance, while rounded coordinates can leave a physical gap even on a structurally exposed leaf. The cheapest admissible shape wins; the cheapest invalid shape remains available only as a fallback with an honest hard-rule report. Free and stretched final layouts receive independent pin checks. Repair and flip challengers must have an admissible delivered mode. The exported structural boundary helper retains its structural contract.

For a caller-supplied live slicing tree, physical admission follows the leaf IDs and destinations actually visited by coordinate assignment. A shape getter may replace a sibling; displaced or cache-only rooms do not define the delivered tree bounds. The cached coordinate writer observes those leaves only during public cached evaluations. Private generated trees keep their stable membership path.

Newly visited leaf declarations are captured on demand, once per public evaluation, with shared rule and operand snapshots. Unused declarations remain unread. The boundary-valid flag represents actual required pins; with no such pins it does not introduce a new general geometry or finite-cost requirement.

A partial public coordinate cache can omit a leaf destination. Physical pin checks still use that leaf's computed rectangle; the caller's cache and scored array retain their existing contents. This applies to both fresh expressions and supplied trees.


Mixed required subject groups retain an OR of complete predicates. Compulsory connect/far pairs are inferred separately for each predicate type across all viable alternatives, independent of member order. A viable alternative of another type imposes no pair of the current type; an impossible self-only or unresolved relation branch does not erase an otherwise unavoidable connect/far conflict.
