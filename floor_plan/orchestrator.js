const _wsa = (function() {
    if (typeof wongLiuSimulatedAnnealing !== "undefined") {
        return wongLiuSimulatedAnnealing;
    }
    return require("./sa_optimized.js").wongLiuSimulatedAnnealing;
})();

const DOMINANCE_HINT_LIMIT = 3;
const PENALTY_COMPARISON_EPSILON = 1e-6;

function attachDominanceHints(rules, scopePath) {
    const scopedRules = rules.map(rule => ({ ...rule, id: `${scopePath}::${rule.id}` }));
    const participants = rule => rule.participants ?? rule.subjects ?? [];
    const compare = (left, right) => right.penalty - left.penalty || left.id.localeCompare(right.id);
    const misses = [];
    const missesByRoom = new Map();
    let maximumPenalty = -Infinity;
    for (const rule of scopedRules) {
        if (rule.penalty > maximumPenalty) maximumPenalty = rule.penalty;
        if (rule.required || rule.satisfied !== false) {
            continue;
        }
        const state = { rule, threshold: rule.penalty + PENALTY_COMPARISON_EPSILON, winners: [], lastCandidate: null };
        misses.push(state);
    }
    if (!misses.length) return scopedRules;
    const indexedMisses = misses.filter(state => maximumPenalty > state.threshold)
        .sort((left, right) => left.threshold - right.threshold);
    for (const state of indexedMisses) {
        for (const room of new Set(participants(state.rule))) {
            if (!missesByRoom.has(room)) missesByRoom.set(room, []);
            missesByRoom.get(room).push(state);
        }
    }

    // Sorted recipient thresholds stop each posting scan before ineligible
    // penalties. Dense equal-penalty reports must not visit every shared room
    // for every pair. Candidate source order still retains stable ranking ties.
    for (const candidate of scopedRules) {
        if (!indexedMisses.length || !(candidate.penalty > indexedMisses[0].threshold)) continue;
        for (const room of participants(candidate)) {
            for (const state of missesByRoom.get(room) ?? []) {
                if (!(candidate.penalty > state.threshold)) break;
                if (state.lastCandidate === candidate) continue;
                state.lastCandidate = candidate;
                if (candidate.id === state.rule.id) continue;
                let position = 0;
                while (position < state.winners.length && compare(candidate, state.winners[position]) >= 0) position++;
                if (position < DOMINANCE_HINT_LIMIT) {
                    state.winners.splice(position, 0, candidate);
                    if (state.winners.length > DOMINANCE_HINT_LIMIT) state.winners.pop();
                }
            }
        }
    }

    const candidateParticipants = new Map();
    for (const { rule, winners } of misses) {
        rule.dominanceHints = winners.map(candidate => {
            if (!candidateParticipants.has(candidate)) candidateParticipants.set(candidate, new Set(participants(candidate)));
            const shared = candidateParticipants.get(candidate);
            return {
                kind: "penalty-magnitude-correlation",
                counterfactualComputed: false,
                ruleId: candidate.id,
                scopePath,
                text: candidate.text,
                sharedRooms: participants(rule).filter(room => shared.has(room)),
                penalty: candidate.penalty,
                penaltyDifference: candidate.penalty - rule.penalty,
            };
        });
    }
    return scopedRules;
}

function gridApi() {
    if (typeof optimizeGrid !== "undefined" && typeof gridResultToLayout !== "undefined") {
        return { optimizeGrid, gridResultToLayout };
    }
    return require("./grid_optimizer.js");
}

