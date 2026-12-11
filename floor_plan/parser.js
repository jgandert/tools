const VALID_DIRS = new Set(["north", "south", "east", "west", "edge"]);
const DSL_RULE_VERBS = ["connect", "close", "far", "at", "not_at", "enclosed"];
const DSL_RULE_OPTIONS = new Set(["weight", "required"]);
const DSL_CONNECT_OPTIONS = new Set(["weight", "cwl", "required"]);
const DSL_DIRECTION_HINTS = new Set([...VALID_DIRS, "required"]);

const SA_ADVISORY_WEIGHT_WARNING = "SA advisory weight=N uses compressed target N <= 1 ? N : min(1 + log2(N), 25), then effective weight 1 + (target - 1) * min(initial_t / T / 100, 1). At T=initial_t, only 1% of target's offset from 1 applies; target is reached at T <= initial_t / 100. weight=5 therefore targets 3.322, starts at 1.023, and final per-rule scores use 3.322. required bypasses compression and ramp.";

const FEASIBILITY_WARNING_CODES = {
    areaOverflow: "FEASIBILITY_AREA_OVERFLOW",
    insideFrontage: "FEASIBILITY_INSIDE_FRONTAGE",
    requiredAtConflict: "FEASIBILITY_REQUIRED_AT_CONFLICT",
};

const FEASIBILITY_EPSILON = 1e-6;

const RESERVED_KEYWORDS = new Set([
    "canvas", "ratio_max", "area_min", "side_min", "side_max", "cwl", "cwc",
    "seed", "iter", "k", "cooling_rate", "initial_t", "min_t", "algo", "shapes",
    "room", "inside", "any",
    "connect", "close", "far", "at", "not_at", "enclosed",
]);

