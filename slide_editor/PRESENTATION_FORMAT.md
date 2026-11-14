# Slides presentation format

This is a self-contained authoring reference for the supplied local Slides tool. It can be attached to a prompt together with a presentation brief, source material, and any design guide. It describes the implementation shipped in `slide_editor.zip`, not a generic Markdown slideshow standard.

The technical rules below describe `slide-renderer.js`, the adjacent source/layout/text/diagram modules, `zip-reader.js`, the shared `../md-renderer.js`, and the slide-document styles in `index.html`. Examples use invented demonstration content, not factual claims about a real project. The final section is a reusable generation prompt.

## Deliverable: one presentation ZIP

A presentation is a ZIP containing two required UTF-8 text files in the same root folder:

```text
presentation.zip
├── slides.md                 # Slide content, per-slide metadata, speaker notes
├── slides.css                # Presentation styling; may be empty
├── images/                   # Optional local assets
│   ├── logo.svg
│   └── diagram.png
├── fonts/                    # Optional font files supplied by the author
│   ├── deck-regular.woff2
│   └── deck-bold.woff2
├── README.md                 # Optional instructions
└── PRESENTATION_FORMAT.md    # Optional copy of this reference
```

Only include assets that actually exist. Font filenames above are examples; no font binaries accompany this guide.

Use the exact lowercase filenames `slides.md` and `slides.css`. No manifest, HTML file, application JavaScript, or `one.css` is required in a presentation ZIP. The application supplies its own interface and neutral slide defaults. All presentation-specific branding belongs in the presentation's Markdown, CSS, and assets, not in the tool's `index.html`.

The importer also accepts one enclosing folder containing both required files and every asset. It removes that common prefix internally. Use only one `slides.md`/`slides.css` pair in an archive. Do not put unrelated files outside the enclosing folder or include a second presentation in the ZIP.

Every additional non-directory file is retained on export, including documentation and font files; macOS metadata files are excluded. Optional Markdown documents are not automatically rendered as slides: only `slides.md` is the presentation source.

### Paths and limits

Asset references are relative to the presentation root, where `slides.md` and `slides.css` live. Use forward slashes, exact filename case, and preferably simple names. For example, use `images/logo.svg`, not `/images/logo.svg`, a local computer path, or a temporary `blob:` URL. The importer rejects unsafe paths and duplicate filenames, including names differing only by case.

The implemented limits are 32 MiB for the ZIP, 64 MiB total uncompressed data, 16 MiB per file, 256 ZIP entries, and 250 slides. Directory entries count toward the entry limit. A source document must contain at least one valid slide. Use a stored or DEFLATE-compressed ZIP; encrypted, split, and large ZIP64 archives are not supported. Export checks the same file and archive size limits, so a heavily compressed import may need smaller assets before it can be exported.

## Slide boundaries and Markdown

Separate slides with `---` on a line of its own. Each slide must have a top-level `#` heading, outside lists, quotes, and HTML containers. Use exactly one such heading per slide; the first becomes the slide title. `##` and `###` headings have layout-specific roles described below.

Do not use YAML front matter: the presentation splitter treats its `---` delimiters as slide boundaries. Do not use a standalone `---` as an in-slide horizontal rule, including within speaker notes. A separator inside a fenced code block is literal code and does not start a new slide.

The renderer supports ordinary paragraphs, headings, bold, emphasis, strikethrough, lists, fenced code blocks, Markdown tables, links, and images. Additional useful syntax:

| Syntax                                           | Meaning                                   |
|--------------------------------------------------|-------------------------------------------|
| `==important text==`                             | Highlighted text, rendered as `<mark>`    |
| `<br>`                                           | Explicit line break, including in a title |
| `![Useful alternative text](images/diagram.png)` | Image from the presentation ZIP           |
| `> A brief caveat.`                              | On-slide note; see the distinction below  |
| `<!-- notes -->` on its own line                 | Start speaker notes for this slide        |

Raw HTML is sanitized. Safe structural elements and class attributes can be used for custom layouts, but scripts, executable event attributes, and inline `style` attributes are not supported. Put styles in `slides.css`. Do not rely on external JavaScript, diagram engines, or a Markdown framework's directives being present. A fenced `diagram` block is the one diagram extension described below. Other fenced languages remain literal code. Components use the reserved Markdown fragment links and alert markers documented below; arbitrary SVG remains sanitized.

### Technical identifiers and explicitly protected text

Rendering automatically keeps complete ASCII identifiers such as `ABC-123` and
`blub-blab-11` together. The original hyphens and text remain unchanged in the
editor, copied text and exported `slides.md`.

The default matcher recognizes a whole run of ASCII letters, digits, underscores
and hyphens only when it consists of nonempty alphanumeric segments separated by
single `-` characters, contains a letter and a digit, and contains no underscore.
Leading, trailing or doubled hyphens disqualify the entire run. Adjacent Unicode
letters, numbers or combining marks also disqualify a partial ASCII match.
Ordinary `well-being`, numeric `2026-2027`, `name_without_hyphens`, and Unicode
hyphen variants are not inferred to be identifiers. Matching is case-sensitive.

For one occurrence, use an ordinary Markdown link whose destination is exactly
`#nowrap`:

```markdown
Keep [Acme Cloud](#nowrap) together.
Keep [a **formatted** phrase and `inline code`](#nowrap) together.
```

The renderer converts that reserved link into a `.protected-token` span and
retains its content and inline formatting. Other links keep their destinations
and link behavior. A generic Markdown viewer displays this convention as an
ordinary fragment link.

For deck-wide additions, put one JSON metadata comment at the beginning of
`slides.md`, before the first slide's layout comment or heading:

```markdown
<!-- text-protection: {"words":["Acme Cloud","C++"],"patterns":["SDK-*","v#-draft","item-?-end"]} -->
<!-- layout: cover -->
# Our presentation
```

Optional blank lines and a UTF-8 BOM may precede the comment. The opening marker
can have zero to three spaces of indentation. JSON may span multiple lines; the
closing `-->` must end its line except for whitespace. There can be only one
header. Metadata-looking comments after any other Markdown content, including
comments in code examples, are ordinary Markdown and do not configure the deck.

`words` adds exact rendered text. It supports punctuation, Unicode and internal
spaces. A match must have no adjacent Unicode letter, number, combining mark,
underscore or hyphen. Matching happens within individual DOM text nodes, so
`Acme **Cloud**` does not match the exact word `Acme Cloud`; use the explicit
`#nowrap` link around formatted text. Overlapping matches are combined.

