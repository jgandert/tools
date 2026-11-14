const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { JSDOM } = require("jsdom");
const { parseMarkdownToHTML } = require("./markdown-helpers.cjs");
const protection = require("../text-protection.js");

const header = value => "<!-- text-protection: " + JSON.stringify(value) + " -->";
const protectedParts = (text, config) => protection.findRanges(text, config).map(range => text.slice(range.start, range.end));

describe("deck text-protection header", () => {
    test("reads configuration without changing the authored source or its line endings", () => {
        const source = "\uFEFF\r\n  " + header({ words: ["Acme Cloud"], patterns: ["SDK-*"] }) + "  \r\n<!-- layout: cover -->\r\n# ABC-123\r\n";
        const original = source;
        const parsed = protection.parseDeck(source);
        assert.equal(source, original);
        assert.equal(parsed.markdown, "\uFEFF\r\n\r\n<!-- layout: cover -->\r\n# ABC-123\r\n");
        assert.deepEqual(parsed.config, { words: ["Acme Cloud"], patterns: ["SDK-*"] });
        assert.ok(Object.isFrozen(parsed.config));
        assert.ok(Object.isFrozen(parsed.config.words));
    });

    test("accepts multiline JSON and normalizes duplicate rules", () => {
        const source = "<!-- text-protection:\n{\n  \"words\": [\"A\", \"A\"],\n  \"patterns\": [\"v#-draft\"]\n}\n-->\n# A";
        const parsed = protection.parseDeck(source);
        assert.equal(parsed.markdown, "\n# A");
        assert.deepEqual(parsed.config, { words: ["A"], patterns: ["v#-draft"] });
    });

    for (const source of [
        "", "# ABC-123", "\n\n# Slide\n" + header({ words: ["later"] }),
        "```markdown\n" + header({ patterns: ["invalid.*"] }) + "\n```",
        "~~~~\n" + header({ patterns: ["invalid.*"] }) + "\n---\n~~~~",
        "- ```markdown\n  " + header({ patterns: ["invalid.*"] }) + "\n  ```",
        "> ```\n> " + header({ words: ["quoted"] }) + "\n> ```",
        "    " + header({ words: ["indented"] }),
        "\t" + header({ words: ["indented"] }),
        "Text " + header({ words: ["inline"] }),
        "<!-- layout: cover -->\n" + header({ words: ["later"] }),
        "<!-- unrelated comment -->\n" + header({ words: ["later"] }),
    ]) test("does not interpret metadata outside the deck header: " + JSON.stringify(source).slice(0, 70), () => {
        const parsed = protection.parseDeck(source);
        assert.equal(parsed.markdown, source);
        assert.deepEqual(parsed.config, { words: [], patterns: [] });
    });

    test("keeps later literal metadata examples after a valid header", () => {
        const body = "\n# Example\n\n```\n" + header({ patterns: ["invalid.*"] }) + "\n```";
        assert.equal(protection.parseDeck(header({}) + body).markdown, body);
    });

    for (const [source, error] of [
        ["<!-- text-protection -->", /must use/],
        ["<!-- text-protection\n{} -->", /must use/],
        ["<!-- text-protection: {}", /missing its closing/],
        ["<!-- text-protection: not JSON -->", /valid JSON/],
        ["<!-- text-protection: {\"words\":[]} --> trailing text", /own line/],
        [header(null), /JSON object/],
        [header([]), /JSON object/],
        [header({ regex: [".*"] }), /unknown configuration key/],
        [header({ words: null }), /array/],
        [header({ words: [12] }), /nonempty strings/],
        [header({ words: [""] }), /nonempty strings/],
        [header({ words: [" leading"] }), /surrounding whitespace/],
        [header({ words: ["line\nbreak"] }), /line breaks/],
        [header({ words: ["line\u2028break"] }), /line breaks/],
        [header({ words: ["a".repeat(257)] }), /256/],
        [header({ words: Array(65).fill("word") }), /64/],
        [header({ patterns: "SDK-*" }), /array/],
        [header({ patterns: ["A-*-#"] }), /at most one wildcard/],
        [header({ patterns: ["A[0-9]"] }), /allow ASCII/],
        [header({ patterns: ["(.+)+"] }), /allow ASCII/],
        [header({ patterns: ["A\\*"] }), /allow ASCII/],
        [header({ patterns: ["Acme Cloud"] }), /allow ASCII/],
        [header({ patterns: ["a".repeat(129)] }), /128/],
        [header({ patterns: Array(65).fill("word") }), /64/],
        [header({}) + "\n\n" + header({}), /only one/],
        ["<!-- text-protection: " + " ".repeat(32768) + "{} -->", /exceeds/],
    ]) test("rejects invalid header: " + source.slice(0, 75), () => {
        assert.throws(() => protection.parseDeck(source), error);
    });

    test("literal JSON escapes remain exact text", () => {
        const parsed = protection.parseDeck(header({ words: ["C++", "A.B", "C:\\tools", "A*B", 'say "hi"'] }));
        const text = 'C++ A.B C:\\tools A*B say "hi"';
        assert.deepEqual(protectedParts(text, parsed.config), ["C++", "A.B", "C:\\tools", "A*B", 'say "hi"']);
    });
});