// Suggestions only need to distinguish distances up to the cutoff. Restrict
// each row to that diagonal band and saturate larger values instead of letting
// long identifiers overflow a byte-sized distance buffer.
function levenshtein(a, b, maxDistance = 2) {
    if (a === b) {
        return 0;
    }
    const lenA = a.length;
    const lenB = b.length;
    const limit = maxDistance + 1;
    if (Math.abs(lenA - lenB) > maxDistance) {
        return limit;
    }
    if (!lenA || !lenB) {
        return Math.min(lenA || lenB, limit);
    }

    let row0 = new Uint32Array(lenB + 1).fill(limit);
    let row1 = new Uint32Array(lenB + 1).fill(limit);

    for (let i = 0; i <= Math.min(lenB, maxDistance); i++) {
        row0[i] = i;
    }

    for (let i = 1; i <= lenA; i++) {
        const start = Math.max(1, i - maxDistance);
        const end = Math.min(lenB, i + maxDistance);
        row1[start - 1] = start === 1 ? Math.min(i, limit) : limit;
        let minimum = row1[start - 1];
        for (let j = start; j <= end; j++) {
            row1[j] = Math.min(
                row1[j - 1] + 1,
                row0[j] + 1,
                row0[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
                limit,
            );
            minimum = Math.min(minimum, row1[j]);
        }
        if (minimum > maxDistance) {
            return limit;
        }
        if (end < lenB) {
            row1[end + 1] = limit;
        }
        [row0, row1] = [row1, row0];
    }

    return row0[lenB];
}

function suggestCorrections(token, keywords, maxDistance = 2) {
    let nearest;
    let nearestDistance = maxDistance + 1;

    for (const kw of keywords) {
        if (Math.abs(token.length - kw.length) > maxDistance) {
            continue;
        }

        const dist = levenshtein(token, kw, maxDistance);
        // All callers display one suggestion. A strict comparison preserves
        // the first declared candidate when several names are equally near.
        if (dist < nearestDistance) {
            nearest = kw;
            nearestDistance = dist;
            if (dist === 0) {
                break;
            }
        }
    }

    return nearest === undefined ? [] : [nearest];
}

function stripDslLineComments(line) {
    const hashIdx = line.indexOf("#");
    const slashIdx = line.indexOf("//");

    if (hashIdx === -1 && slashIdx === -1) {
        return line;
    }

    if (hashIdx !== -1 && slashIdx !== -1) {
        return line.substring(0, Math.min(hashIdx, slashIdx));
    }

    const idx = hashIdx !== -1 ? hashIdx : slashIdx;
    return line.substring(0, idx);
}

function hasRampedAdvisoryWeight(modules) {
    return modules.some(module => {
        const localMatch = (module.rules ?? []).some(rule => !rule.required
            && Number.isFinite(rule.weight)
            && rule.weight !== 1);
        return localMatch || hasRampedAdvisoryWeight(module.inside?.modules ?? []);
    });
}

function finitePositive(value) {
    return Number.isFinite(value) && value > 0;
}

function formatMeasure(value) {
    const rounded = Math.round(value * 10) / 10;
    if (value > 0 && rounded === 0) {
        return String(Number(value.toPrecision(2)));
    }
    return String(rounded);
}

function formatRatio(value) {
    return String(Math.round(value * 1000) / 1000);
}

function normalizeDirections(dir) {
    if (dir === undefined) {
        return [];
    }
    return Array.isArray(dir) ? dir : String(dir).split(" ").filter(Boolean);
}

function requestedMinimumSide(module) {
    if (finitePositive(module.w) && finitePositive(module.h)) {
        return Math.min(module.w, module.h);
    }
    if (!finitePositive(module.area)) {
        return 0;
    }
    if (finitePositive(module.ratio)) {
        const ratio = Math.max(module.ratio, 1 / module.ratio);
        return Math.sqrt(module.area / ratio);
    }
    if (finitePositive(module.ratioMax)) {
        return Math.sqrt(module.area / module.ratioMax);
    }
    return 0;
}

function requestedMaximumSide(module) {
    if (finitePositive(module.w) && finitePositive(module.h)) {
        return Math.max(module.w, module.h);
    }
    if (!finitePositive(module.area)) {
        return 0;
    }
    if (finitePositive(module.ratio)) {
        const ratio = Math.max(module.ratio, 1 / module.ratio);
        return Math.sqrt(module.area * ratio);
    }
    if (finitePositive(module.ratioMax)) {
        return Math.sqrt(module.area * module.ratioMax);
    }
    return 0;
}

function crossBoundaryFrontageRequirement(module, rule, config) {
    const cwl = rule.cwl ?? config.cwl;
    const sideMin = module.sideMin ?? (config.sideMinFlexible ? 0 : config.sideMin);
    return Math.max(finitePositive(cwl) ? cwl : 0, finitePositive(sideMin) ? sideMin : 0, requestedMinimumSide(module));
}

function collectRequiredAtWarnings(module, roomPath) {
    const requiredDirections = new Set();
    for (const rule of module.rules ?? []) {
        if (rule.type !== "at" || !rule.required || rule.subjectAny) {
            continue;
        }
        for (const dir of normalizeDirections(rule.dir)) {
            requiredDirections.add(dir);
        }
    }

    const warnings = [];
    const opposingPairs = [
        ["north", "south", "height"],
        ["east", "west", "width"],
    ];
    for (const [first, second, dimension] of opposingPairs) {
        if (!requiredDirections.has(first) || !requiredDirections.has(second)) {
            continue;
        }
        warnings.push(
            `[${FEASIBILITY_WARNING_CODES.requiredAtConflict}] ${roomPath}: opposing required constraints `
            + `at ${first} required and at ${second} required force this room to span full scope ${dimension}; `
            + "treat them as contradictory directional intent unless full-span geometry is deliberate.",
        );
    }
    return warnings;
}

function groupFrontageByTarget(parent, containingIds) {
    const inside = parent.inside;
    const localIds = new Set(inside.modules.map(child => child.id));
    const allTargetCache = new Map();
    const anyTargetCache = new Map();
    const byTargetSet = new Map();
    const byTarget = new Map();
    const byChild = new Map();
    let subjectGroupOrder = 0;

    function findGroup(rule) {
        const cache = rule.any ? anyTargetCache : allTargetCache;
        if (cache.has(rule.target)) {
            return cache.get(rule.target);
        }
        const distinct = new Set(Array.isArray(rule.target) ? rule.target : [rule.target]);
        // A target-any rule can use different walls or a local alternative.
        const targets = rule.any && distinct.size > 1 ? [] : [...distinct].filter(target =>
            target !== parent.id && !localIds.has(target) && containingIds.has(target));
        let group = null;
        if (targets.length) {
            const key = JSON.stringify([...targets].sort());
            group = byTargetSet.get(key);
            if (!group) {
                group = { id: byTargetSet.size, mandatory: new Map(), subjectGroups: new Map(), bounds: [] };
                byTargetSet.set(key, group);
                for (const target of targets) {
                    if (!byTarget.has(target)) {
                        byTarget.set(target, []);
                    }
                    byTarget.get(target).push(group);
                }
            }
        }
        cache.set(rule.target, group);
        return group;
    }

    for (const child of inside.modules) {
        const mandatoryGroups = [];
        for (const rule of child.rules ?? []) {
            if (rule.type !== "connect" || !rule.crossBoundary || !rule.required) {
                continue;
            }
            const demand = crossBoundaryFrontageRequirement(child, rule, inside.config);
            if (!rule.subjectAny && demand === 0) {
                continue;
            }
            const group = findGroup(rule);
            if (!group) {
                continue;
            }
            if (rule.subjectAny) {
                if (!group.subjectGroups.has(rule.subjectGroupId)) {
                    group.subjectGroups.set(rule.subjectGroupId, { order: subjectGroupOrder++, candidates: new Map() });
                }
                group.subjectGroups.get(rule.subjectGroupId).candidates.set(child.id, demand);
            } else {
                const previous = group.mandatory.get(child.id);
                if (previous === undefined) {
                    mandatoryGroups.push(group);
                }
                group.mandatory.set(child.id, Math.max(previous ?? 0, demand));
            }
        }
        if (mandatoryGroups.length) {
            byChild.set(child.id, mandatoryGroups);
        }
    }
    return { byTarget, byChild };
}

function frontageBoundForGroups(groups) {
    const bound = { totalDemand: 0, subjectAnyDemand: 0 };
    if (!groups.some(group => group.subjectGroups.size)) {
        return bound;
    }
    let mandatory = groups[0].mandatory;
    if (groups.length > 1) {
        // Merge only the sets that require this target. The map is released after this bound.
        mandatory = new Map();
        for (const group of groups) {
            for (const [id, demand] of group.mandatory) {
                mandatory.set(id, Math.max(mandatory.get(id) ?? 0, demand));
            }
        }
    }
    // A child can satisfy several subject-any groups with the same frontage.
    // Only the largest of their minimum additional demands is guaranteed.
    for (const group of groups) {
        for (const choice of group.subjectGroups.values()) {
            let cheapest = Infinity;
            for (const [id, demand] of choice.candidates) {
                const incremental = Math.max(0, demand - (mandatory.get(id) ?? 0));
                cheapest = Math.min(cheapest, incremental);
            }
            if (cheapest > bound.subjectAnyDemand || (cheapest === bound.subjectAnyDemand
                && bound.limitingSubjectAny && choice.order < bound.limitingSubjectAny.order)) {
                bound.subjectAnyDemand = cheapest;
                bound.limitingSubjectAny = choice;
            }
        }
    }
    return bound;
}

// Both summation and reporting follow child declaration order. Keep the maxima
// for one child at a time when its rules participate in overlapping target sets.
function visitFrontageByChild(byChild, visit) {
    for (const [id, groups] of byChild) {
        const byBound = new Map();
        for (const group of groups) {
            const demand = group.mandatory.get(id);
            for (const bound of group.bounds) {
                byBound.set(bound, Math.max(byBound.get(bound) ?? 0, demand));
            }
        }
        for (const [bound, demand] of byBound) {
            visit(bound, demand, id);
        }
    }
}

function collectInsideFrontageWarnings(parent, parentPath, containingPath, containingIds) {
    const parentMaximum = requestedMaximumSide(parent);
    if (!finitePositive(parentMaximum)) {
        return [];
    }
    const { byTarget, byChild } = groupFrontageByTarget(parent, containingIds);
    const boundsByGroups = new Map();
    const boundsByTarget = new Map();
    for (const [target, groups] of byTarget) {
        // Targets covered by the same sets share a bound, even for wide named lists.
        const key = JSON.stringify(groups.map(group => group.id));
        if (!boundsByGroups.has(key)) {
            const bound = frontageBoundForGroups(groups);
            boundsByGroups.set(key, bound);
            for (const group of groups) {
                group.bounds.push(bound);
            }
        }
        boundsByTarget.set(target, boundsByGroups.get(key));
    }
    visitFrontageByChild(byChild, (bound, demand) => { bound.totalDemand += demand; });
    const exceeded = [];
    for (const bound of boundsByGroups.values()) {
        bound.totalDemand += bound.subjectAnyDemand;
        if (bound.totalDemand > parentMaximum + FEASIBILITY_EPSILON) {
            bound.children = [];
            exceeded.push(bound);
        }
    }
    if (!exceeded.length) {
        return [];
    }
    visitFrontageByChild(byChild, (bound, demand, id) => {
        if (bound.children) {
            bound.children.push(`${parentPath} / ${id}=${formatMeasure(demand)} cm`);
        }
    });
    for (const bound of exceeded) {
        if (bound.limitingSubjectAny) {
            const paths = Array.from(bound.limitingSubjectAny.candidates.keys(), id => `${parentPath} / ${id}`);
            bound.children.push(`any [${paths.join(", ")}] adds at least ${formatMeasure(bound.subjectAnyDemand)} cm`);
        }
        bound.childText = bound.children.join(", ");
    }
    const parentConstraint = finitePositive(parent.w) && finitePositive(parent.h)
        ? `fixed ${formatMeasure(parent.w)}x${formatMeasure(parent.h)} cm dimensions`
        : finitePositive(parent.ratio)
            ? `area=${formatMeasure(parent.area)} cm² and ratio=${formatRatio(parent.ratio)}`
            : `area=${formatMeasure(parent.area)} cm² and ratio_max=${formatRatio(parent.ratioMax)}`;
    const warnings = [];
    for (const [target, bound] of boundsByTarget) {
        if (bound.children) {
            warnings.push(
                `[${FEASIBILITY_WARNING_CODES.insideFrontage}] ${parentPath}: required cross-boundary frontage for `
                + `[${bound.childText}] targeting [${containingPath} / ${target}] needs at least `
                + `${formatMeasure(bound.totalDemand)} cm on one parent wall, but ${parentConstraint} allow at most `
                + `${formatMeasure(parentMaximum)} cm; shortfall ${formatMeasure(bound.totalDemand - parentMaximum)} cm. `
                + "Each child's bound uses the largest of cwl, non-flexible side_min, and the minimum side from explicit dimensions or requested area with ratio or ratio_max.",
            );
        }
    }
    return warnings;
}

function collectScopeFeasibilityWarnings(modules, scopePath, isSa, warnings) {
    let roomIds;
    for (const module of modules) {
        const roomPath = `${scopePath} / ${module.id}`;
        for (const warning of collectRequiredAtWarnings(module, roomPath)) {
            warnings.add(warning);
        }
        // Grid ignores directional pins inside a room. Its multipart rooms also have no SA wall bound.
        if (isSa && module.inside?.modules?.length) {
            roomIds ??= new Set(modules.map(room => room.id));
            for (const warning of collectInsideFrontageWarnings(module, roomPath, scopePath, roomIds)) {
                warnings.add(warning);
            }
            collectScopeFeasibilityWarnings(module.inside.modules, roomPath, isSa, warnings);
        }
    }
}

function collectAreaOverflowWarning(modules, config) {
    if (config.canvasFlexible || !finitePositive(config.canvasW) || !finitePositive(config.canvasH)) {
        return [];
    }
    const requested = modules.filter(module => finitePositive(module.area));
    const totalArea = requested.reduce((sum, module) => sum + module.area, 0);
    const canvasArea = config.canvasW * config.canvasH;
    if (totalArea <= canvasArea + FEASIBILITY_EPSILON) {
        return [];
    }
    const roomPaths = requested.map(module => `top / ${module.id}`);
    return [
        `[${FEASIBILITY_WARNING_CODES.areaOverflow}] top: requested area for [${roomPaths.join(", ")}] totals `
        + `${formatMeasure(totalArea)} cm², but strict canvas ${formatMeasure(config.canvasW)}x${formatMeasure(config.canvasH)} cm `
        + `provides ${formatMeasure(canvasArea)} cm²; shortfall ${formatMeasure(totalArea - canvasArea)} cm².`,
    ];
}

function collectFeasibilityWarnings(modules, config) {
    const isSa = (config.algo ?? "sa") === "sa";
    const warnings = new Set();
    collectScopeFeasibilityWarnings(modules, "top", isSa, warnings);
    if (isSa) {
        for (const warning of collectAreaOverflowWarning(modules, config)) {
            warnings.add(warning);
        }
    }
    return warnings;
}

// Scan physical lines once. Scope statements keep their original locations;
// semantic parsing still waits until the enclosing declarations are complete.
function scanDslScopes(text) {
    const makeScope = () => ({ lines: [], insideBlocks: [], errors: [] });
    const root = makeScope();
    const stack = [{ scope: root }];
    let pending = null;

    const currentScope = () => stack[stack.length - 1].scope;
    const openBlock = (roomId, lineNum) => {
        const block = { roomId, lineNum, scope: makeScope(), unclosed: false };
        currentScope().insideBlocks.push(block);
        stack.push({ scope: block.scope, block });
    };
    const missingBrace = () => {
        // A group may itself be named "inside" (for example `inside enclosed`).
        // Defer this ambiguity to the statement-order semantic scope.
        pending.scope.lines.push({ text: `inside ${pending.roomId}`, lineNum: pending.lineNum,
            insideHeader: pending.roomId });
        pending = null;
    };

    const rawLines = text.split("\n");
    for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex++) {
        const lineNum = lineIndex + 1;
        const line = stripDslLineComments(rawLines[lineIndex]);
        let cursor = 0;
        while (cursor < line.length) {
            let braceIndex = cursor;
            while (braceIndex < line.length && line[braceIndex] !== "{" && line[braceIndex] !== "}") {
                braceIndex++;
            }
            const fragment = line.slice(cursor, braceIndex).trim();
            const brace = line[braceIndex];

            if (pending) {
                if (!fragment && brace === "{") {
                    openBlock(pending.roomId, pending.lineNum);
                    pending = null;
                    cursor = braceIndex + 1;
                    continue;
                }
                if (fragment || brace) {
                    missingBrace();
                }
            }

            const header = fragment.match(/^inside\s+([^\s{}]+)$/);
            if (brace === "{") {
                if (header) {
                    openBlock(header[1], lineNum);
                } else {
                    currentScope().errors.push(`Line ${lineNum}: unexpected '{'; expected 'inside room {'`);
                    if (fragment) {
                        currentScope().lines.push({ text: fragment, lineNum });
                    }
                }
            } else {
                if (header) {
                    pending = { roomId: header[1], lineNum, scope: currentScope() };
                } else if (fragment) {
                    currentScope().lines.push({ text: fragment, lineNum });
                }
                if (brace === "}") {
                    if (pending) {
                        missingBrace();
                    }
                    if (stack.length === 1) {
                        currentScope().errors.push(`Line ${lineNum}: unexpected '}'`);
                    } else {
                        stack.pop();
                    }
                }
            }
            cursor = braceIndex + 1;
        }
    }
    if (pending) {
        missingBrace();
    }
    for (const frame of stack.slice(1)) {
        frame.block.unclosed = true;
    }
    return root;
}