`patterns` matches whole maximal ASCII letter/digit/underscore/hyphen tokens.
Literal pattern characters are ASCII letters, digits, underscores and hyphens.
A pattern may contain at most one wildcard:

| Wildcard | Meaning | Example |
| --- | --- | --- |
| `*` | Zero or more ASCII letters or digits | `SDK-*` matches `SDK-` and `SDK-alpha` |
| `?` | Exactly one ASCII letter or digit | `item-?-end` matches `item-A-end` |
| `#` | One or more ASCII digits | `v#-draft` matches `v12-draft` |

Wildcards never consume hyphens or underscores. A pattern without a wildcard is
a literal token. Patterns have no regular-expression or escape syntax: `A-*-#`,
`[A-Z]+`, and `A\*` are errors. Use `words` for literal punctuation or spaces;
JSON backslash escapes follow normal JSON rules. These bounded matching rules
do not execute author-supplied regular expressions or use regex backtracking.

Both arrays are optional and each permits up to 64 entries. A word is limited to
256 UTF-16 code units, a pattern to 128, and the header to 32,768 characters
before its closing marker. Empty entries, surrounding whitespace, control
characters, line breaks and unknown keys are errors. The editor must parse and
validate before replacing its preview so malformed configuration retains the
authored source and last valid presentation.

Protection applies to rendered ordinary text, relevant inline code, link labels,
and generated HTML component text in preview and print. Code blocks, SVG text,
raw text elements and attributes (including image paths) are left alone.
Protected text can exceed the available width; authors remain responsible for
choosing text and layout that fit.

### On-slide notes versus speaker notes

In `generic` and the original `cover`, `caveat`, `metric`, `metric-pie`, `quality`, and `result` layouts, the first ordinary top-level Markdown blockquote becomes `.slide-note` and is moved out of the main content. It appears near the slide's lower edge by default; the `caveat` layout places it in normal flow below its panel. The new `columns`, `cards`, `numbered-list`, `timeline`, `roadmap`, `tree`, and `faq` layouts preserve ordinary quotations in their authored position. Marked `[!CALLOUT]`, `[!BUBBLE]`, and `[!WARNING]` blocks stay in the content flow in every layout. Keep ordinary notes short. Do not use that first blockquote as a normal in-flow quotation when its original position matters.

Speaker notes begin after the first standalone `<!-- notes -->` marker outside a fenced code block. They continue until the next slide separator or end of file. They can contain Markdown, but they are shown in the Notes dialog, not in the slide or its printed page. A notes marker within a fenced code example remains literal text.

## Per-slide metadata

Metadata is optional. Without it, a slide uses the `generic` layout.

When present, the metadata comment must be the first content in the slide and must begin with the exact lowercase key `layout:`. Separate entries with `|`:

```text
<!-- layout: cover | section: Introduction | footer: Author-supplied source | lang: en | logo: images/logo.svg | logo-alt: Organization -->
```

This is not YAML. Values are plain text, not Markdown. Do not put literal `|` or `-->` inside a value. Unknown keys are ignored. Use the supported keys exactly as written:

| Key          | Effect                                                                            |
|--------------|-----------------------------------------------------------------------------------|
| `layout`     | Built-in layout name or one custom CSS class name. Defaults to `generic`.         |
| `section`    | Small section label at the top of the slide.                                      |
| `footer`     | Source or footer text beside the automatic slide counter.                         |
| `lang`       | Language tag for this slide, for example `en` or `de`.                            |
| `logo`       | Relative path to a local image asset. Omit when no logo is provided.              |
| `logo-alt`   | Alternative text for the logo.                                                    |
| `unit`       | Number parsing for `metric` and `metric-pie`: `number`, `decimal`, or `duration`. |
| `stat-label` | Small label below the large value in the `result` layout. |
| `columns` | Maximum cards or roadmap phases per row, `1`–`4`. |
| `numbered` | `true` generates consecutive badges for cards; defaults to `false`. |
| `bubbles` | `true` gives FAQ answers a speech-bubble treatment; defaults to `false`. |
| `icons` | `folders` adds generated folder icons in trees; defaults to `none`. |
| `list` | `warning` styles outermost lists as warning content; defaults to `plain`. |

Metadata does not carry over to the next slide. Repeat shared section, footer, language, and logo values where needed. Use the built-in layout names in lowercase. There is no theme selector or required configuration file. The optional deck-wide `text-protection` header must precede the first slide metadata comment. Invalid values for the documented layout options are errors; unknown keys remain ignored.

## Layouts and exact content structure

Structured layouts select specific elements from the Markdown. Unconsumed content in `metric`, `metric-pie`, and `quality` is retained below the main layout in `.layout-remainder`. The fixed canvas does not paginate or shrink long content; split a crowded slide or place speaking detail in notes.

The examples below are independent valid `slides.md` files. Join them with a standalone `---` to make a multi-slide deck. Tables need a header and Markdown separator row; those do not count as data rows.

### `generic`: flexible content

The first top-level `#` heading becomes the title. All remaining body elements, except the first on-slide note, go into `.generic-content` in source order. There is no special subtitle or chart extraction.

```markdown
<!-- layout: generic | section: Overview | lang: en -->
# A clear ==main message.==

A short explanation of the message.

- First supporting point.
- Second supporting point.

> A brief on-slide qualification.

<!-- notes -->
Explain the background here without crowding the slide.
```

### `cover`: title, subtitle, and grouped sections

The first top-level paragraph becomes `.slide-subtitle`. Remaining elements are grouped into `.cover-section` elements inside `.cover-columns`; each `###` starts a new section. The default grid has two columns. For a predictable cover, use one subtitle and two `###` sections.

```markdown
<!-- layout: cover | section: Project overview | lang: en -->
# Make the next step<br>==easy to understand.==

A one-sentence introduction.

### The situation
Brief context for the presentation.

### The decision
What the audience needs to decide.

<!-- notes -->
Introduce the audience, purpose, and scope.
```

### `caveat`: explanatory panel and qualification

All remaining body elements go into `.caveat-panel`, except the extracted on-slide note. A `##` heading followed by a paragraph works well. Unlike `cover`, there is no special subtitle extraction.

```markdown
<!-- layout: caveat | section: Interpretation | lang: en -->
# Read the result<br>==in context.==

## A limited comparison.
The examples illustrate the format rather than a real evaluation.

> Do not generalize beyond the evidence supplied for a presentation.

<!-- notes -->
Describe limitations and what additional evidence would be needed.
```

