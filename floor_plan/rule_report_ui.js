(function() {
    function verdictLabel(rule) {
        if (rule.satisfied === null) {
            return "conflict exempt";
        }
        return rule.satisfied ? "yes" : "no";
    }

    // Reserve symbols used by both presentations first. Additional symbols
    // in HTML-only distances receive their names as those terms are rendered.
    function symbolNamesForScopes(scopes) {
        const names = new Map(), counts = new Map();
        function name(id) {
            if (typeof id !== "symbol") return;
            if (!names.has(id)) {
                const description = id.description;
                const base = description && /[(),"\\\s\p{Cc}\p{Cs}]/u.test(description)
                    ? `Symbol(${JSON.stringify(description)})` : String(id);
                const count = (counts.get(base) ?? 0) + 1;
                counts.set(base, count);
                names.set(id, count === 1 ? base : `${base}#${count}`);
            }
            return names.get(id);
        }
        for (const scope of scopes) for (const rule of scope.rules) {
            const split = rule.farPenaltyDecomposition;
            if (split) {
                name(split.penaltyWitness?.target);
                name(split.floorWitness?.target);
            }
            for (const hint of rule.dominanceHints ?? []) {
                for (const id of hint.sharedRooms) name(id);
            }
        }
        return name;
    }

    function roomIdFormatter(scopes) {
        let symbolName;
        return (id, quoteStrings = false) => {
            if (typeof id === "symbol") {
                symbolName ??= symbolNamesForScopes(scopes);
                return symbolName(id);
            }
            if (typeof id === "string" && (quoteStrings || !/^[A-Za-z_][A-Za-z\d_-]*$/u.test(id)
                || /^(?:true|false|null|undefined|NaN|Infinity)$/u.test(id))) return JSON.stringify(id);
            if (typeof id === "bigint") return `${id}n`;
            return String(id);
        };
    }

    function dominanceHintText(rule, formatNumber, roomName = roomIdFormatter([{ rules: [rule] }])) {
        if (!rule.dominanceHints) {
            return "";
        }
        if (!rule.dominanceHints.length) {
            return "Magnitude correlation only (not a causal counterfactual): no larger same-room rule penalty found.";
        }
        const hints = rule.dominanceHints.map(hint => `${hint.text} [${hint.ruleId}] ${formatNumber(hint.penalty)} vs ${formatNumber(rule.penalty)} (+${formatNumber(hint.penaltyDifference)}), shared ${hint.sharedRooms.map(id => roomName(id)).join(", ")}`);
        return `Magnitude correlation only (not a causal counterfactual): ${hints.join("; ")}`;
    }

    function weightSemanticsText(semantics, formatNumber) {
        if (!semantics) {
            return "";
        }
        const example = semantics.example;
        return `Weight warning: advisory raw weight N is compressed to target ${semantics.compressedTargetFormula}; during annealing effective weight is ${semantics.annealingEffectiveFormula}. At T=initial_t only ${formatNumber(semantics.initialOffsetFraction * 100)}% of target's offset from 1 applies, and target is reached at T <= initial_t * ${formatNumber(semantics.fullTargetTemperatureFraction)}. Final rows use compressed target weight. Example weight=${example.rawWeight}: target ${formatNumber(example.compressedTargetWeight)}, start ${formatNumber(example.initialEffectiveWeight)}. required uses ${semantics.requiredWeightFormula} and bypasses compression and temperature ramp.`;
    }

    function farWitnessText(witness, roomName) {
        const target = Object.hasOwn(witness, "target") ? `, target ${roomName(witness.target, true)}` : "";
        return `${witness.text} [${witness.memberId}${target}]`;
    }

    function farPenaltyDecompositionText(rule, formatNumber, roomName = roomIdFormatter([{ rules: [rule] }])) {
        const split = rule.farPenaltyDecomposition;
        if (!split) {
            return "";
        }
        // Flatten bounded batches so long target lists do not retain a rope
        // and all of its formatted distance fragments for every target.
        const batches = [], batch = [];
        for (const term of split.floorTerms) {
            batch.push(`${roomName(term.target)}: current center distance ${formatNumber(term.centerDistance)}, max ${formatNumber(term.maximumCenterDistance)} (${term.maximumDistanceBasis.replaceAll("-", " ")})`);
            if (batch.length === 256) {
                batches.push(batch.join("; "));
                batch.length = 0;
            }
        }
        if (batch.length) batches.push(batch.join("; "));
        const distanceLimits = batches.join("; ");
        const witnesses = split.penaltyWitness
            ? ` Current penalty witness: ${farWitnessText(split.penaltyWitness, roomName)}. Floor witness: ${farWitnessText(split.floorWitness, roomName)}.` : "";
        const weightLabel = witnesses ? "floor witness required weight" : "required weight";
        return `Required far penalty split: ${formatNumber(split.irreduciblePenalty)} irreducible floor, ${formatNumber(split.reduciblePenalty)} distance-reducible component, ${formatNumber(rule.penalty)} total penalty. Formula: ${split.penaltyFormula}; ${weightLabel} ${formatNumber(split.requiredWeight)}, scale ${formatNumber(split.penaltyScale)}, ${split.aggregation}. Canvas diagonal ${formatNumber(split.canvasDiagonal)}; ${split.boundedSubjectAssumption}.${witnesses} ${distanceLimits}.`;
    }

    function hasOtherTopology(scope) {
        return Math.abs(scope.unreportedTopologicalPenalty) > 0;
    }

    function renderRuleReportHtml(report, escapeHtml, formatNumber) {
        if (!report) {
            return "";
        }
        if (report.availability !== "available") {
            return `<details class="rule-report"><summary>Per-rule scores</summary><p>${escapeHtml(report.reason || "Per-rule scores unavailable.")}</p></details>`;
        }

        function numberHtml(value, suffix = "") {
            const exact = Object.is(value, -0) ? "-0" : String(value);
            const title = escapeHtml(exact).replaceAll('"', "&quot;");
            return `<span title="${title}">${escapeHtml(String(formatNumber(value)))}${suffix}</span>`;
        }
        const roomName = roomIdFormatter(report.scopes);
        const weightNote = weightSemanticsText(report.weightSemantics, formatNumber);
        const scopeHtml = report.scopes.map(scope => {
            const rows = scope.rules.map(rule => {
                const origin = rule.origin && rule.origin !== "dsl"
                    ? ` <span class="rule-origin">(${escapeHtml(String(rule.origin).replaceAll("-", " "))})</span>`
                    : "";
                const hintText = dominanceHintText(rule, formatNumber, roomName);
                const hintRow = hintText
                    ? `<tr class="rule-dominance-hint"><td colspan="4"><strong>Why not?</strong> ${escapeHtml(hintText)}</td></tr>`
                    : "";
                const farSplitText = farPenaltyDecompositionText(rule, formatNumber, roomName);
                const farSplitRow = farSplitText
                    ? `<tr class="rule-report-note"><td colspan="4">${escapeHtml(farSplitText)}</td></tr>`
                    : "";
                return `<tr><td><code>${escapeHtml(rule.text)}</code>${origin}</td><td>${escapeHtml(verdictLabel(rule))}</td><td class="val">${numberHtml(rule.penalty)}</td><td class="val">${numberHtml(rule.percentOfTotal, "%")}</td></tr>${farSplitRow}${hintRow}`;
            }).join("");
            const body = rows || `<tr><td colspan="4">No scored spatial rules in this scope.</td></tr>`;
            const unreported = hasOtherTopology(scope)
                ? `<p class="rule-report-note">Other topological terms: ${numberHtml(scope.unreportedTopologicalPenalty)}. These include non-rule settings such as <code>cwc</code>.</p>`
                : "";
            return `<h4>${escapeHtml(scope.path)} · total ${numberHtml(scope.totalCost)}</h4><div class="table-container"><table class="breakdown-table rule-report-table"><thead><tr><th>Rule</th><th>Satisfied?</th><th class="val">Penalty</th><th class="val">% total</th></tr></thead><tbody>${body}</tbody></table></div>${unreported}`;
        }).join("");
        return `<details class="rule-report"><summary>Per-rule scores</summary><p class="rule-report-note">Final normalized SA penalties. Percentages use each scope's total cost.</p>${weightNote ? `<p class="rule-report-note">${escapeHtml(weightNote)}</p>` : ""}${scopeHtml}</details>`;
    }

    /**
     * @param {*} report
     * @param {Partial<Pick<Console, "info" | "groupCollapsed" | "log" | "table" | "groupEnd">>} [logger]
     */
    function printRuleReport(report, logger = console) {
        if (!report) {
            return;
        }
        if (report.availability !== "available") {
            (logger.info ?? logger.log)?.call(logger, `Per-rule scores unavailable: ${report.reason || "unknown reason"}`);
            return;
        }

        const write = logger.log ?? logger.info;
        const table = logger.table ?? write;
        const openGroup = logger.groupCollapsed;
        const closeGroup = openGroup && logger.groupEnd;
        if (closeGroup) openGroup.call(logger, "Per-rule score report (final normalized SA cost)");
        try {
            const roomName = roomIdFormatter(report.scopes);
            const weightNote = weightSemanticsText(report.weightSemantics, String);
            if (weightNote) write?.call(logger, weightNote);
            for (const scope of report.scopes) {
                write?.call(logger, `${scope.path}: total ${scope.totalCost}`);
                table?.call(logger, scope.rules.map(rule => ({
                    id: rule.id,
                    rule: rule.text,
                    satisfied: verdictLabel(rule),
                    penalty: rule.penalty,
                    percentOfTotal: rule.percentOfTotal,
                    irreducibleFarFloor: rule.farPenaltyDecomposition?.irreduciblePenalty,
                    distanceReducibleFarPenalty: rule.farPenaltyDecomposition?.reduciblePenalty,
                    ...(rule.farPenaltyDecomposition?.penaltyWitness ? {
                        currentFarWitness: farWitnessText(rule.farPenaltyDecomposition.penaltyWitness, roomName),
                        farFloorWitness: farWitnessText(rule.farPenaltyDecomposition.floorWitness, roomName),
                    } : {}),
                    origin: rule.origin,
                    whyNot: dominanceHintText(rule, String, roomName),
                })));
                if (hasOtherTopology(scope)) write?.call(logger, `Other topological terms: ${scope.unreportedTopologicalPenalty}`);
            }
        } finally {
            closeGroup?.call(logger);
        }
    }

    const api = {
        dominanceHintText,
        farPenaltyDecompositionText,
        printRuleReport,
        renderRuleReportHtml,
        verdictLabel,
        weightSemanticsText,
    };
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    } else {
        Object.assign(globalThis, api);
    }
})();