// Global geometry settings an `inside` block inherits from its enclosing scope.
// Canvas dims are excluded on purpose — an inner plan's canvas is the parent room.
// Search/seed settings are excluded too: the orchestrator drives those per level.
const INHERITED_CONFIG_KEYS = ["ratioMax", "areaMin", "sideMin", "sideMinFlexible", "sideMax", "cwl", "cwc", "shapes", "shapeRequired"];

const DSL_NUMERIC_CONFIG_KEYS = {
    ratio_max: "ratioMax", area_min: "areaMin", side_min: "sideMin", side_max: "sideMax",
    cwl: "cwl", cwc: "cwc", seed: "seed", iter: "iter", k: "k", cooling_rate: "cooling_rate",
    initial_t: "initial_t", min_t: "min_t",
};
const DSL_DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const DSL_POSITIVE_NUMBER = { accepts: n => n > 0, expected: "a positive number" };
const DSL_NONNEGATIVE_NUMBER = { accepts: n => n >= 0, expected: "a nonnegative number" };
/** @type {Map<string, { accepts: (value: number, token: string) => boolean, expected: string }>} */
const DSL_NUMBER_DOMAINS = new Map([
    ["area_min", DSL_NONNEGATIVE_NUMBER], ["side_min", DSL_NONNEGATIVE_NUMBER], ["cwl", DSL_NONNEGATIVE_NUMBER],
    ["cwc", { accepts: (n, token) => n >= 0 && isExactDslInteger(n, token), expected: "an exactly representable nonnegative integer" }],
    ["seed", { accepts: isExactDslInteger, expected: "an exactly representable integer" }],
    ["cooling_rate", { accepts: n => n > 0 && n < 1, expected: "a number strictly between 0 and 1" }],
]);