### `metric`: large statistic and horizontal bars

The first top-level `##` heading and first top-level paragraph form `.metric-stat`. The first table becomes the bar chart. It must have at least two data rows. Column 1 is the label, column 2 the value, and optional column 3 a short detail. More than three columns are rejected rather than discarded.

The first data row gets `.chart-row.focal`. Bars start at zero and scale to the largest value within that slide's chart. Different slides do not automatically share a scale. Numeric bar values must be nonnegative. The large statistic is authored text: it is not calculated or verified by the tool.

```markdown
<!-- layout: metric | section: Demonstration | unit: decimal | lang: en -->
# The example uses<br>==25% less.==

## −25%
Example B uses fewer units than Example A.

| Variant | Units | Detail |
| --- | ---: | --- |
| Example B | 75 | Focal row |
| Example A | 100 | Comparison row |

> Demonstration values only.

<!-- notes -->
The authored percentage is (100 - 75) / 100 = 25%.
```

### `metric-pie`: large statistic and pie chart

Use the same Markdown structure as `metric`. At least two data rows are required, all parsed values must be nonnegative, and the total must be greater than zero. The tool calculates pie proportions and legend percentages; it does not calculate the large authored `##` statistic. `.series-1` through `.series-6` style slices and legend swatches, cycling for additional rows.

```markdown
<!-- layout: metric-pie | section: Demonstration | unit: decimal | lang: en -->
# Where the example<br>==total goes.==

## 65%
The main category represents most of the example total.

| Category | Value | Detail |
| --- | ---: | --- |
| Main category | 65 | Primary group |
| Other category | 35 | Remaining group |

<!-- notes -->
These are invented values used to illustrate the format.
```

### `quality`: subtitle and comparison table

The first top-level paragraph becomes `.slide-subtitle`. The first Markdown table becomes `.quality-table`. Table cell content remains Markdown-rendered text; it is not converted into chart values. This layout requires a table, but not the chart layouts' two-data-row minimum. Other body content is retained in `.layout-remainder`.

```markdown
<!-- layout: quality | section: Comparison | lang: en -->
# Compare the<br>==trade-offs.==

An illustrative comparison of two approaches.

| Criterion | Approach A | Approach B |
| --- | --- | --- |
| Setup | Simple | More configuration |
| Flexibility | Limited | Broader options |

> The preferred approach depends on the requirements.

<!-- notes -->
Replace these examples with findings supported by the supplied sources.
```

### `result`: large result, before/after values, and sections

The first top-level paragraph becomes `.slide-subtitle`. The first `##` heading becomes the large result; `stat-label` supplies its small label. A table with exactly two data rows and exactly two columns supplies the before/after flow. Extra rows or columns are rejected instead of silently discarded. Values can include units such as `100 items`; the tool separates leading numeric text from its trailing unit for display when the value has no inline markup. Formatted values retain their complete inline structure. It does not calculate a reduction from the table.

After the subtitle, statistic, and table have been extracted, remaining elements are grouped into `.result-section` blocks, with each `###` starting a new block. The default result grid has two columns.

```markdown
<!-- layout: result | section: Outcome | stat-label: Example reduction | lang: en -->
# Keep the value.<br>==Reduce the overhead.==

A simplified before-and-after example.

## −25%

| Stage | Size |
| --- | ---: |
| Before | 100 items |
| After | 75 items |

### Keep
The essential material.

### Change
The unnecessary duplication.

> Demonstration values, not a measured project result.

<!-- notes -->
Explain the calculation and distinguish the measured quantity from other outcomes.
```

### Custom layouts

An unrecognized valid layout name uses the generic renderer and is added as the slide's CSS class. A name must begin with a lowercase ASCII letter and contain only lowercase letters, numbers, underscores, and hyphens. Use a lowercase name such as `two-column`; do not use a CSS selector, multiple class names, or a name beginning with a digit.

With `layout: two-column`, target `.slide.two-column` and `.two-column .generic-content` in `slides.css`. The tool does not infer a new content parser from the name. Use normal Markdown order, CSS selectors, or sanitized class-based HTML wrappers to build the design. A custom layout is not a way to add executable code.

### Additional Markdown layouts

Select a layout in the first slide metadata comment. Every slide still needs its `#` title. The layouts below use ordinary Markdown for content and preserve its source order; they do not shrink text or truncate extra items. The fixed slide canvas does not grow with content, so split a crowded slide or adjust the deck CSS when content exceeds the available space.

For `columns`, `cards`, `timeline`, `roadmap`, and `faq`, use a repeated heading level for the blocks. The shallowest **direct** heading level present below the slide title (`##` through `######`) starts each block. For example, if the slide has `###` and `####` headings, each `###` starts a block and `####` remains inside that block. A heading nested inside a list, quote, or other element never starts a new block. Text before the first block stays above the blocks at full width; content after the last heading stays in that final block. With no block headings, all content forms one block. An empty slide body produces no blocks.

| Layout | Arrangement and metadata |
| --- | --- |
| `columns` | Two equal columns in reading order; one block uses the full width, and additional blocks form new rows. |
| `cards` | Equal cards, up to three per row by default. `columns: 1`, `2`, `3`, or `4` chooses the maximum cards per row. `numbered: true` generates consecutive badges. |
| `numbered-list` | Ordinary ordered lists with generated circular markers. List starts, item order, nested lists, and supporting paragraphs remain intact. |
| `timeline` | Vertical event blocks in authored order. Optional `[Q1](#date)` labels work inside the event heading or first paragraph. |
| `roadmap` | Equal-width phase blocks, up to four per row by default. `columns: 1` through `4` chooses the maximum phases per row. Extra phases wrap to another row. Width never implies duration. |
| `tree` | Ordinary nested lists with connecting rules. `icons: folders` adds generated folder icons to each item; `icons: none` is the default. |
| `faq` | Question headings and complete Markdown answers. `bubbles: true` adds speech-bubble styling; `bubbles: false` is the default. |

For cards and roadmaps, a row reserves `min(total block count, selected columns)` equal tracks. A short final row keeps those track widths and fills from the left. The `columns` setting is an author-controlled row width of one to four, not a maximum total item count. There is no hidden overflow bucket or omitted-item limit. `columns` layout itself always uses at most two columns. Invalid option values report an error instead of silently selecting a different layout.

### Columns and cards

```markdown
<!-- layout: columns | section: Approach -->
# Two complementary ideas

This introduction remains above both columns.

### Design
Use **clear names** and short feedback loops.

#### Supporting detail
- Keep related content together.
- Preserve this list in its column.

### Delivery
Make the result easy to inspect and change.
```

