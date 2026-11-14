const { test } = require("node:test");
const assert = require("node:assert/strict");
const { splitSlides, parseSlide } = require("../source.js");

test("slide boundaries ignore fenced, indented, quoted and nested-list code", () => {
    for (const fence of ["```", "~~~~"]) {
        const markdown = `# First\n\n${fence}text\n---\n<!-- notes -->\n${fence}\n\n- ${fence}text\n  ---\n  <!-- notes -->\n  ${fence}\n\n1. Item\n   - Nested\n     ${fence}text\n     ---\n     <!-- notes -->\n     ${fence}\n\n    ---\n\n> ---\n\n---\n\n# Second`;
        const slides = splitSlides(markdown);
        assert.equal(slides.length, 2);
        assert.equal(parseSlide(slides[0]).notes, "");
        assert.equal(slides[1], "# Second");
    }
});

test("fences close only with same marker and enough characters", () => {
    assert.equal(splitSlides("# Title\n````text\n```\n---\n~~~~\n---\n````\n---\n# Next").length, 2);
    assert.equal(splitSlides("# Title\n```\n---\n# Literal").length, 1);
});

test("dedenting ends a list fence and permits the next slide", () => {
    assert.deepEqual(splitSlides("# One\n- ```text\n  literal\n---\n# Two"), ["# One\n- ```text\n  literal", "# Two"]);
});

test("notes are outside code and keep the remaining Markdown intact", () => {
    const raw = "<!-- layout: cards | columns: 2 | numbered: true -->\r\n# Cards\r\n\r\n- ```\r\n  <!-- notes -->\r\n  ```\r\n\r\n<!-- notes -->\r\n**Talk** about this.\r\n";
    const slide = parseSlide(raw);
    assert.equal(slide.meta.layout, "cards");
    assert.equal(slide.meta.columns, "2");
    assert.equal(slide.meta.numbered, "true");
    assert.equal(slide.notes, "**Talk** about this.");
    assert.match(slide.body, /  <!-- notes -->/);
});

test("empty boundaries and no-newline notes marker are safe", () => {
    assert.deepEqual(splitSlides("\n---\n# One\n---\n---\n"), ["# One"]);
    assert.equal(parseSlide("# One\n<!-- notes -->").notes, "");
    assert.throws(() => parseSlide("<!-- layout: two classes -->\n# One"), /class name/);
});

test("a backtick in fence info is ordinary text and does not swallow later slides", () => {
    assert.equal(splitSlides("# One\n```invalid`info\n---\n# Two").length, 2);
});
