<!-- text-protection: {"words":["North Star"],"patterns":["SDK-*"]} -->
<!-- layout: cover | section: Feature tour -->
# Ideas, made visible.

Markdown content. One stylesheet. Local assets.

### Readable source
Keep the words and their structure in ordinary Markdown.

### Shared design
Change the brand once, then refine individual components.

---

<!-- layout: columns | section: Layouts -->
# Two useful perspectives

### Make the idea clear
Keep **all the supporting content** in the same column.

- Describe the problem.
- Explain the decision.

### Make the next step clear
Use a second column for the complementary view.

- Name the owner.
- Define a visible result.

---

<!-- layout: cards | section: Layouts -->
# Three key messages

### Keep it readable
Use headings and paragraphs people can edit directly.

### Keep it coherent
Share typography, spacing, colors, and border rules.

### Keep the source
Preview transformations do not rewrite `slides.md`.

---

<!-- layout: cards | columns: 3 | section: Layouts -->
# Principles in a grid

### Clear ownership
One accountable owner.

### Small changes
One reviewable result.

### Visible evidence
Check the behavior.

### Plain language
Name things directly.

### Local operation
Work without a service.

### Complete content
Keep every authored block.

---

<!-- layout: cards | numbered: true | columns: 3 | section: Layouts -->
# Three decisions

### Start with the source
Markdown stays the editing surface.

### Style the components
Use semantic brand variables.

### Verify the result
Review preview and print together.

---

<!-- layout: numbered-list | section: Layouts -->
# Statements and consequences

1. **Keep content separate from styling.**

   A brand change does not require rewriting the message.

2. **Use one structure for repeated ideas.**

   The same Markdown can form cards or columns.

3. **Make failures visible.**

   Invalid edits keep the last valid presentation available.

---

<!-- layout: timeline | section: Layouts -->
# Events, in authored order

### [2027 Q1](#date) Listen
Collect a small set of concrete needs.

### [2027 Q2](#date) Build
Make the first usable version.

### Review
This event has no date. The renderer does not sort it.

---

<!-- layout: roadmap | columns: 3 | section: Layouts -->
# A phased roadmap

### [First](#date) Discover
Agree on the outcome.

### [Next](#date) Prototype
Try the smallest useful idea.

### [Then](#date) Deliver
Make the result available.

### Measure
Check what changed.

### Refine
Address the next limitation.

### Maintain
Keep the result easy to change.

---

<!-- layout: tree | icons: folders | section: Layouts -->
# A project hierarchy

- **Application**
  - Source
    - Renderer
    - Components
  - Tests
- **Documentation**
  - Authoring reference
  - Examples

---

<!-- layout: tree | section: Layouts -->
# A hierarchy of ideas

- **Communication**
  - Structure
    - Order
    - Grouping
  - Expression
    - Words
    - Visuals
- **Verification**
  - Behavior
  - Appearance

---

<!-- layout: faq | bubbles: true | section: Layouts -->
# Questions and answers

### Can an answer contain formatting?
Yes: **emphasis**, `inline code`, and ordinary links remain available.

### Do speech bubbles change the source?
No. Set `bubbles: false` for the plain treatment.

### What happens to longer answers?
All content remains. Split a crowded slide to keep it readable.

---

<!-- layout: generic | section: Components -->
# Small reusable components

[3](#badge) [Ready](#dot-accent) [Complete](#icon-check) [Cycle](#circle)

> [!CALLOUT] Keep context nearby
> A reusable panel keeps **supporting Markdown** in normal flow.

> [!BUBBLE] A spoken observation
> The same panel can use a speech-bubble treatment.

---

<!-- layout: generic | list: warning | section: Components -->
# Never do

- Discard authored text to make a layout fit.
- Hide an error that needs attention.
- Replace a local source with runtime URLs.

---

<!-- layout: metric-pie | unit: decimal | section: Brand and charts -->
# A shared visual language

## 60%
An illustrative portion of this invented total.

| Category | Value | Detail |
| --- | ---: | --- |
| **ABC-123** | 60 | [North Star](#nowrap) work |
| *blub-blab-11* | 25 | Supporting work |
| SDK-preview | 15 | Additional context |

---

<!-- layout: generic | section: Source diagrams -->
# Nodes and connections

```diagram
canvas 1360 430
node source "Source" at 40,130 width 280 variant light
  | Keep **Markdown** in the document.
node render "Render" at 520,130 width 280 variant accent
  | Build reusable HTML components.
node share "Share" at 1000,130 width 280 variant dark
  | Keep the same source ZIP.
edge source.right -> render.left label "Build"
edge render.right -> share.left arrows both label "Review"
```

---

<!-- layout: generic | section: Source diagrams -->
# Groups and shared routes

```diagram
canvas 1360 450
node intake "Intake" at 40,140 width 260 variant dark
  | Agree on the next step.
node design "Design" at 640,140 width 300 variant light
  | Describe the structure.
node build "Build" at 640,290 width 300 variant accent
  | Deliver a focused result.
group delivery "Delivery" members design,build variant optional padding 24
bundle trunk x=460
edge intake.right -> design.left via trunk label "Shape" label-at 0.25
edge intake.right -> build.left via trunk dashed arrows none label "Implement"
```

---

<!-- layout: generic | section: Source diagrams -->
# An explicit review loop

```diagram
canvas 1360 440
node draft "Draft" at 160,90 width 300 variant light
  | Write the first version.
node review "Review" at 840,90 width 360 variant optional
  | Check content and presentation.
edge draft.right -> review.left label "Inspect"
edge review.bottom -> draft.bottom bends 1020,360;310,360 dashed arrows end label "Refine" label-at 0.5
```

---

<!-- layout: generic | section: Text protection -->
# Preserve the characters

ABC-123 and blub-blab-11 stay together automatically.

The deck-wide rules also protect North Star and SDK-preview.

Use [an **explicitly protected** phrase](#nowrap) when inference is not enough.

Ordinary well-being and reader-friendly prose keep their usual wrapping behavior.

```text
ABC-123 remains literal inside this code block.
```

<!-- notes -->
All values and organization names in this tour are illustrative. Review the
fixed canvas and print output after applying a different font or type scale.