The same heading/body structure works for three messages, a multirow principles grid, and numbered decisions:

```markdown
<!-- layout: cards | numbered: true | columns: 3 -->
# Three decisions

### Keep the source readable
Write titles and bodies in ordinary Markdown.

### Make changes explicit
Use a small set of metadata options.

### Keep every item
Additional cards continue onto the next row.
```

Remove `numbered: true` for unnumbered cards. Add further heading/body blocks for a principles grid, or set `columns: 2` for two wider cards per row. Generated numbers are presentation artwork; they are not inserted into `slides.md`.

### Statements and supporting paragraphs

```markdown
<!-- layout: numbered-list -->
# Decisions and consequences

1. **Make the first statement.**

   Explain the consequence in a supporting paragraph.

   - A nested supporting detail stays nested.

2. **Make the second statement.**

   Explain its consequence, preserving *inline emphasis*.
```

Indent each supporting paragraph to the list item's content indentation (three spaces for `1. `). Blank lines separate paragraphs. The rendered list remains an ordered list; badges replace its visible number markers. Nested lists keep their own list formatting. An ordered list starting with `4.` starts its badges at 4.

### Timeline and roadmap

```markdown
<!-- layout: timeline -->
# Events in our chosen order

### [2027 Q1](#date) Discover
Learn what the users need.

### Build
[2027 Q2](#date) Deliver a usable first version.

### Review
This event deliberately has no date.
```

Use `layout: roadmap | columns: 3` with the same heading/text structure for horizontal phases. Dates are optional text labels, remain where authored, and do not sort events or determine phase widths. A date inside an event heading appears as a small line above the title; a date in a paragraph stays inline. Use a single line of short text for a label; no date parser is involved.

Roadmaps connect each phase to the next with an arrow, using the measured box sizes. Phases read left to right within each row; a connector through the gap between rows leads from the last phase to the first phase in the next row. A single column connects vertically. There are no milestone dots or accent top borders. Connections refresh when text, fonts or styling change and use the shared connector color, width and corner radius in preview and print.

### Tree and FAQ

```markdown
<!-- layout: tree | icons: folders -->
# Project structure

- **Application**
  - Source
    - Renderer
    - Components
  - Tests
- Documentation
```

Omit `icons: folders` for an organization, topic, or other hierarchy that is not a filesystem. Unordered and ordered nested lists retain the same parent/child structure and inline formatting.

```markdown
<!-- layout: faq | bubbles: true -->
# Questions and answers

### Can answers contain lists?
Yes. The complete answer remains in the same block.

- One detail
- Another detail

### Can this be plain?
Set `bubbles: false`, or omit the option.

#### Further detail
This deeper heading belongs to the second answer.
```

### Reusable content components

Components are available inside every layout. Their rendered structure is generated after Markdown sanitization; source authors never need to paste SVG or HTML.

The following **presentation-specific extension** uses ordinary Markdown link syntax with reserved fragment destinations. Elsewhere the source remains readable as a text link. These exact fragments become noninteractive components in the presentation; other fragments remain ordinary links.

| Source | Result |
| --- | --- |
| `[3](#badge)` | A badge containing the authored number. Cards and numbered lists can generate numbers automatically. |
| `[Ready](#dot-accent)` | A text label beside an accent-colored dot. |
| `[Context](#dot-muted)` / `[Primary](#dot-ink)` | A dot using a shared muted or ink color. |
| `[Series](#dot-series-2)` | A dot using chart series 2. Series 1 through 6 are supported. |
| `[Cycle](#circle)` | A circle containing short text; control its size with `--circle-size`. |
| `[Complete](#icon-check)` | A generated SVG icon followed by its visible text label. |
| `[Q1](#date)` | A small date or phase label. |

The SVG icon names are `folder`, `file`, `check`, `cross`, `arrow-right`, `info`, `warning`, and `star`. For example, `[Read me](#icon-file)` uses the file icon. Artwork is decorative and the text remains the accessible label. Inline formatting such as `[**Ready**](#dot-accent)` survives. Literal examples inside inline code or fenced code stay literal. Unknown icon names or dot variants remain ordinary fragment links; there is no custom SVG payload or arbitrary color-string parser.

Callouts and speech bubbles use Markdown alert blocks, keeping their entire body in normal content flow:

```markdown
> [!CALLOUT] A useful reminder
> Keep **important context** alongside the relevant content.
>
> - Supporting detail

> [!BUBBLE] A spoken observation
> This uses the same content structure with a visual tail.

> [!WARNING] Never do this
> Do not discard someone's work to resolve an error.
```

`CALLOUT`, `BUBBLE`, and `WARNING` are presentation alert types. The marker and optional title are retained in the visible heading. Ordinary unmarked blockquotes stay inside new layout content. The original layouts retain their existing separate slide-note treatment.

For an ordinary "never do" list, use `list: warning`; it styles the outermost lists without changing their content or introducing another layout:

```markdown
<!-- layout: generic | list: warning -->
# Never do

- Discard authored text.
- Hide an error.
  - Nested detail remains nested.
```

The shared style selectors are `.content-panel`, `.content-title`, `.component-badge`, `.component-circle`, `.component-label`, `.component-dot`, `.component-icon`, `.component-callout`, `.component-bubble`, and `.component-warning-list`. Cards and diagram nodes can share `.content-panel` and `.content-title`; numbered-list markers and cards use `.component-badge`; chart legends can reuse `.component-label` and `.component-dot`. Generated icons use SVG `stroke: currentColor`, so change their `color` through CSS. Existing imported SVG assets remain separate artwork.

Layout-specific selectors include `.content-column`, `.content-card`, `.card-heading`, `.numbered-statements`, `.numbered-statement-body`, `.timeline-event`, `.roadmap-phase`, `.tree-root`, `.tree-branches`, `.tree-item`, `.faq-item`, and `.faq-answer`.

Optional component-level variables allow detailed overrides without changing a whole brand: `--badge-bg`, `--badge-color`, `--circle-size`, `--circle-bg`, `--circle-color`, `--dot-size`, `--warning-bg`, `--warning-color`, `--warning-accent`, and `--layout-content-gap`. The components otherwise use the common color, type, spacing, radius, border, chart-series, and connector variables.

```css
.content-card { --component-bg: #f0f4f8; }
.faq-item { --component-radius: 20px; }
.component-badge { --badge-bg: #243c54; }
.icon-folder { color: var(--accent); }
```