function isExactDslInteger(n, token) {
    if (!Number.isInteger(n)) {
        return false;
    }
    if (Number.isSafeInteger(n) && !/[.eE]/.test(token)) {
        return true;
    }
    const [mantissa, exponent = "0"] = token.split(/[eE]/);
    const digits = mantissa.replace(/[.+-]/g, "").replace(/^0+/, "");
    if (!digits) {
        return true;
    }
    const point = mantissa.indexOf(".");
    const fractionDigits = point < 0 ? 0 : mantissa.length - point - 1;
    const integerEnd = digits.length - fractionDigits + Number(exponent);
    // Every digit right of the shifted decimal point must be zero.
    if (integerEnd < 1 || /[1-9]/.test(digits.slice(integerEnd))) {
        return false;
    }
    if (Number.isSafeInteger(n)) {
        return true;
    }
    // Binary64 also represents some larger integers exactly. Compare their exact digits
    // without expanding an input exponent or constructing an unbounded BigInt.
    const represented = BigInt(Math.abs(n)).toString();
    return integerEnd === represented.length && digits.slice(0, integerEnd).padEnd(integerEnd, "0") === represented;
}

function parseDSL(dslString, _isInside = false, outerScope = new Set(), outerGroups = Object.create(null), outerConfig = {}) {
    return parseDslScope(scanDslScopes(dslString), _isInside, outerScope, outerGroups, outerConfig);
}

