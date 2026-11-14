(function () {
    "use strict";

    const MAX_RULES = 64;
    const MAX_WORD_LENGTH = 256;
    const MAX_PATTERN_LENGTH = 128;
    const MAX_METADATA_LENGTH = 32768;
    const WORD_CHARACTER = /[\p{L}\p{N}\p{M}_-]/u;
    const SKIPPED_ELEMENTS = "pre,script,style,textarea,svg,math,.protected-token";
    const compiledConfigurations = new WeakMap();

    function fail(message) {
        throw new Error("Text protection: " + message);
    }

    function compilePattern(pattern) {
        if (!/^[A-Za-z0-9_*?#-]+$/.test(pattern)) {
            fail("patterns allow ASCII letters, digits, underscores, hyphens and one wildcard (*, ? or #).");
        }
        const wildcardAt = pattern.search(/[*?#]/);
        if (wildcardAt < 0) return { prefix: pattern, suffix: "", wildcard: "" };
        if (/[*?#]/.test(pattern.slice(wildcardAt + 1))) {
            fail("each pattern may contain at most one wildcard (*, ? or #).");
        }
        return {
            prefix: pattern.slice(0, wildcardAt),
            suffix: pattern.slice(wildcardAt + 1),
            wildcard: pattern[wildcardAt],
        };
    }

    function compileWords(words) {
        const root = { children: new Map(), terminal: false };
        for (const word of words) {
            let current = root;
            for (let index = 0; index < word.length; index++) {
                const character = word[index];
                if (!current.children.has(character)) current.children.set(character, { children: new Map(), terminal: false });
                current = current.children.get(character);
            }
            current.terminal = true;
        }
        return root;
    }

    function configuration(value) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
            fail("configuration must be a JSON object.");
        }
        for (const key of Object.keys(value)) {
            if (key !== "words" && key !== "patterns") fail("unknown configuration key " + JSON.stringify(key) + ".");
        }
        const lists = {};
        for (const [key, limit] of [["words", MAX_WORD_LENGTH], ["patterns", MAX_PATTERN_LENGTH]]) {
            const entries = Object.hasOwn(value, key) ? value[key] : [];
            if (!Array.isArray(entries) || entries.length > MAX_RULES) {
                fail(key + " must be an array of at most " + MAX_RULES + " strings.");
            }
            for (const entry of entries) {
                if (typeof entry !== "string" || !entry.length || entry.length > limit) {
                    fail(key + " entries must be nonempty strings of at most " + limit + " characters.");
                }
                if (entry.trim() !== entry || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(entry)) {
                    fail(key + " entries cannot contain control characters, line breaks or surrounding whitespace.");
                }
            }
            lists[key] = Object.freeze([...new Set(entries)]);
        }
        const result = Object.freeze(lists);
        compiledConfigurations.set(result, { words: compileWords(result.words), patterns: result.patterns.map(compilePattern) });
        return result;
    }

    const DEFAULT_CONFIGURATION = configuration({});

    function prepared(config) {
        if (config === undefined) config = DEFAULT_CONFIGURATION;
        return compiledConfigurations.get(config) || compiledConfigurations.get(configuration(config));
    }

    // Metadata belongs to the deck header only. Stopping at the first ordinary
    // Markdown item avoids having a second parser for fenced/list/quoted code.
    function headerDirective(markdown) {
        let start = markdown[0] === "\uFEFF" ? 1 : 0;
        while (start < markdown.length) {
            const rest = markdown.slice(start);
            const blank = rest.match(/^[ \t]*(?:\r\n|\r|\n)/);
            if (!blank) break;
            start += blank[0].length;
        }
        const opening = markdown.slice(start).match(/^ {0,3}<!--[ \t]*text-protection(?=\s|:|-->)/);
        return opening ? { start, valueStart: start + opening[0].length } : null;
    }

    function parseDeck(markdown) {
        if (typeof markdown !== "string") throw new TypeError("Markdown must be a string.");
        const directive = headerDirective(markdown);
        if (!directive) return { markdown, config: DEFAULT_CONFIGURATION };
        const colon = markdown.slice(directive.valueStart).match(/^[ \t]*:/);
        if (!colon) fail("the deck header must use <!-- text-protection: { ... } -->.");
        const valueStart = directive.valueStart + colon[0].length;
        const close = markdown.indexOf("-->", valueStart);
        if (close < 0) fail("the deck header is missing its closing -->.");
        if (close - directive.start > MAX_METADATA_LENGTH) fail("the deck header exceeds " + MAX_METADATA_LENGTH + " characters.");
        const after = markdown.slice(close + 3).match(/^[^\r\n]*/)[0];
        if (after.trim()) fail("the deck header must end on its own line.");
        let value;
        try {
            value = JSON.parse(markdown.slice(valueStart, close));
        } catch {
            fail("the deck header must contain valid JSON.");
        }
        const config = configuration(value);
        const renderMarkdown = markdown.slice(0, directive.start) + markdown.slice(close + 3 + after.length);
        if (headerDirective(renderMarkdown)) fail("only one text-protection header is allowed.");
        return { markdown: renderMarkdown, config };
    }

    function characterBefore(text, index) {
        if (!index) return "";
        const last = text.charCodeAt(index - 1);
        return last >= 0xdc00 && last <= 0xdfff && index > 1 ? text.slice(index - 2, index) : text[index - 1];
    }

    function hasBoundaries(text, start, end) {
        const after = end < text.length ? String.fromCodePoint(text.codePointAt(end)) : "";
        return !WORD_CHARACTER.test(characterBefore(text, start)) && !WORD_CHARACTER.test(after);
    }

    function isDefaultIdentifier(token) {
        let hasLetter = false, hasDigit = false, hasHyphen = false, previousHyphen = true;
        for (let index = 0; index < token.length; index++) {
            const code = token.charCodeAt(index);
            if (code === 45) {
                if (previousHyphen) return false;
                hasHyphen = true;
                previousHyphen = true;
            } else if (code >= 48 && code <= 57) {
                hasDigit = true;
                previousHyphen = false;
            } else if (code >= 65 && code <= 90 || code >= 97 && code <= 122) {
                hasLetter = true;
                previousHyphen = false;
            } else return false;
        }
        return hasLetter && hasDigit && hasHyphen && !previousHyphen;
    }

    function matchesPattern(token, pattern) {
        if (!pattern.wildcard) return token === pattern.prefix;
        const middleLength = token.length - pattern.prefix.length - pattern.suffix.length;
        if (middleLength < 0 || !token.startsWith(pattern.prefix) || !token.endsWith(pattern.suffix)) return false;
        if (pattern.wildcard === "?" && middleLength !== 1 || pattern.wildcard === "#" && middleLength < 1) return false;
        const end = token.length - pattern.suffix.length;
        for (let index = pattern.prefix.length; index < end; index++) {
            const code = token.charCodeAt(index);
            const digit = code >= 48 && code <= 57;
            const letter = code >= 65 && code <= 90 || code >= 97 && code <= 122;
            if (!digit && (pattern.wildcard === "#" || !letter)) return false;
        }
        return true;
    }

    function rangesFor(text, config) {
        const ranges = [];
        // A maximal run prevents partial matches in underscored or malformed
        // identifiers; Unicode neighbours are checked separately at both ends.
        for (const match of text.matchAll(/[A-Za-z0-9_-]+/g)) {
            const start = match.index, end = start + match[0].length;
            if (hasBoundaries(text, start, end) && (isDefaultIdentifier(match[0]) || config.patterns.some(pattern => matchesPattern(match[0], pattern)))) {
                ranges.push({ start, end });
            }
        }
        // Scan a bounded prefix tree once per potential word start. Retain only
        // the longest match at each start and merge overlaps during the scan,
        // so repeated punctuation cannot allocate textLength * ruleCount ranges.
        const wordRanges = [];
        if (config.words.children.size) for (let start = 0; start < text.length; start++) {
            let current = config.words.children.get(text[start]);
            if (!current || WORD_CHARACTER.test(characterBefore(text, start))) continue;
            let longestEnd = -1;
            for (let end = start + 1; current; end++) {
                if (current.terminal && hasBoundaries(text, start, end)) longestEnd = end;
                current = current.children.get(text[end]);
            }
            if (longestEnd >= 0) appendRange(wordRanges, start, longestEnd);
        }
        for (const range of wordRanges) ranges.push(range);
        ranges.sort((a, b) => a.start - b.start || b.end - a.end);
        const merged = [];
        for (const range of ranges) appendRange(merged, range.start, range.end);
        return merged;
    }

    function appendRange(ranges, start, end) {
        const previous = ranges[ranges.length - 1];
        if (previous && start < previous.end) previous.end = Math.max(previous.end, end);
        else ranges.push({ start, end });
    }

    function findRanges(text, config) {
        if (typeof text !== "string") throw new TypeError("Text must be a string.");
        return rangesFor(text, prepared(config));
    }

    function apply(root, config) {
        const rules = prepared(config);
        const document = root?.nodeType === 9 ? root : root?.ownerDocument;
        if (!document || typeof root.querySelectorAll !== "function") throw new TypeError("Text protection needs a DOM container.");

        for (const anchor of root.querySelectorAll('a[href="#nowrap"]')) {
            if (anchor.closest(SKIPPED_ELEMENTS)) continue;
            const span = document.createElement("span");
            span.className = "protected-token";
            for (const attribute of ["title", "id", "lang", "dir", "aria-label"]) {
                if (anchor.hasAttribute(attribute)) span.setAttribute(attribute, anchor.getAttribute(attribute));
            }
            while (anchor.firstChild) span.append(anchor.firstChild);
            anchor.replaceWith(span);
        }

        const walker = document.createTreeWalker(root, 4); // NodeFilter.SHOW_TEXT
        const textNodes = [];
        while (walker.nextNode()) {
            const current = walker.currentNode;
            if (current.nodeValue && current.parentElement && !current.parentElement.closest(SKIPPED_ELEMENTS)) textNodes.push(current);
        }
        for (const textNode of textNodes) {
            const text = textNode.nodeValue, ranges = rangesFor(text, rules);
            if (!ranges.length) continue;
            const fragment = document.createDocumentFragment();
            let offset = 0;
            for (const range of ranges) {
                fragment.append(document.createTextNode(text.slice(offset, range.start)));
                const span = document.createElement("span");
                span.className = "protected-token";
                span.textContent = text.slice(range.start, range.end);
                fragment.append(span);
                offset = range.end;
            }
            fragment.append(document.createTextNode(text.slice(offset)));
            textNode.replaceWith(fragment);
        }
        return root;
    }

    const api = { parseDeck, findRanges, apply };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (typeof window !== "undefined") window.presentationText = api;
})();