Keep decorative shapes in `slides.css` or existing imported artwork. These components do not add a shape editor or enable arbitrary inline SVG in Markdown.


## Source-only diagrams

A fenced `diagram` block is the one renderer-specific diagram extension. Ordinary Markdown viewers display readable source code. Nodes use HTML text; the application generates the SVG connectors. No raw SVG or HTML needs to be authored. The block stays in `slides.md`, with appearance overrides in `slides.css` and referenced images/fonts in the existing ZIP assets.

Simple diagrams need only node declarations and edges:

````markdown
```diagram
node collect "Collect" at 40,100
  | Gather **customer feedback**.
node review "Review" at 520,100
  | Choose the next improvement.
edge collect.right -> review.left label "Feedback"
```
````

Coordinates are local CSS pixels, measured from the top-left of the diagram canvas. The default canvas is **1360 × 480**, and the default node width is **260**. Nodes grow vertically to fit their title and Markdown body. Placement is explicit: every node has an `at x,y` location. The renderer never rearranges the nodes. It horizontally centers the visible drawing within the figure, including groups, routed bends and labels, by translating the whole canvas together; unused canvas space does not bias alignment. Vertical placement follows the authored coordinates.

Use `canvas width height` to choose another canvas size and optional `title "Text"` to add a visible caption above it. Keep the canvas within the available slide content area. A diagram is not automatically scaled down to fit an arbitrary column.

Each statement occupies one line. Blank lines and lines beginning with `#` are ignored. Indent a body line and prefix it with `|`; a `|` line containing no text keeps a blank Markdown line. Body lines belong to the most recent node until another declaration. Remove the initial `|` and one following space to obtain the Markdown that is rendered. Further indentation is preserved, so nested lists and code can be authored. To include a Markdown table, write two pipes at the start of each table line: one for the description prefix and one for the table.

Titles and edge labels are **plain text in double quotes**. JSON escapes such as `\"`, `\\` and `\n` are supported. Markdown formatting belongs in node bodies. Body Markdown passes through the same sanitizer and local-asset resolver as other slide content; executable HTML and arbitrary SVG remain disallowed.

### Exact declarations

| Declaration | Required source | Optional properties |
| --- | --- | --- |
| Canvas | `canvas 1360 480` | One per diagram; width and height must be positive. |
| Caption | `title "Release process"` | One per diagram. |
| Node | `node review "Review" at 440,140` | `width 260`, `variant light` |
| Node body | `  | **Supporting** Markdown.` | Any number of lines; `  |` keeps a blank line. |
| Group | `group team "Team" members collect,review` | `variant light`, `padding 24` |
| Shared bend line | `bundle dispatch x=800` | Use `y=300` for a horizontal line. |
| Connection | `edge collect.right -> review.left` | `via dispatch`, `bends 600,430;500,430`, `arrows end`, `dashed`, `label "Text"`, `label-at 0.5` |

Optional properties can appear in any order after the required fields. A property cannot be repeated. IDs begin with a letter and contain at most 64 letters, digits, underscores, or hyphens. IDs are case-sensitive and unique across nodes, groups and bundles. Node references, group membership and bundle references may appear before the corresponding declaration. Groups reference node IDs, not other groups.

The supported node and group variants are `light`, `dark`, `accent`, and `optional`. Optional nodes and groups have a dashed border. Groups surround the actual measured bounds of their members, with space for their title and padding; their bounds follow text, font, width and position changes. A node can belong to more than one group. Overlapping groups draw in declaration order.

Numbers are ordinary decimal values, optionally negative for coordinates. Exponents, percentages, CSS lengths and expressions are not accepted in diagram source. Coordinates are bounded to ±100,000 and positive dimensions to 100,000. There must be at least one node. Per-block limits are 100 nodes, 300 edges, 50 groups, 32 explicit bend points per edge, and 256 KiB of source text.

### Attachment, routing and labels

An endpoint is `node.side`, where the side is `top`, `right`, `bottom`, or `left`. Add `@fraction` to choose a position along that side, for example `review.bottom@0.75`. The default is `0.5`, the center. Fractions range from **0 to 1 inclusive**. Top and bottom fractions run left to right; left and right fractions run top to bottom.

Endpoints attach to measured node borders. Connectors leave the source side and approach the target side using horizontal and vertical segments. Corners are rounded according to the shared connector radius. The renderer chooses a short orthogonal route and avoids the two endpoint boxes when possible. **It does not provide general obstacle avoidance**: place nodes and author bend lines to keep connectors clear of other nodes and labels.

`via x=800` forces a shared vertical bend line; `via y=300` uses a horizontal line. Define `bundle dispatch x=800` and use `via dispatch` on several edges to keep their shared line in one place in the source. Extra elbows preserve the specified attachment directions when a line is behind a node's attachment side. A route may share only part of its bend line with another route, depending on the attachment locations.

`bends 622,430;518,430` supplies explicit points in canvas coordinates, in order. Use **2–32 points**, separated by semicolons without spaces. Consecutive points must share x or y, be distinct, and cannot immediately reverse direction. The renderer bridges the first and last points to the measured attachment sides with orthogonal elbows. Authored collinear points may be merged into a single segment without changing the route. Use explicit bends for reproducible loop shapes; self-edges also work with automatic routing. `via` and `bends` are mutually exclusive.

Arrowheads are `arrows end` by default. `arrows both` adds a head at each endpoint; `arrows none` draws a connection without heads. `dashed` changes the connector stroke, independently of node variants. `label "Text"` adds a label; optional `label-at 0…1` places its center at that fraction of the orthogonal path's total length. The default label position is `0.5`. Fractions refer to the path before corner rounding. Labels can wrap, and their placement is not automatically checked for overlap.

```diagram
title "From feedback to release"
canvas 1360 500

node collect "Collect" at 40,140 variant light
  | Capture **customer feedback**.
node review "Review" at 440,140 variant dark
  | Agree on the next improvement.
node release "Release" at 920,80 variant accent
  | Ship a focused change.
node optional "Follow up" at 920,320 variant optional
  | Optional customer interview.

group team "Product team" members collect,review padding 20
bundle dispatch x=800

edge collect.right -> review.left label "Feedback"
edge review.right@0.25 -> release.left@0.75 via dispatch label "Approved"
edge review.right@0.25 -> optional.left via dispatch arrows none dashed label "If useful" label-at 0.8
edge review.bottom@0.7 -> review.bottom@0.3 bends 622,430;518,430 arrows both label "Refine"
```