function stripComments(text) {
    return text.split("\n")
        .map(line => line.split(/#|\/\//, 1)[0].trim())
        .filter(line => line.length > 0)
        .join("\n");
}

const ORCHESTRATOR_WALL_EPSILON = 0.1;
const ORCHESTRATOR_RULE_FIELDS = ["type", "any", "required", "weight", "cwl", "subjectAny", "subjectGroupId",
    "crossBoundary", "insideFrontage", "reportOrigin", "cwlByTarget", "externalCwl"];

function snapshotScopeRule(rule, context) {
    let copy = context.ruleSnapshots.get(rule);
    if (copy) return copy;
    // Read accessors on their original receiver once, across both the parent's
    // reservation and the later child solve. Preserve unknown own metadata.
    const { target, dir, ...own } = rule;
    copy = own;
    for (const key of ORCHESTRATOR_RULE_FIELDS) {
        if (!Object.hasOwn(copy, key) && key in rule) copy[key] = rule[key];
    }
    if (target !== undefined) copy.target = target;
    if (dir !== undefined) copy.dir = dir;
    context.ruleSnapshots.set(rule, copy);
    context.ruleSnapshots.set(copy, copy);
    return copy;
}

function crossBoundaryWallRequirement(module, rule, config = {}, fallbackConfig = {}) {
    const cwl = rule.cwl ?? config.cwl ?? fallbackConfig.cwl ?? 0;
    const flexible = config.sideMinFlexible ?? fallbackConfig.sideMinFlexible ?? false;
    const sideMin = module.sideMin ?? (flexible ? 0 : (config.sideMin ?? fallbackConfig.sideMin ?? 0));
    return Math.max(cwl, sideMin);
}

function annotateConnectionWidths(rule, additions, origin) {
    if (!additions.size) return rule;
    const cwlByTarget = new Map(rule.cwlByTarget ?? []);
    for (const [target, width] of additions) cwlByTarget.set(target, Math.max(cwlByTarget.get(target) ?? 0, width));
    return { ...rule, cwlByTarget, reportOrigin: rule.reportOrigin ?? origin };
}

function scopeRuleTargets(target) {
    return target === undefined ? [] : Array.isArray(target) ? target : [target];
}

// Keep fields used during recursion on their original receiver. Spread has
// already observed each enumerable getter, including one returning undefined.
function snapshotScopeRoom(module, context) {
    const snapshots = context.roomSnapshots ??= new WeakMap();
    if (snapshots.has(module)) return snapshots.get(module);
    const copy = { ...module };
    for (const key of ["id", "rules", "sideMin", "inside", "areaMin"]) {
        if (!Object.hasOwn(copy, key) && key in module) copy[key] = module[key];
    }
    snapshots.set(module, copy);
    snapshots.set(copy, copy);
    return copy;
}

function scopeSaSettings(config, parent, context) {
    const snapshots = context.configSnapshots ??= new WeakMap();
    let captured = snapshots.get(config);
    if (!captured) {
        const { k = 20, iter = 1, areaMin, sideMax, ...own } = config ?? {};
        captured = { settings: { ...own, k, iter }, areaMin, sideMax };
        if (config) snapshots.set(config, captured);
    }
    const settings = { ...captured.settings };
    const floor = captured.areaMin ?? parent?.areaMin, cap = captured.sideMax ?? parent?.sideMax;
    if (floor != null) settings.areaMin = floor;
    if (cap != null) settings.sideMax = cap;
    return settings;
}

function insideFrontageByTarget(parent, config, visibleIds, context) {
    const inside = parent.inside;
    if (!inside?.modules?.length) return new Map();
    const localIds = new Set(inside.modules.map(child => String(child.id)));
    const caches = [new Map(), new Map()];
    const families = new Map();
    const byTarget = new Map();
    const groupSizes = new Map();
    function familyFor(rule) {
        const cache = caches[rule.any ? 1 : 0];
        if (cache.has(rule.target)) return cache.get(rule.target);
        const targets = [...new Set(scopeRuleTargets(rule.target).map(String))];
        const compulsory = rule.any && targets.length > 1 ? [] : targets.filter(target =>
            target !== String(parent.id) && !localIds.has(target) && visibleIds.has(target));
        let family = null;
        if (compulsory.length) {
            compulsory.sort();
            const key = JSON.stringify(compulsory);
            family = families.get(key);
            if (!family) {
                family = { id: families.size, mandatoryWidth: 0, choices: [] };
                families.set(key, family);
                for (const target of compulsory) {
                    if (!byTarget.has(target)) byTarget.set(target, []);
                    byTarget.get(target).push(family);
                }
            }
        }
        cache.set(rule.target, family);
        return family;
    }
    for (const child of inside.modules) {
        for (const original of child.rules ?? []) {
            const rule = snapshotScopeRule(original, context);
            if (!rule.required) continue;
            const grouped = rule.subjectAny && rule.subjectGroupId !== undefined;
            if (grouped) groupSizes.set(rule.subjectGroupId, (groupSizes.get(rule.subjectGroupId) ?? 0) + 1);
            if (rule.type !== "connect" || !rule.crossBoundary) continue;
            const family = familyFor(rule);
            if (!family) continue;
            const width = crossBoundaryWallRequirement(child, rule, inside.config, config);
            if (grouped) family.choices.push({ group: rule.subjectGroupId, width });
            else family.mandatoryWidth = Math.max(family.mandatoryWidth, width);
        }
    }
    const bounds = new Map();
    const sharedBounds = new Map();
    for (const [target, relevant] of byTarget) {
        // Named target lists share families and the same bound calculation;
        // no child-by-target matrix is retained for their expanded subjects.
        const key = relevant.map(family => family.id).join(",");
        if (!sharedBounds.has(key)) {
            let compulsoryWidth = 0;
            for (const family of relevant) compulsoryWidth = Math.max(compulsoryWidth, family.mandatoryWidth);
            const choices = new Map();
            for (const family of relevant) {
                for (const choice of family.choices) {
                    if (!choices.has(choice.group)) choices.set(choice.group, { seen: 0, width: Infinity });
                    const group = choices.get(choice.group);
                    group.seen++;
                    group.width = Math.min(group.width, choice.width);
                }
            }
            let choiceWidth = 0;
            for (const [id, group] of choices) {
                // A missing candidate can use another wall or a local room.
                if (group.seen === groupSizes.get(id)) choiceWidth = Math.max(choiceWidth, group.width);
            }
            // With the existing position tolerance, a sub-tolerance child can
            // sit between another child and an exterior rectangle while both
            // contacts pass. Their apparent frontage can overlap. Only an
            // individual requirement is a hard lower bound; geometric sums
            // belong to construction guidance, not parent validity.
            sharedBounds.set(key, Math.max(compulsoryWidth, choiceWidth));
        }
        bounds.set(target, sharedBounds.get(key));
    }
    return bounds;
}

function applyInsideFrontageDemand(modules, config, phantoms = [], context = { ruleSnapshots: new WeakMap() }) {
    modules = modules.map(module => snapshotScopeRoom(module, context));
    const visibleIds = new Set([...modules, ...phantoms].map(module => String(module.id)));
    const demands = new Map(), affected = new Set();
    for (const module of modules) {
        if (!module.inside?.modules?.length) continue;
        const id = String(module.id);
        const bounds = insideFrontageByTarget(module, config, visibleIds, context);
        if (!bounds.size) continue;
        demands.set(id, bounds);
        affected.add(id);
        for (const target of bounds.keys()) affected.add(target);
    }
    return modules.map(module => {
        const id = String(module.id);
        const rules = (module.rules ?? []).map(original => {
            const rule = snapshotScopeRule(original, context);
            if (rule.type !== "connect" || !affected.has(id)) return rule;
            const additions = new Map();
            for (const value of scopeRuleTargets(rule.target)) {
                const target = String(value);
                const width = Math.max(demands.get(id)?.get(target) ?? 0, demands.get(target)?.get(id) ?? 0);
                if (width > (rule.cwl ?? config.cwl ?? 0)) additions.set(target, width);
            }
            return annotateConnectionWidths(rule, additions, "derived-inside-frontage");
        });
        for (const guide of insideFrontageGuides(module, config, visibleIds, context)) rules.push(guide);
        return { ...module, rules };
    });
}

// A common alternative group can benefit from a single broad parent face,
// but its children may legally distribute across several exterior walls.
// Keep that construction preference separate from every physical hard rule.
function insideFrontageGuides(parent, config, visibleIds, context) {
    if (!parent.inside?.modules?.length) return [];
    const local = new Set(parent.inside.modules.map(child => String(child.id)));
    // Named target operands can be shared by ALL and ANY rules. Their eligibility
    // differs for multiple targets, so operand identity alone is not a cache key.
    const anyTargets = new Map(), allTargets = new Map(), groups = new Map();
    const authoredAlternatives = new Set();
    for (const original of parent.rules ?? []) {
        const rule = snapshotScopeRule(original, context);
        if (rule.type === "connect") {
            const targets = [...new Set(scopeRuleTargets(rule.target).map(String))].sort();
            if (rule.any || targets.length === 1) authoredAlternatives.add(JSON.stringify(targets));
        }
    }
    for (const child of parent.inside.modules) {
        for (const original of child.rules ?? []) {
            const rule = snapshotScopeRule(original, context);
            if (rule.type !== "connect" || !rule.required || !rule.crossBoundary || rule.subjectAny) continue;
            const cache = rule.any ? anyTargets : allTargets;
            if (!cache.has(rule.target)) {
                const targets = [...new Set(scopeRuleTargets(rule.target).map(String))].sort();
                let group = null;
                if ((rule.any || targets.length === 1) && targets.length > 0 &&
                    targets.every(target => target !== String(parent.id) && !local.has(target) && visibleIds.has(target))) {
                    const key = JSON.stringify(targets);
                    if (authoredAlternatives.has(key)) {
                        if (!groups.has(key)) groups.set(key, { targets, children: new Map() });
                        group = groups.get(key);
                    }
                }
                cache.set(rule.target, group);
            }
            const group = cache.get(rule.target);
            if (!group) continue;
            const width = crossBoundaryWallRequirement(child, rule, parent.inside.config, config);
            group.children.set(String(child.id), Math.max(group.children.get(String(child.id)) ?? 0, width));
        }
    }
    const guides = [];
    for (const group of groups.values()) {
        if (group.children.size < 2) continue;
        let width = 0;
        for (const demand of group.children.values()) width = Math.min(Number.MAX_VALUE, width + Math.max(0, demand - ORCHESTRATOR_WALL_EPSILON));
        // The existing soft-weight cap gives this shared construction preference
        // enough influence to retain feasible multi-child frontage in practice.
        if (width > 0) guides.push({ type: "connect", target: group.targets, any: true, required: false, weight: 2 ** 24,
            cwl: Math.min(Number.MAX_VALUE, width + ORCHESTRATOR_WALL_EPSILON), insideFrontage: true,
            reportOrigin: "derived-inside-frontage-guide" });
    }
    return guides;
}

function sharedWallSide(A, B) {
    const vertical = Math.max(0, Math.min(A.y + A.h, B.y + B.h) - Math.max(A.y, B.y));
    const horizontal = Math.max(0, Math.min(A.x + A.w, B.x + B.w) - Math.max(A.x, B.x));
    const sides = [
        { dir: "east", overlap: Math.abs(A.x + A.w - B.x) < ORCHESTRATOR_WALL_EPSILON ? vertical : 0 },
        { dir: "west", overlap: Math.abs(B.x + B.w - A.x) < ORCHESTRATOR_WALL_EPSILON ? vertical : 0 },
        { dir: "south", overlap: Math.abs(A.y + A.h - B.y) < ORCHESTRATOR_WALL_EPSILON ? horizontal : 0 },
        { dir: "north", overlap: Math.abs(B.y + B.h - A.y) < ORCHESTRATOR_WALL_EPSILON ? horizontal : 0 },
    ];
    const best = sides.reduce((current, side) => side.overlap > current.overlap ? side : current);
    return best.overlap > ORCHESTRATOR_WALL_EPSILON ? best : null;
}

function resolveCrossBoundaryConnects(modules, outerRooms, parentRoom, config = {}, context = { ruleSnapshots: new WeakMap() }, fallbackConfig = {}) {
    const localIds = new Set(modules.map(module => String(module.id)));
    const outer = new Map();
    for (const room of outerRooms) {
        const id = String(room.id);
        if (id !== String(parentRoom.id) && !localIds.has(id) && !outer.has(id)) outer.set(id, room);
    }
    const facts = new Map();
    const operands = new Map();
    function fact(id) {
        id = String(id);
        if (facts.has(id)) return facts.get(id);
        const room = outer.get(id);
        let value = { id, kind: localIds.has(id) ? "local" : "missing", side: null, distance: Infinity, direction: null };
        if (room) {
            const rectangle = [room.x, room.y, room.w, room.h, room.x + room.w, room.y + room.h].every(Number.isFinite)
                && room.w > 0 && room.h > 0;
            const cx = Number.isFinite(room.centerX) ? room.centerX : room.x + room.w / 2;
            const cy = Number.isFinite(room.centerY) ? room.centerY : room.y + room.h / 2;
            const point = room.w === undefined && room.h === undefined && Number.isFinite(cx) && Number.isFinite(cy);
            if (rectangle || point) {
                const px = parentRoom.centerX ?? parentRoom.x + parentRoom.w / 2;
                const py = parentRoom.centerY ?? parentRoom.y + parentRoom.h / 2;
                const dx = cx - px, dy = cy - py;
                value = { id, kind: rectangle ? "rectangle" : "point", side: rectangle ? sharedWallSide(parentRoom, room) : null,
                    distance: Math.hypot(dx, dy), direction: Math.abs(dx) >= Math.abs(dy)
                        ? (dx > 0 ? "east" : "west") : (dy > 0 ? "south" : "north") };
            }
        }
        facts.set(id, value);
        return value;
    }
    function operandFor(target) {
        if (operands.has(target)) return operands.get(target);
        const ids = scopeRuleTargets(target);
        const exteriorIds = new Set(), wallDirections = new Set(), pointDirections = new Set();
        let allRectangles = ids.length > 0, allPoints = ids.length > 0, allRectanglesReachable = true;
        let nearestPoint = null;
        for (const id of ids) {
            const targetFact = fact(id);
            if (targetFact.kind === "point") {
                pointDirections.add(targetFact.direction);
                if (!nearestPoint || targetFact.distance < nearestPoint.distance) nearestPoint = targetFact;
            } else {
                allPoints = false;
            }
            if (targetFact.kind === "rectangle") {
                exteriorIds.add(targetFact.id);
                if (targetFact.side) wallDirections.add(targetFact.side.dir);
                else allRectanglesReachable = false;
            } else {
                allRectangles = false;
            }
        }
        const operand = { exteriorIds, allRectangles, allPoints, allRectanglesReachable,
            nearestPoint, pointDirections: [...pointDirections],
            wallDirection: wallDirections.size === 1 ? wallDirections.values().next().value : null };
        operands.set(target, operand);
        return operand;
    }
    return modules.map(module => {
        module = snapshotScopeRoom(module, context);
        const rules = (module.rules ?? []).flatMap(original => {
            const rule = snapshotScopeRule(original, context);
            if (rule.type !== "connect" || !rule.crossBoundary) return rule;
            const operand = operandFor(rule.target);
            if (operand.allPoints) {
                const dir = rule.any ? [operand.nearestPoint.direction] : [...operand.pointDirections];
                return { ...rule, type: "at", dir, reportOrigin: "derived-cross-boundary-guide" };
            }
            if (!operand.exteriorIds.size) return rule;
            const physical = { ...rule, reportOrigin: rule.reportOrigin ?? "derived-cross-boundary-connect" };
            const width = crossBoundaryWallRequirement(module, rule, config, fallbackConfig);
            if (width > (rule.cwl ?? config.cwl ?? 0)) {
                physical.externalCwl = { targets: operand.exteriorIds, width };
            }
            // An optional directional guide cannot narrow either disjunction.
            if (!operand.wallDirection || rule.subjectAny ||
                (rule.any ? !operand.allRectangles : !operand.allRectanglesReachable)) return physical;
            return [physical, { type: "at", dir: [operand.wallDirection], weight: rule.weight, required: false,
                reportOrigin: "derived-cross-boundary-guide" }];
        });
        return { ...module, rules };
    });
}


function throwIfOptimizationAborted(signal) {
    if (signal?.aborted) throw new DOMException("Optimization aborted", "AbortError");
}

async function recursiveCheckpoint(signal, context) {
    throwIfOptimizationAborted(signal);
    // One clock spans all scopes, including sequences of very short solves.
    // Awaiting already-resolved solver promises alone never runs abort timers.
    if (performance.now() - context.cadence.lastYield >= 8) {
        await new Promise(resolve => setTimeout(resolve, 0));
        context.cadence.lastYield = performance.now();
        throwIfOptimizationAborted(signal);
    }
}

function referencedExteriorIds(modules, context) {
    const wanted = new Set();
    const visited = new Set();
    for (const module of modules) {
        for (const original of module.rules ?? []) {
            const target = snapshotScopeRule(original, context).target;
            if (target === undefined || visited.has(target)) continue;
            visited.add(target);
            for (const id of scopeRuleTargets(target)) wanted.add(String(id));
        }
    }
    for (const module of modules) wanted.delete(String(module.id));
    return wanted;
}

function reportScopePath(parts) {
    // Escape the escape character and both report delimiters before joining.
    return parts.map(part => String(part).replaceAll("~", "~0").replaceAll("/", "~1").replaceAll(":", "~2")).join(" / ");
}

// SA resolves nested plans after their containing rectangle is known.
async function optimizeSaRecursive(modules, config = {}, signal, phantoms = [], scopePath = ["top"],
    context = { ruleSnapshots: new WeakMap(), cadence: { lastYield: performance.now() } }) {
    await recursiveCheckpoint(signal, context);
    throwIfOptimizationAborted(signal);
    const mods = applyInsideFrontageDemand(modules, config, phantoms, context);
    const insideSpecs = new Map();
    const declared = new Set();
    for (const module of mods) {
        const id = String(module.id);
        declared.add(id);
        if (module.inside?.modules?.length) insideSpecs.set(id, module.inside);
        // These private records cross the worker boundary. Descendants stay
        // with the orchestrator until their own parent rectangle is known.
        delete module.inside;
    }
    const settings = scopeSaSettings(config, null, context);
    const allowLeafFrontageRepair = insideSpecs.size === 0 && Object.hasOwn(settings, "_physicalParentWalls")
        && settings._physicalParentWalls === true;
    const raw = await _wsa(mods, settings, signal, phantoms, context.cadence, allowLeafFrontageRepair);
    await recursiveCheckpoint(signal, context);
    const rooms = raw.layout
        .map(r => ({ ...r, name: r.id }));

    // Every declaration shadows farther scopes even when its rectangle is
    // deliberately excluded as its own children's external neighbor.
    const visible = new Map();
    if (insideSpecs.size) {
        for (const room of rooms) if (!visible.has(String(room.id))) visible.set(String(room.id), room);
        for (const phantom of phantoms) {
            const id = String(phantom.id);
            if (!declared.has(id) && !visible.has(id)) visible.set(id, phantom);
        }
    }
    if (insideSpecs.size) for (const room of rooms) {
        const inside = insideSpecs.get(String(room.id));
        if (!inside) continue;
        await recursiveCheckpoint(signal, context);
        const children = inside.modules.map(module => snapshotScopeRoom(module, context));
        const childIds = new Set(children.map(module => String(module.id)));
        const wanted = children.some(module => module.inside?.modules?.length)
            ? null : referencedExteriorIds(children, context);
        const outerRooms = [];
        const append = (id, candidate) => {
            if (candidate && id !== String(room.id) && !childIds.has(id)) outerRooms.push(candidate);
        };
        if (wanted) {
            for (const id of wanted) append(id, visible.get(id));
        } else {
            for (const [id, candidate] of visible) append(id, candidate);
        }
        const toInner = (p) => {
            const pCX = Number.isFinite(p.centerX) ? p.centerX : p.x + p.w / 2;
            const pCY = Number.isFinite(p.centerY) ? p.centerY : p.y + p.h / 2;
            return {
                id: p.id,
                x: Number.isFinite(p.x) ? p.x - room.x : undefined,
                y: Number.isFinite(p.y) ? p.y - room.y : undefined,
                w: p.w,
                h: p.h,
                centerX: pCX - room.x,
                centerY: pCY - room.y,
            };
        };
        const innerPhantoms = outerRooms.map(toInner);
        const innerModules = resolveCrossBoundaryConnects(children, outerRooms, room, inside.config, context, config);
        room.inside = await optimizeSaRecursive(
            innerModules,
            { ...scopeSaSettings(inside.config, settings, context), canvasW: room.w, canvasH: room.h, _physicalParentWalls: true, algo: "sa" },
            signal,
            innerPhantoms,
            [...scopePath, room.id],
            context,
        );
    }

    await recursiveCheckpoint(signal, context);
    const path = reportScopePath(scopePath);
    const localScores = raw.ruleScores;
    const localScope = {
        path,
        totalCost: localScores.totalCost,
        topologicalPenalty: localScores.topologicalPenalty,
        reportedPenalty: localScores.reportedPenalty,
        unreportedTopologicalPenalty: localScores.unreportedTopologicalPenalty,
        rules: attachDominanceHints(localScores.rules, path),
    };
    const scopes = [localScope];
    for (const room of rooms) {
        for (const childScope of room.inside?.ruleReport?.scopes ?? []) scopes.push(childScope);
    }
    await recursiveCheckpoint(signal, context);

    return {
        schemaVersion: 1,
        algo: "sa",
        cost: raw.cost,
        breakdown: raw.breakdown,
        geometryViolations: raw.geometryViolations ?? 0,
        unsatisfied: raw.unsatisfied ?? [],
        rooms,
        warnings: [],
        ruleReport: {
            availability: "available",
            metric: "sa-normalized-delivered-cost",
            percentBasis: "scope-total-cost",
            weightSemantics: localScores.weightSemantics,
            dominanceHintBasis: "shared-room-current-penalty-magnitude-correlation",
            dominanceHintLimit: DOMINANCE_HINT_LIMIT,
            scopes,
        },
    };
}

// Structured clone only transfers enumerable own fields. Project the parsed
// scope graph during dispatch so supported hidden bounds reach the worker.
// Shared modules, configs and insideBlocks keep their identity. Other values
// pass through to the native serializer, including its ordinary clone errors.
function gridWorkerPlan(parsed) {
    const views = new WeakMap();
    let prepareLimits;
    function view(source, fields, project = null, isDeclaration = false) {
        if (source == null || typeof source !== "object") return source;
        if (views.has(source)) return views.get(source);
        const copy = Array.isArray(source) ? new Array(source.length) : Object.create(null);
        views.set(source, copy);
        const keys = new Set([...Object.keys(source), ...fields]);
        for (const key of keys) {
            // Only a compiled scope or room publishes a size operand. Other
            // declaration fields keep native enumerability until needed.
            const enumerable = isDeclaration ? key !== "areaMin" && key !== "sideMax"
                && Object.prototype.propertyIsEnumerable.call(source, key) : key in source;
            Object.defineProperty(copy, key, { configurable: true, enumerable, get() {
                if (prepareLimits) {
                    const prepare = prepareLimits;
                    prepareLimits = null;
                    prepare();
                    return copy[key];
                }
                const value = source[key];
                const captured = project ? project(key, value) : value;
                // An earlier bound getter may have supplied this field. Absent
                // optional keys stay out of an ordinary native worker packet.
                Object.defineProperty(copy, key, { enumerable: key in source || value !== undefined, value: captured });
                return captured;
            } });
        }
        return copy;
    }
    function declaration(source) {
        // A shared receiver can be both a room and another scope's config.
        // Defer both bounds on the same record; each role reads its own keys.
        return view(source, ["areaMin", "sideMax", "inside", "seed"], (field, value) =>
            field === "inside" ? scope(value) : value, true);
    }
    function scope(source) {
        return view(source, ["config", "modules"], (field, value) => {
            if (field === "config") return declaration(value);
            if (field === "modules") return view(value, [], (key, module) => declaration(module));
            if (field === "insideBlocks") return view(value, [], (key, block) => scope(block));
            return value;
        });
    }
    const root = scope(parsed);
    // Inside postMessage's first read, follow grid compilation order regardless
    // of source key order. All sibling room floors precede the next scope,
    // and inside refinement visits scopes breadth first. The views above let
    // structured clone reuse those exact bindings and original-receiver reads.
    prepareLimits = () => {
        // Public grid execution fixes its starting stream before compileRooms
        // observes a bound. Reuse that seed even if a later getter edits it.
        void root.config?.seed;
        const queue = [root], visited = new Set(queue);
        for (const level of queue) {
            const rooms = level.modules ?? [];
            if (level !== root && !rooms.length) continue;
            const config = level.config;
            if (config) { void config.areaMin; void config.sideMax; }
            for (const room of rooms) {
                void room.areaMin;
                const child = room.inside;
                if (child && !visited.has(child)) { visited.add(child); queue.push(child); }
            }
        }
    };
    return root;
}

function runGridInWorker(parsed, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Optimization aborted", "AbortError"));
            return;
        }
        const worker = new Worker(new URL("grid_worker.js", document.baseURI));
        let settled = false;
        const finish = (settle, value) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", abort);
            worker.onmessage = null;
            worker.onerror = null;
            worker.onmessageerror = null;
            worker.terminate();
            settle(value);
        };
        const abort = () => finish(reject, new DOMException("Optimization aborted", "AbortError"));
        worker.onmessage = ({ data }) => {
            if (data !== null && typeof data === "object") {
                const hasResult = Object.hasOwn(data, "result");
                const hasError = Object.hasOwn(data, "error");
                if (hasResult && !hasError && data.result !== null && typeof data.result === "object") {
                    return finish(resolve, data.result);
                }
                if (hasError && !hasResult) {
                    const message = typeof data.error === "string" && data.error || "Grid worker failed";
                    return finish(reject, new Error(message));
                }
            }
            finish(reject, new Error("Invalid grid worker response"));
        };
        worker.onerror = event => finish(reject, new Error(event.message || "Grid worker failed"));
        worker.onmessageerror = () => finish(reject, new Error("Grid worker result could not be decoded"));
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) return abort();
        try {
            worker.postMessage(gridWorkerPlan(parsed));
        } catch (error) {
            finish(reject, error);
        }
    });
}