function parseDslScope(scope, _isInside, outerScope, outerGroups, outerConfig) {
    const errors = [...scope.errors];
    const warnings = [];
    const { lines, insideBlocks } = scope;

    const config = {};
    for (const key of INHERITED_CONFIG_KEYS) {
        if (Object.hasOwn(outerConfig, key) && outerConfig[key] !== undefined) {
            config[key] = outerConfig[key];
        }
    }

    const modulesMap = Object.create(null);
    const declaredRooms = new Set();
    const groups = Object.create(null);
    let subjectGroupCounter = 0;

    const parseNum = (str, lineNum, label) => {
        const n = typeof str === "string" && DSL_DECIMAL.test(str) ? Number(str) : NaN;
        const underflows = n === 0 && /[1-9]/.test(str.split(/[eE]/, 1)[0]);
        if (!Number.isFinite(n) || underflows) {
            errors.push(`Line ${lineNum}: '${label}' expects a finite, representable decimal number, got '${str}'`);
            return;
        }
        const domain = DSL_NUMBER_DOMAINS.get(label) ?? DSL_POSITIVE_NUMBER;
        if (!domain.accepts(n, str)) {
            errors.push(`Line ${lineNum}: '${label}' expects ${domain.expected}, got '${str}'`);
            return;
        }
        return n;
    };

    const parseRatio = (str, lineNum, label) => {
        const parts = str.split(":");
        if (parts.length > 2) {
            errors.push(`Line ${lineNum}: '${label}' expects one number or a pair A:B, got '${str}'`);
            return;
        }
        const n = parseNum(parts[0], lineNum, label);
        const d = parts.length === 2 ? parseNum(parts[1], lineNum, label) : 1;
        if (n === undefined || d === undefined) {
            return;
        }
        const value = label === "ratio_max" ? Math.max(n, d) / Math.min(n, d) : n / d;
        if (!finitePositive(value)) {
            errors.push(`Line ${lineNum}: '${label}' ratio '${str}' is outside the representable range`);
            return;
        }
        return value;
    };

    const parseDimensions = (parts, lineNum, label) => {
        if (parts.length !== 2) {
            errors.push(`Line ${lineNum}: '${label}' expects exactly two dimensions`);
            return;
        }
        const w = parseNum(parts[0], lineNum, label + " width");
        const h = parseNum(parts[1], lineNum, label + " height");
        if (w === undefined || h === undefined) {
            return;
        }
        const area = w * h;
        if (!finitePositive(area)) {
            errors.push(`Line ${lineNum}: '${label}' dimensions give an area outside the representable range`);
            return;
        }
        return { w, h, area };
    };

    const parseRuleOptions = (tokens, type, lineNum) => {
        const options = { weight: 1, required: false, cwl: undefined };
        const known = type === "connect" ? DSL_CONNECT_OPTIONS : DSL_RULE_OPTIONS;
        for (const token of tokens) {
            if (token === "required") {
                options.required = true;
                continue;
            }
            const eq = token.indexOf("=");
            if (eq < 1) {
                const hints = suggestCorrections(token, ["required"]);
                errors.push(`Line ${lineNum}: unexpected rule parameter '${token}'` +
                    (hints.length ? ` — did you mean '${hints[0]}'?` : ""));
                continue;
            }
            const rawKey = token.slice(0, eq);
            const key = rawKey === "w" ? "weight" : rawKey;
            if (key === "required") {
                errors.push(`Line ${lineNum}: use the bare 'required' flag without a value`);
            } else if (known.has(key)) {
                const value = parseNum(token.slice(eq + 1), lineNum, key);
                if (value !== undefined) {
                    options[key] = value;
                }
            } else {
                const hints = suggestCorrections(key, known);
                warnings.push(`Line ${lineNum}: unknown parameter '${key}'` +
                    (hints.length ? ` — did you mean '${hints[0]}'?` : ""));
            }
        }
        return options;
    };

    const hasSubject = name => declaredRooms.has(name) || Object.hasOwn(groups, name)
        || outerScope.has(name) || Object.hasOwn(outerGroups, name);

    const resolveIds = name => {
        if (Object.hasOwn(groups, name)) {
            return groups[name];
        }
        if (!declaredRooms.has(name) && Object.hasOwn(outerGroups, name)) {
            return outerGroups[name];
        }
        return [name];
    };

    const validateIds = (ids, lineNum, role) => {
        for (const id of ids) {
            if (!declaredRooms.has(id) && !outerScope.has(id)) {
                const known = new Set([...declaredRooms, ...outerScope, ...Object.keys(groups), ...Object.keys(outerGroups)]);
                const suggestions = suggestCorrections(id, known);
                errors.push(
                    `Line ${lineNum}: ${role} '${id}' is not a declared room` +
                    (suggestions.length ? ` — did you mean '${suggestions[0]}'?` : ""),
                );
            }
        }
    };

    // Bare groups retain their definition-time array. Explicit subjects and exclusions
    // form ordered sets, while explicit targets retain their source multiplicity.
    const readOperand = (text, role, lineNum) => {
        const startsList = text.startsWith("[");
        const end = startsList ? text.indexOf("]") : -1;
        if (end < 0) {
            const wordEnd = text.search(/\s/);
            const name = wordEnd < 0 ? text : text.slice(0, wordEnd);
            if (startsList && (role !== "subject" || !hasSubject(name))) {
                errors.push(`Line ${lineNum}: unclosed '[' in ${role} list`);
                return;
            }
            return { ids: resolveIds(name), rest: wordEnd < 0 ? "" : text.slice(wordEnd).trimStart(), inline: false };
        }
        const list = text.slice(1, end).trim();
        const complement = /^all\s+but(?:\s+|$)/.exec(list);
        const names = complement ? list.slice(complement[0].length) : list;
        const unique = role === "subject" || complement ? new Set() : undefined;
        let ids = [];
        let hasName = false;
        for (const part of names ? names.split(",") : []) {
            const name = part.trim();
            if (!name) {
                if (!unique) {
                    errors.push(`Line ${lineNum}: missing name in ${role} list`);
                }
                continue;
            }
            hasName = true;
            for (const id of resolveIds(name)) {
                if (unique) {
                    unique.add(id);
                } else {
                    ids.push(id);
                }
            }
        }
        if (complement) {
            if (!hasName) {
                errors.push(`Line ${lineNum}: 'all but' expects an exclusion`);
            }
            validateIds(unique, lineNum, "exclusion");
            ids = [...declaredRooms].filter(id => !unique.has(id));
        } else if (unique) {
            ids = [...unique];
        }
        return { ids, rest: text.slice(end + 1).trimStart(), inline: true };
    };

    // Resolve group terms in declaration order. Unknown names remain room literals
    // for validation in the scope where the group is used.
    const parseGroupExpr = (expr, lineNum) => {
        const members = new Set();
        for (const rawTerm of expr.split("+")) {
            const term = rawTerm.trim();
            if (!term) {
                errors.push(`Line ${lineNum}: empty term in group expression`);
                continue;
            }
            let names;
            if (term.startsWith("[") && term.endsWith("]")) {
                names = term.slice(1, -1).split(",").map(name => name.trim()).filter(Boolean);
            } else if (term.includes("[") || term.includes("]") || term.includes(",")) {
                errors.push(`Line ${lineNum}: cannot parse group term '${term}' — expected '[a, b]' or a group/room name`);
                continue;
            } else {
                names = [term];
            }
            for (const name of names) {
                for (const id of resolveIds(name)) {
                    members.add(id);
                }
            }
        }
        return [...members];
    };

    const compileRule = (line, cmd, lineNum) => {
        const errorStart = errors.length;
        const subjectAny = cmd === "any";
        const groupId = subjectAny ? subjectGroupCounter++ : undefined;
        const subjectText = subjectAny ? line.slice(cmd.length).trimStart() : line;
        if (!subjectText) {
            errors.push(`Line ${lineNum}: 'any' expects a subject`);
            return;
        }
        if (!subjectAny && !line.startsWith("[") && !hasSubject(cmd)) {
            const known = new Set([...RESERVED_KEYWORDS, ...declaredRooms, ...outerScope, ...Object.keys(groups), ...Object.keys(outerGroups)]);
            const hints = suggestCorrections(cmd, known);
            errors.push(`Line ${lineNum}: unknown directive '${cmd}'` +
                (hints.length ? ` — did you mean '${hints[0]}'?` : ""));
            return;
        }
        const subject = readOperand(subjectText, "subject", lineNum);
        if (!subject) {
            return;
        }
        validateIds(subject.ids, lineNum, "subject");
        for (const id of subject.ids) {
            if (!declaredRooms.has(id) && outerScope.has(id)) {
                errors.push(`Line ${lineNum}: '${id}' is an outer-scope room and cannot be a rule subject inside an inside block`);
            }
        }
        if (subjectAny && !subject.ids.length) {
            errors.push(`Line ${lineNum}: 'any' needs at least one subject`);
        }
        if (!subject.rest) {
            errors.push(`Line ${lineNum}: missing rule verb`);
            return;
        }
        const words = subject.rest.split(/\s+/);
        let verb = words[0];
        let firstArg = 1;
        if (verb === "not") {
            if (words[1] !== "at") {
                errors.push(`Line ${lineNum}: expected 'at' after 'not'`);
                return;
            }
            verb = "not_at";
            firstArg++;
        }
        // Reuse a canonical verb string in every retained rule object.
        const type = DSL_RULE_VERBS.find(name => name === verb);
        if (!type) {
            const verbs = words[1] === "at" ? [...DSL_RULE_VERBS, "not"] : DSL_RULE_VERBS;
            const hints = suggestCorrections(verb, verbs);
            errors.push(`Line ${lineNum}: unknown rule verb '${verb}'` +
                (hints.length ? ` — did you mean '${hints[0]}'?` : ""));
            return;
        }

        let rule;
        let optionTokens = words.slice(firstArg);
        let copyField;
        let crossBoundary = false;
        if (type === "at" || type === "not_at") {
            const optionStart = optionTokens.findIndex(word => word === "required" || word.includes("="));
            const dirs = optionStart < 0 ? optionTokens : optionTokens.slice(0, optionStart);
            optionTokens = optionStart < 0 ? [] : optionTokens.slice(optionStart);
            if (!dirs.length) {
                errors.push(`Line ${lineNum}: '${type}' expects a direction`);
            }
            for (const dir of dirs) {
                if (!VALID_DIRS.has(dir)) {
                    const hints = suggestCorrections(dir, DSL_DIRECTION_HINTS);
                    errors.push(`Line ${lineNum}: unknown direction '${dir}'` +
                        (hints.length ? ` — did you mean '${hints[0]}'?` : ""));
                }
            }
            const dir = dirs.length === 1 ? dirs[0] : dirs;
            rule = { type, dir, weight: 1, required: false, subjectAny };
            if (Array.isArray(rule.dir)) {
                copyField = "dir";
            }
        } else if (type !== "enclosed") {
            const any = optionTokens[0] === "any";
            const start = any ? 1 : 0;
            const first = optionTokens[start];
            if (first === undefined || (!first.startsWith("[") && (first === "required" || first.includes("=")) && !hasSubject(first))) {
                errors.push(`Line ${lineNum}: '${type}' expects a target`);
                return;
            }
            const target = readOperand(optionTokens.slice(start).join(" "), "target", lineNum);
            if (!target) {
                return;
            }
            validateIds(target.ids, lineNum, "target");
            if (any && !target.ids.length) {
                errors.push(`Line ${lineNum}: 'any' needs at least one target`);
            }
            const resolvedTarget = target.ids.length === 1 ? target.ids[0] : target.ids;
            rule = { type, target: resolvedTarget, any, weight: 1, required: false, subjectAny };
            if (target.inline && Array.isArray(rule.target)) {
                copyField = "target";
            }
            crossBoundary = target.ids.some(id => !declaredRooms.has(id) && outerScope.has(id));
            optionTokens = target.rest ? target.rest.split(/\s+/) : [];
        } else {
            rule = { type, weight: 1, required: false, subjectAny };
        }
        const options = parseRuleOptions(optionTokens, type, lineNum);
        if (errors.length !== errorStart) {
            return;
        }

        // A cross-boundary connect keeps its required wall predicate for the solver.
        // Required close/far cannot be enforced across the boundary.
        const downgrade = crossBoundary && type !== "connect" && options.required;
        if (downgrade && subject.ids.length) {
            warnings.push(`Line ${lineNum}: 'required' is not supported on cross-boundary rules and will be ignored`);
        }
        rule.weight = options.weight;
        rule.required = options.required && !downgrade;
        if (crossBoundary) {
            rule.crossBoundary = true;
        }
        if (options.cwl !== undefined) {
            rule.cwl = options.cwl;
        }
        if (groupId !== undefined) {
            rule.subjectGroupId = groupId;
        }

        for (const id of subject.ids) {
            const attached = { ...rule };
            if (copyField) {
                attached[copyField] = rule[copyField].slice();
            }
            modulesMap[id].rules.push(attached);
        }
    };

    for (const { text: line, lineNum, insideHeader } of lines) {
        if (insideHeader !== undefined && ((!Object.hasOwn(groups, "inside") && !Object.hasOwn(outerGroups, "inside"))
            || !DSL_RULE_VERBS.includes(insideHeader))) {
            errors.push(`Line ${lineNum}: 'inside ${insideHeader}' expects an opening '{'`);
            continue;
        }
        const tokens = line.split(/\s+/);
        const cmd = tokens[0];
        const numericSetting = Object.hasOwn(DSL_NUMERIC_CONFIG_KEYS, cmd);

        // A two-token "room =" declares a room whose identifier is "=".
        if (tokens[1] === "=" && (cmd !== "room" || tokens.length > 2)) {
            if (numericSetting || cmd === "canvas" || cmd === "algo" || cmd === "shapes") {
                errors.push(`Line ${lineNum}: '${cmd}' is a global directive and cannot be a group name`);
            } else if (declaredRooms.has(cmd)) {
                errors.push(`Line ${lineNum}: cannot declare group '${cmd}'; a room with that name is already declared in this scope`);
            } else if (tokens.length === 2) {
                errors.push(`Line ${lineNum}: missing right-hand side for group '${cmd}'`);
            } else {
                groups[cmd] = parseGroupExpr(line.substring(line.indexOf("=", cmd.length) + 1), lineNum);
            }
        } else if (cmd === "canvas") {
            if (_isInside) {
                errors.push(`Line ${lineNum}: 'canvas' is not allowed inside an 'inside' block — dimensions come from the parent room`);
                continue;
            }
            const flexible = tokens.at(-1) === "flexible";
            const args = tokens.slice(1, flexible ? -1 : undefined);
            const size = parseDimensions(args.length === 1 ? args[0].split("x") : args, lineNum, cmd);
            if (size) {
                config.canvasW = size.w;
                config.canvasH = size.h;
                config.canvasFlexible = flexible;
            }
        } else if (numericSetting) {
            const flexible = cmd === "side_min" && tokens.length === 3 && tokens[2] === "flexible";
            if (tokens.length !== 2 && !flexible) {
                const syntax = cmd === "side_min" ? "one value, optionally followed by 'flexible'" : "exactly one value";
                errors.push(`Line ${lineNum}: '${cmd}' expects ${syntax}`);
                continue;
            }
            const value = cmd === "ratio_max" ? parseRatio(tokens[1], lineNum, cmd) : parseNum(tokens[1], lineNum, cmd);
            if (value !== undefined) {
                config[DSL_NUMERIC_CONFIG_KEYS[cmd]] = value;
                if (cmd === "side_min") {
                    config.sideMinFlexible = flexible;
                }
            }
        } else if (cmd === "algo") {
            if (_isInside) {
                errors.push(`Line ${lineNum}: 'algo' is not allowed inside an 'inside' block — nested plans use the outer algorithm`);
            } else if (tokens.length !== 2 || (tokens[1] !== "sa" && tokens[1] !== "grid")) {
                errors.push(`Line ${lineNum}: 'algo' expects exactly 'sa' or 'grid', got '${tokens.slice(1).join(" ")}'`);
            } else {
                config.algo = tokens[1];
            }
        } else if (cmd === "shapes") {
            if (tokens.length === 2 && (tokens[1] === "rect" || tokens[1] === "free")) {
                config.shapes = tokens[1];
                config.shapeRequired = false;
            } else {
                errors.push(`Line ${lineNum}: 'shapes' expects exactly 'rect' or 'free', got '${tokens.slice(1).join(" ")}'`);
            }
        } else if (cmd === "shape" && (tokens[1] === "rect" || tokens[1] === "free" || !hasSubject(cmd))) {
            if (tokens.length === 3 && tokens[1] === "rect" && tokens[2] === "required") {
                config.shapes = "rect";
                config.shapeRequired = true;
            } else {
                errors.push(`Line ${lineNum}: the global 'shape' directive expects exactly 'shape rect required'`);
            }
        } else if (cmd === "room") {
            const id = tokens[1];
            if (!id) {
                errors.push(`Line ${lineNum}: 'room' missing name`);
                continue;
            }
            if (RESERVED_KEYWORDS.has(id)) {
                errors.push(`Line ${lineNum}: room name '${id}' is a reserved keyword`);
                continue;
            }
            if (Object.hasOwn(groups, id)) {
                errors.push(`Line ${lineNum}: cannot declare room '${id}'; a group with that name is already declared in this scope`);
                continue;
            }
            if (!declaredRooms.has(id)) {
                declaredRooms.add(id);
                modulesMap[id] = { id, rules: [] };
            }
            const m = modulesMap[id];
            for (const token of tokens.slice(2)) {
                const eq = token.indexOf("=");
                if (eq < 1) {
                    errors.push(`Line ${lineNum}: room '${id}' expects a key=value parameter, got '${token}'`);
                    continue;
                }
                const key = token.slice(0, eq);
                const val = token.slice(eq + 1);
                if (key === "area") {
                    if (val.includes("x")) {
                        const size = parseDimensions(val.split("x"), lineNum, key);
                        if (size) {
                            Object.assign(m, size);
                        }
                    } else {
                        const area = parseNum(val, lineNum, key);
                        if (area !== undefined) {
                            m.area = area;
                            delete m.w;
                            delete m.h;
                        }
                    }
                } else if (key === "ratio" || key === "ratio_max") {
                    const ratio = parseRatio(val, lineNum, key);
                    if (ratio !== undefined) {
                        m[key === "ratio" ? "ratio" : "ratioMax"] = ratio;
                    }
                } else if (key === "area_min" || key === "side_min" || key === "cwc") {
                    const value = parseNum(val, lineNum, key);
                    if (value !== undefined) {
                        m[DSL_NUMERIC_CONFIG_KEYS[key]] = value;
                    }
                } else if (key === "shape") {
                    if (val === "rect:required" || val === "rect" || val === "free") {
                        m.shape = val === "free" ? "free" : "rect";
                        m.shapeRequired = val === "rect:required";
                    } else {
                        errors.push(`Line ${lineNum}: 'shape' expects 'rect', 'free', or 'rect:required', got '${val}'`);
                    }
                } else {
                    const suggestions = suggestCorrections(key, new Set(["area", "area_min", "side_min", "ratio", "ratio_max", "cwc", "shape"]));
                    errors.push(
                        `Line ${lineNum}: unknown room parameter '${key}'` +
                        (suggestions.length ? ` — did you mean '${suggestions[0]}'?` : ""),
                    );
                }
            }

        } else {
            compileRule(line, cmd, lineNum);
        }
    }

    for (const m of Object.values(modulesMap)) {
        if (config.ratioMax !== undefined && m.ratioMax === undefined) {
            m.ratioMax = config.ratioMax;
        }
        if (config.sideMin !== undefined && !config.sideMinFlexible && m.sideMin === undefined) {
            m.sideMin = config.sideMin;
        }
    }

    // Parse inside blocks and attach to their parent rooms
    const parsedInsideBlocks = Object.create(null);
    const firstBlockLines = new Map();
    for (const block of insideBlocks) {
        const { roomId, lineNum } = block;
        if (firstBlockLines.has(roomId)) {
            errors.push(`Line ${lineNum}: duplicate 'inside ${roomId}' block (first declared on line ${firstBlockLines.get(roomId)})`);
            continue;
        }
        firstBlockLines.set(roomId, lineNum);
        if (block.unclosed) {
            errors.push(`Line ${lineNum}: 'inside ${roomId}': unclosed '{' block`);
            continue;
        }
        if (!declaredRooms.has(roomId) || !Object.hasOwn(modulesMap, roomId)) {
            errors.push(`Line ${lineNum}: 'inside ${roomId}': room '${roomId}' is not declared in this scope`);
            continue;
        }
        const inner = parseDslScope(block.scope, true, declaredRooms, groups, config);
        // Prefix inner errors/warnings with context
        for (const e of inner.errors) {
            errors.push(`inside ${roomId}: ${e}`);
        }
        for (const w of inner.warnings) {
            warnings.push(`inside ${roomId}: ${w}`);
        }

        parsedInsideBlocks[roomId] = {
            config: inner.config,
            modules: inner.modules,
            insideBlocks: inner.insideBlocks,
        };
        modulesMap[roomId].inside = parsedInsideBlocks[roomId];
    }

    const modules = Object.values(modulesMap);
    if (!_isInside && errors.length === 0) {
        for (const warning of collectFeasibilityWarnings(modules, config)) {
            warnings.push(warning);
        }
    }
    if (!_isInside && (config.algo ?? "sa") === "sa" && hasRampedAdvisoryWeight(modules)) {
        warnings.push(SA_ADVISORY_WEIGHT_WARNING);
    }

    return {
        config,
        modules,
        errors,
        warnings,
        insideBlocks: parsedInsideBlocks,
    };
}

if (typeof module !== "undefined" && module.exports) {
    module.exports = { parseDSL };
}