describe("deterministic identifier matching", () => {
    test("matches whole identifiers with letters, digits and one or more hyphens", () => {
        const text = "(ABC-123), blub-blab-11; 123-AbC and a-1-b. ABC-123 again.";
        assert.deepEqual(protectedParts(text), ["ABC-123", "blub-blab-11", "123-AbC", "a-1-b", "ABC-123"]);
    });

    test("leaves prose, numeric ranges, underscores and malformed identifiers alone", () => {
        const text = "well-being state-of-the-art 123-456 ABC ABC123 -ABC-123 ABC-123- ABC--123 ABC_123 ABC-123_more x_ABC-123";
        assert.deepEqual(protectedParts(text), []);
    });

    test("does not match fragments next to Unicode letters, numbers or combining marks", () => {
        const text = "éABC-123 ABC-123é 𝟘ABC-123 ABC-123𝔄 ABC-123\u0301 α-ABC-123 🧪ABC-123🎉";
        assert.deepEqual(protectedParts(text), ["ABC-123"]);
    });

    test("does not alter Unicode hyphens or infer names without ASCII hyphens", () => {
        assert.deepEqual(protectedParts("ABC–123 ABC—123 ABC‑123 ABC−123 ABC123 blub-blab"), []);
    });

    test("supports case-sensitive exact words, punctuation and internal spaces", () => {
        const text = "Acme Cloud; acme cloud; Acme Clouds; MyAcme Cloud; C++; XC++; C++17; 123-456";
        assert.deepEqual(protectedParts(text, { words: ["Acme Cloud", "C++", "123-456"] }), ["Acme Cloud", "C++", "123-456"]);
    });

    test("supports Unicode exact words with code-point-aware boundaries", () => {
        assert.deepEqual(protectedParts("café cafés Xcafé 𝔄café café𝔄 (café)", { words: ["café"] }), ["café", "café"]);
    });

    test("matches each wildcard only within the middle of a complete token", () => {
        const config = { patterns: ["SDK-*", "v#-draft", "item-?-end", "TOKEN"] };
        const text = "SDK- SDK-alpha SDK-alpha-beta SDK_alpha v12-draft vx-draft v-draft item-A-end item-AB-end item-_-end TOKEN TOKENS token";
        assert.deepEqual(protectedParts(text, config), ["SDK-", "SDK-alpha", "v12-draft", "item-A-end", "TOKEN"]);
    });

    test("wildcard prefixes and suffixes cannot overlap", () => {
        assert.deepEqual(protectedParts("A AA ABA ABBA", { patterns: ["A*A"] }), ["AA", "ABA", "ABBA"]);
        assert.deepEqual(protectedParts("v v0 v123 vABC", { patterns: ["v#"] }), ["v0", "v123"]);
    });

    test("matches literals in patterns and blocks Unicode/underscore partial matches", () => {
        const text = "SDK_alpha SDK-alphabet xSDK-alphabet SDK-alphabet_2 éSDK-alphabet SDK-alphabeté";
        assert.deepEqual(protectedParts(text, { patterns: ["SDK_alpha", "SDK-*"] }), ["SDK_alpha", "SDK-alphabet"]);
    });

    test("merges overlapping exact matches without combining adjacent matches", () => {
        assert.deepEqual(protectedParts("Acme Cloud Platform and ABC-123", { words: ["Acme Cloud", "Cloud Platform", "ABC-123"] }), ["Acme Cloud Platform", "ABC-123"]);
        assert.deepEqual(protectedParts("(a)(b)", { words: ["(a)", "(b)"] }), ["(a)", "(b)"]);
        assert.deepEqual(protectedParts("C++R&D", { words: ["C++", "R&D"] }), ["R&D"]);
    });

    test("sees mutable caller configurations afresh instead of caching stale rules", () => {
        const config = { words: ["Acme"] };
        assert.deepEqual(protectedParts("Acme Other", config), ["Acme"]);
        config.words[0] = "Other";
        assert.deepEqual(protectedParts("Acme Other", config), ["Other"]);
    });

    test("handles long input and long wildcard matches with bounded work", { timeout: 4000 }, () => {
        const word = "a".repeat(500000);
        const input = word + " ABC-123 " + "SDK-" + word;
        const patterns = Array.from({ length: 64 }, (_, index) => "unused" + index + "-*");
        patterns[63] = "SDK-*";
        assert.deepEqual(protectedParts(input, { patterns }), ["ABC-123", "SDK-" + word]);
        assert.equal(protection.findRanges("well-being ".repeat(30000)).length, 0);
    });

    test("merges heavily overlapping exact words without allocating every candidate range", { timeout: 4000 }, () => {
        const text = "!".repeat(100000);
        const words = Array.from({ length: 64 }, (_, index) => "!".repeat(index + 1));
        assert.deepEqual(protection.findRanges(text, { words }), [{ start: 0, end: text.length }]);
        assert.equal(protection.findRanges("! ".repeat(100000), { words: ["!"] }).length, 100000);
    });
});