async function optimizeParsed(parsed, signal) {
    throwIfOptimizationAborted(signal);
    const config = parsed.config ?? {};
    const algo = config.algo ?? "sa";
    if (algo === "sa") {
        const result = await optimizeSaRecursive(parsed.modules, config, signal);
        throwIfOptimizationAborted(signal);
        result.warnings = [...(parsed.warnings || []), ...(result.warnings || [])];
        throwIfOptimizationAborted(signal);
        return result;
    }
    if (algo !== "grid") throw new Error(`Unknown optimization algorithm: ${String(algo)}`);
    if (typeof Worker !== "undefined" && typeof document !== "undefined") {
        return runGridInWorker(parsed, signal);
    }
    const { optimizeGrid: runGrid, gridResultToLayout: adaptGrid } = gridApi();
    const raw = runGrid(parsed);
    throwIfOptimizationAborted(signal);
    if (raw.error) {
        throw new Error(raw.error);
    }
    const result = adaptGrid(raw, parsed.warnings || []);
    throwIfOptimizationAborted(signal);
    return result;
}

// Programmatic entry point used by scripts. Missing `algo` selects SA.
async function optimizeRecursive(modules, config = {}, signal, phantoms = []) {
    throwIfOptimizationAborted(signal);
    if ((config.algo ?? "sa") === "sa") {
        return optimizeSaRecursive(modules, config, signal, phantoms);
    }
    return optimizeParsed({ modules, config, warnings: [], errors: [] }, signal);
}

if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        stripComments,
        optimizeRecursive,
        optimizeParsed,
        optimizeSaRecursive,
        attachDominanceHints,
    };
}