### Appearance and geometry overrides

Diagram nodes share `.content-panel` surfaces and `.content-title` headings with other components. Node/group variants use the semantic paper, ink, surface and accent colors. Connectors use `--connector-color`, `--connector-width`, `--connector-radius`, and `--connector-dash`; typography and surfaces use the shared type, component padding, gap, border and radius variables. `--connector-radius` is a CSS length, such as `10px` or `0.5rem`. The optional `--diagram-connector-gap` length controls the connector's outward clearance (default `24px`). Zero or subpixel values retain a 1 px minimum outward segment so arrowheads enter the selected side correctly.

Generated numeric placement rules use custom properties in a stylesheet, with **no inline `style` attributes**. Normal CSS properties can override a node's position or dimensions:

```css
.diagram-node[data-node-id="review"] {
    left: 460px;
    top: 150px;
    width: 300px;
    --component-radius: 8px;
}

.diagram-node[data-node-id="review"] .diagram-node-body {
    font-size: 22px;
}

.source-diagram {
    --connector-color: #4760b8;
    --connector-width: 3px;
    --connector-radius: 12px;
    --connector-dash: 8 6;
}
```

Use `left`, `top`, width and normal text sizing to move or resize nodes. The routing coordinate system follows normal layout; transforms applied directly to individual nodes are not a positioning API. The editor's outer preview scaling does not affect routing. Keep the canvas's zero padding/border and absolute node positioning when customizing it.

The same generated content and route calculations are used in preview and the print document. Geometry refreshes after changes to source, slide CSS, node/group sizes, loaded images, and fonts. Hidden preview slides are measured when shown; the print document measures all slides in its own layout. A malformed diagram reports the source line and rejects the new build before the last valid presentation is replaced. The Markdown and CSS editors retain the author's source.

## Numeric chart values

`unit` controls how the second column of a `metric` or `metric-pie` table is parsed; it does not control how the label is printed. The displayed labels, values, and details preserve their sanitized Markdown inline formatting, links, components, and explicit text protection. Numeric parsing uses their text content.

| `unit`             | Input conventions                                                 | Example and parsed value          |
|--------------------|-------------------------------------------------------------------|-----------------------------------|
| `number` (default) | Periods group thousands; a comma separates decimals.              | `1.234,5` becomes 1234.5.         |
| `decimal`          | Commas group thousands; a period separates decimals.              | `1,234.5` becomes 1234.5.         |
| `duration`         | Nonnegative whole minutes marked `min` and/or seconds marked `s`. | `4 min 03 s` becomes 243 seconds. |

Choose the unit explicitly for chart slides. Thousands groups must contain exactly three digits. `2.75` is valid with `unit: decimal` and is rejected with `unit: number`; write `2,75` for the latter. A single leading currency symbol (`€`, `$`, `£`, `¥`), a trailing currency/percent symbol, or unit text separated from the number by whitespace may be displayed. Abbreviations such as `1k`, arithmetic expressions, ranges, scientific notation, colon-formatted durations, arbitrary letter prefixes, and negative values are rejected. Use ordinary digits and the documented separators. Do not mix incompatible units in one chart.

## Styling contract

The slide canvas is fixed at **1600 × 900 CSS pixels**. The editor scales this canvas to the preview viewport; it does not reflow slides, shrink text automatically, or paginate overflow. Change design through `slides.css`, then review every slide after changing typography or spacing. Long protected tokens and large diagrams can still exceed the available content area.

Both the preview and complete print document receive the same neutral defaults, component styles, deck CSS, and local assets. Canvas dimensions, slide visibility, and page breaks are protected by the application's `slide-mechanics` CSS layer. Ordinary unlayered deck CSS remains free to change visual rules. Do not define application layers or target `html`, `body`, `#deck`, or hidden-slide mechanics; target `.slide` and its components instead.

### Shared brand tokens

Set the base palette, type scale, font families, and spacing steps on `:root` for the whole deck. For a local variation, override the role or component token consumed by the target, such as `--font-title`, `--component-padding`, or `--component-bg`. Token values are CSS, not Markdown metadata. `--display`, `--body`, and `--mono` are font-family lists; `--type-scale` is a positive unitless multiplier; size, spacing, border, and radius tokens are CSS lengths. `--connector-dash` is an SVG dash list such as `9 7`.

| Tokens | Meaning |
| --- | --- |
| `--paper`, `--ink`, `--muted` | Slide background, main text, and supporting text. |
| `--surface`, `--rule`, `--context` | Component surfaces, borders/rules, and contextual bar color. |
| `--accent`, `--accent-text`, `--on-accent` | Accent artwork, links/highlight text, and text on accent surfaces. |
| `--display`, `--body`, `--mono` | Heading, body, and code font families. Bundle fonts using `@font-face` in this same stylesheet. |
| `--type-scale` | Set on `:root` to scale all default text roles together; default `1`. Individual role overrides take precedence. |
| `--font-body`, `--font-small`, `--font-caption`, `--font-footer` | Body, supporting copy, small labels, and footer type sizes. Defaults at scale 1: 28, 20, 19, and 16 px. |
| `--font-title`, `--font-title-cover`, `--font-h2`, `--font-h3` | Slide title, cover title, and secondary heading sizes. Defaults: 73, 90, 44, and 30 px. |
| `--font-stat`, `--font-number`, `--font-code`, `--font-table` | Large metric, chart number, code block, and table sizes. Defaults: 145, 43, 24, and 26 px. |
| `--line-height`, `--heading-line-height` | Body and heading line-height ratios, initially 1.45 and 1.16. |
| `--weight-body`, `--weight-heading`, `--weight-strong` | Body, display heading, and emphasized text weights. |
| `--space-xs`, `--space-sm`, `--space-md`, `--space-lg`, `--space-xl` | Shared spacing steps, initially 8, 16, 24, 40, and 64 px. |
| `--layout-gap`, `--layout-content-gap`, `--column-gap` | Layout separation, new-layout top separation, and legacy column spacing. |
| `--slide-padding-top`, `--slide-padding-inline`, `--slide-padding-bottom` | Content insets inside the fixed slide canvas, initially 140, 88, and 100 px. |
| `--header-top`, `--footer-bottom` | Header/footer positioning inside the fixed canvas. |
| `--component-gap`, `--component-padding`, `--component-radius`, `--component-border-width` | Shared spacing, padding, corner rounding, and border width across panels, cards, diagrams, and other shared panels. |
| `--component-bg`, `--component-color` | Shared panel background and text color. Diagram variants intentionally select semantic colors. |
| `--table-padding-block`, `--table-padding-inline` | Markdown table cell block and inline padding. |
| `--series-1`, `--series-2`, etc., `--chart-radius` | Chart-series colors and bar corner radius. Pie charts preserve the accent's OKLCH lightness and chroma and space hues evenly around the circle according to the number of categories, including zero-valued legend entries. Three categories use 120-degree spacing. Slice fills, legend dots and category names share each color. Set `--series-N` to override the Nth category; unspecified colors remain automatic. Standalone series dots use six hues spaced 60 degrees apart. OKLCH is the cylindrical form of OKLab. |
| `--connector-color`, `--connector-width`, `--connector-radius`, `--connector-dash` | Diagram connectors; timeline/tree/roadmap rules share color and width. |
| `--warning-bg`, `--warning-color`, `--warning-accent` | Warning surfaces, text, and marker/border color. |
| `--badge-bg`, `--badge-color`, `--dot-size` | Optional badge and dot refinements; defaults follow shared accent/type values. |
| `--circle-size`, `--circle-bg`, `--circle-color` | Optional text-circle refinements. |
| `--diagram-connector-gap` | Routing clearance outside diagram nodes; defaults to 24 px. |