describe("rendered DOM protection", () => {
    function render(markdown, config) {
        const dom = new JSDOM("<!doctype html><html><body><main></main></body></html>");
        const root = dom.window.document.querySelector("main");
        root.innerHTML = parseMarkdownToHTML(markdown);
        const originalText = root.textContent;
        protection.apply(root, config);
        return { dom, root, originalText };
    }

    test("protects ordinary text, inline code and link labels without changing characters or links", () => {
        const source = "ABC-123 with `blub-blab-11` and [ABC-456](https://example.test/ABC-456).\n\n![ABC-789](images/ABC-789.png)";
        const { root, originalText } = render(source);
        assert.equal(root.textContent, originalText);
        assert.deepEqual([...root.querySelectorAll(".protected-token")].map(node => node.textContent), ["ABC-123", "blub-blab-11", "ABC-456"]);
        assert.equal(root.querySelector("code .protected-token").textContent, "blub-blab-11");
        assert.equal(root.querySelector("a").getAttribute("href"), "https://example.test/ABC-456");
        assert.equal(root.querySelector("img").getAttribute("src"), "images/ABC-789.png");
        assert.equal(root.querySelector("img").getAttribute("alt"), "ABC-789");
    });

    test("turns explicit Markdown links into one wrapper and preserves their inline formatting", () => {
        const { root, originalText } = render('[word **with** `code` and spaces](#nowrap "a title") [normal](#section)');
        const span = root.querySelector(".protected-token");
        assert.equal(span.tagName, "SPAN");
        assert.equal(span.textContent, "word with code and spaces");
        assert.equal(span.getAttribute("title"), "a title");
        assert.equal(span.querySelector("strong").textContent, "with");
        assert.equal(span.querySelector("code").textContent, "code");
        assert.equal(root.querySelectorAll("a").length, 1);
        assert.equal(root.querySelector("a").getAttribute("href"), "#section");
        assert.equal(root.textContent, originalText);
    });

    test("protects an explicitly marked code span without interpreting its content", () => {
        const { root, originalText } = render('[`a < b && C++`](#nowrap)');
        assert.equal(root.querySelector(".protected-token code").textContent, "a < b && C++");
        assert.equal(root.textContent, originalText);
    });

    test("preserves fenced and indented code blocks", () => {
        const { root, originalText } = render("```\nABC-123 [plain](#nowrap)\n```\n\n    blub-blab-11\n\n`ABC-456`");
        assert.equal(root.querySelectorAll("pre .protected-token").length, 0);
        assert.deepEqual([...root.querySelectorAll(".protected-token")].map(node => node.textContent), ["ABC-456"]);
        assert.equal(root.textContent, originalText);
    });

    test("matches rendered literal characters rather than Markdown escape or entity syntax", () => {
        const config = { words: ["C++", "R&D", "A*B", 'say "hi"'] };
        const { root, originalText } = render('C++ R&amp;D A\\*B say &quot;hi&quot;', config);
        assert.deepEqual([...root.querySelectorAll(".protected-token")].map(node => node.textContent), config.words);
        assert.equal(root.textContent, originalText);
    });

    test("exact word matching stays within text nodes; explicit wrapping crosses inline formatting", () => {
        const { root } = render("Acme **Cloud** and [Acme **Cloud**](#nowrap)", { words: ["Acme Cloud"] });
        assert.equal(root.querySelectorAll(".protected-token").length, 1);
        assert.equal(root.querySelector(".protected-token").textContent, "Acme Cloud");
    });

    test("is idempotent and can protect text added after an earlier pass", () => {
        const { root, dom } = render("ABC-123 and [Acme Cloud](#nowrap)");
        const once = root.innerHTML;
        protection.apply(root);
        assert.equal(root.innerHTML, once);
        root.append(dom.window.document.createTextNode(" new ABC-456"));
        protection.apply(root);
        assert.equal(root.querySelectorAll(".protected-token").length, 3);
        assert.equal(root.querySelectorAll(".protected-token .protected-token").length, 0);
    });

    test("does not modify SVG, raw text elements, preformatted blocks or attributes", () => {
        const dom = new JSDOM('<main title="ABC-123"><svg><text>ABC-123</text></svg><script>ABC-123</script><style>ABC-123</style><textarea>ABC-123</textarea><pre><a href="#nowrap">ABC-123</a></pre><p>ABC-123</p></main>');
        const root = dom.window.document.querySelector("main"), before = root.textContent;
        protection.apply(root);
        assert.equal(root.querySelectorAll(".protected-token").length, 1);
        assert.equal(root.querySelector("p .protected-token").textContent, "ABC-123");
        assert.equal(root.querySelector("pre a").getAttribute("href"), "#nowrap");
        assert.equal(root.getAttribute("title"), "ABC-123");
        assert.equal(root.textContent, before);
    });

    test("rejects bad rules before touching any existing DOM", () => {
        const { root } = render("A plain paragraph");
        const before = root.innerHTML;
        assert.throws(() => protection.apply(root, { patterns: ["(x+)+"] }), /allow ASCII/);
        assert.equal(root.innerHTML, before);
    });

    test("also handles document and fragment containers", () => {
        const dom = new JSDOM("<p>ABC-123</p>");
        protection.apply(dom.window.document);
        assert.equal(dom.window.document.querySelector(".protected-token").textContent, "ABC-123");
        const fragment = dom.window.document.createDocumentFragment();
        const p = dom.window.document.createElement("p");
        p.textContent = "ABC-456";
        fragment.append(p);
        protection.apply(fragment);
        assert.equal(fragment.querySelector(".protected-token").textContent, "ABC-456");
    });

    test("exposes the same API in the browser without a module loader", () => {
        const sandbox = { window: {} };
        runInNewContext(readFileSync(require.resolve("../text-protection.js"), "utf8"), sandbox);
        assert.equal(typeof sandbox.window.presentationText.parseDeck, "function");
        assert.equal(typeof sandbox.window.presentationText.apply, "function");
        assert.equal(sandbox.window.presentationText.findRanges("ABC-123").length, 1);
    });
});