Only use positive values for typography, nonnegative lengths for spacing/radii, and a connector width greater than zero. The editor does not lint arbitrary CSS; browsers ignore invalid declarations. The source keeps authored CSS unchanged.

Derived defaults are resolved where they are declared, on `:root`, before descendants inherit them. For example, setting only `--type-scale` on one slide does not recalculate its inherited `--font-*` values, and a local `--space-md` does not recalculate inherited component padding. Automatic chart colors are resolved on the chart elements and follow the local accent. Override dependent tokens explicitly for a local design:

```css
.slide.cards {
  --font-title: 64px;
  --font-body: 24px;
  --font-h3: 28px;
  --component-padding: 20px;
  --component-bg: #eef5f6;
}
.slide.metric-pie {
  --series-1: #087f8c;
  --series-2: #70b6bd;
}
```

### Minimal brand stylesheet

This complete `slides.css` changes typography, color, spacing, and rounding throughout the provided layouts and components:

```css
:root {
  --paper: #ffffff;
  --ink: #183142;
  --muted: #526875;
  --surface: #eef5f6;
  --rule: #c7dadd;
  --accent: #087f8c;
  --on-accent: #ffffff;
  --display: Georgia, serif;
  --body: system-ui, sans-serif;
  --type-scale: 0.95;
  --component-gap: 28px;
  --component-padding: 28px;
  --component-radius: 20px;
  --connector-width: 3px;
}
```

Bundled fonts need both declarations and selection. Add `@font-face` rules in this same `slides.css` and set `--display`/`--body` to the declared families. There is no required theme file, theme selector, or brand service.

### Detailed visual overrides

Stable component selectors are public hooks. Use ordinary CSS when one component needs a different visual rule:

```css
.content-card {
  --component-bg: #e8f2fb;
}
.content-card:has([id$="-clear-ownership"]) .content-title {
  color: var(--accent);
}
.faq-item {
  --component-radius: 28px;
}
.numbered-statements .component-badge {
  --badge-bg: var(--ink);
}
.diagram-node[data-node-id="review"] {
  border-style: dashed;
  width: 300px;
}
.diagram-edge {
  --connector-width: 4px;
}
.icon-folder { color: var(--accent); }
```

| Area | Stable selectors |
| --- | --- |
| Common structure | `.slide`, `.slide-title`, `.slide-top`, `.slide-kicker`, `.brand`, `.slide-footer`, `.slide-source`, `.slide-counter`, `.slide-note` |
| Existing layouts | `.generic-content`, `.cover-columns`, `.cover-section`, `.caveat-panel`, `.metric-layout`, `.metric-stat`, `.quality-table`, `.result-summary`, `.result-stat`, `.stat-label`, `.size-flow`, `.size-step`, `.size-step-label`, `.size-step-value`, `.size-arrow`, `.result-columns`, `.result-section`, `.layout-remainder` |
| Layout blocks | `.layout-content`, `.layout-preface`, `.content-column`, `.content-card`, `.card-heading`, `.numbered-statements`, `.numbered-statement-body`, `.timeline-event`, `.roadmap-phase`, `.tree-root`, `.tree-branches`, `.tree-item`, `.faq-item`, `.faq-answer` |
| Shared primitives | `.content-panel`, `.content-title`, `.component-badge`, `.component-circle`, `.component-label`, `.component-dot`, `.component-icon`, `.component-date`, `.component-callout`, `.component-bubble`, `.component-warning-list` |
| Tables | `.align-left`, `.align-right`, `.align-center`; actual `<table>`, `<th>`, and `<td>` semantics are retained. |
| Charts | `.comparison-chart`, `.chart-row`, `.chart-row.focal`, `.chart-label`, `.chart-value`, `.chart-bar`, `.chart-detail`, `.pie-svg`, `.pie-slice`, `.pie-legend`, `.pie-legend-dot`, `.series-1` through `.series-6` |
| Diagrams | `.source-diagram`, `.diagram-canvas`, `.diagram-node`, `.diagram-node-title`, `.diagram-node-body`, `.diagram-group`, `.diagram-group-title`, `.diagram-edge`, `.diagram-edge-dashed`, `.diagram-arrow`, `.diagram-edge-label`, `.diagram-variant-light`, `.diagram-variant-dark`, `.diagram-variant-accent`, `.diagram-variant-optional` |
| Text protection | `.protected-token`; preserve its no-wrap behavior when applying visual overrides. |

**SVG and HTML use different paint properties.** Chart rectangles/slices and arrowheads use `fill`; connectors and generated icon outlines use `stroke`. HTML panels/swatches use `background` or `background-color`, and HTML text uses `color`. The shared series variables feed both SVG slices and HTML legend dots. Generated icons use `stroke: currentColor`, so `.icon-folder { color: ... }` works. Direct `.series-*` overrides should set both `fill` and `background-color` when both are intended. Imported SVG images are external assets: editing page CSS does not rewrite their internal artwork.

All presentation CSS, including `@font-face`, stays in `slides.css`. External stylesheets, `@import`, and scripts are blocked. Source Markdown supplies no inline style attributes or arbitrary SVG; the renderer creates its own SVG and numeric geometry styles. Canvas size and print pagination are application mechanics and are not brand options.

Use a card's heading ID with `:has()` when an accent belongs to a selected card; a selector based on the heading needs updating if that heading changes. Roadmap arrows share `.diagram-edge` and `.diagram-arrow` styling with source diagrams. Scope a rule to `.source-diagram` or `.roadmap-connectors` when the two need different treatments.


## Fonts inside the presentation ZIP

Font assets can be packaged inside the presentation ZIP. The asset loader recognizes `.woff2`, `.woff`, `.ttf`, and `.otf` extensions and assigns font MIME types. Actual decoding still depends on the font file and browser. Use valid font files that you are authorized to package and distribute.

Place the files in the ZIP, then reference them from `slides.css` with relative `url(...)` sources:

```css
@font-face {
  font-family: "Deck Text";
  src: url("fonts/deck-regular.woff2") format("woff2");
  font-style: normal;
  font-weight: 400;
  font-display: swap;
}

@font-face {
  font-family: "Deck Text";
  src: url("fonts/deck-bold.woff2") format("woff2");
  font-style: normal;
  font-weight: 700;
  font-display: swap;
}

:root {
  --body: "Deck Text", Arial, sans-serif;
  --display: "Deck Text", Arial, sans-serif;
}

body,
p,
li {
  font-weight: 400;
}

h1,
h2,
h3,
strong,
.chart-value,
.pie-legend-value,
.size-step-value {
  font-weight: 700;
}
```

Use your actual asset names and actual weights. Add separate faces for other weights or italic text as needed. The neutral defaults use a light body weight and heavier heading weights, so align the CSS weights with the faces supplied for the intended appearance.

A `src: local("...")` rule only looks for an installed font; it does not load a matching file from the ZIP automatically. Add or replace it with `url("fonts/...")` for a self-contained presentation. Supplying a file without referencing it is not enough.

During rendering, references to ZIP font files are replaced with embedded `data:font/...;base64,...` URLs containing the actual imported bytes. The same rewritten CSS is applied to the preview and the separate print document, and fonts are loaded in each document's own font set. This avoids requiring the slide iframe to fetch a font through a parent-created Blob URL. Images and media continue to use temporary Blob URLs.

The editor's CSS keeps the original relative paths. Export retains the source CSS and the imported font bytes, without inserting runtime data URLs or Blob URLs into the downloadable source files. Existing authored data URLs are retained. Network font URLs and CSS imports remain blocked.

Font sources can use quoted filenames with spaces, commas, parentheses or Unicode, percent-encoded paths, CSS-escaped filenames and CSS-escaped `url` function names. Always match the real ZIP path and filename case. Missing paths are reported, not guessed. Use `format("woff2")`, `format("woff")`, `format("truetype")` for TTF or `format("opentype")` for OTF; the format hint is optional. `format("ttf")` and `format("otf")` are not the appropriate hints.

Both declaration and selection matter. Set `--body` for default body text and `--display` for default headings, or explicitly target the relevant selectors. Changing only `body { font-family: ... }` does not override an explicit font family on headings. Prefer a ZIP `url(...)` source before any `local(...)` alternative when the bundled font should take precedence.

### Font diagnostics

Expand **Fonts & assets** beneath the editors. It reports font files in the archive, unreferenced font files, missing or blocked CSS paths, local-only declarations, and font decoding status in the preview and print documents. It also shows the requested CSS family lists and weights for the current heading and body text.

**Decoded** confirms that the browser accepted a font face. It is not proof that every character uses that face; CSS selection, weights, styles, Unicode ranges, glyph coverage and fallback still apply. The report deliberately does not present CSS family lists or `document.fonts.check()` as a rendered-font inspection. Use **Copy report** to share the diagnostic text. Keep font sources in `slides.css`; no font registration script is required in a presentation.

The current aside edits only `slides.md` and `slides.css`; it is not a font-file or asset upload manager. To add or replace binary assets, download the presentation ZIP, add the files and update paths using an archive tool or extracted folder, create the ZIP again, then use **Open ZIP** to reload it. Zip the presentation contents, not the tool installation.

CSS `sourceMappingURL` and `sourceURL` debugging comments are omitted only from the runtime stylesheets. Their original text remains in the editor and downloaded ZIP; they do not define font assets.

## Images, links, and isolation

Markdown images, the metadata `logo`, and CSS `url(...)` references can use files in the ZIP. Relative asset references are resolved against the presentation root, including when they occur inside CSS declarations. Missing or unsupported references are reported in Fonts & assets and do not become requests to a remote server. Remote images, remote fonts, external stylesheets, CSS imports, and slide scripts are blocked.

Ordinary HTTP(S) and email links are allowed for user-initiated navigation. That is different from loading remote content as a slide asset. Relative links to extra ZIP documents are not an attachment-download mechanism; the application preserves those documents in the archive but does not expose them through arbitrary Markdown file links.

Prefer Markdown for content. For a custom layout that needs HTML, use sanitized structural elements with classes and define their styles in `slides.css`. Do not rely on event handlers, script execution, inline styles, or unsanitized embedded content. The tool is not a general-purpose HTML application container.

## Import, edit, export, and check

Open the tool, choose **Open ZIP**, and select the presentation ZIP without extracting it for import. Both source editors update the preview automatically. **Download ZIP** writes the current Markdown and CSS plus imported assets. Source text may have browser-normalized line endings and UTF-8 BOMs are not retained; binary assets remain unchanged.

Invalid Markdown can leave the last valid slides visible while the unfinished source remains editable and downloadable. A successful download alone therefore does not prove a presentation is renderable. Check that no preview error is shown, navigate through every slide, and re-import the exported ZIP. Also check the print output separately when printing matters.

A deck-specific style guide complements this technical reference. It can specify colors, typography, tone, and composition, but must not override the implemented ZIP or Markdown syntax.

## Reusable authoring prompt

Use this template with the format reference, source material, and available assets.

```markdown
Create a presentation for the local Slides tool.

Topic: [topic]
Objective: [what the audience should understand or decide]
Audience: [audience]
Language: [language]
Length: [slide count or speaking duration]
Sources: [source files]
Visual style: [design guide or description]
Available assets: [image and font filenames]

Follow PRESENTATION_FORMAT.md for Markdown, metadata, layouts, and diagrams.
Keep each slide within the 1600 x 900 canvas and put speaker notes after
<!-- notes -->. Put presentation styling in slides.css.

Deliver one ZIP containing slides.md, slides.css, and all referenced local
assets. Exclude the tool's HTML, JavaScript, and one.css.
```
