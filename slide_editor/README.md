# Slides

A local Markdown-and-CSS presentation editor. There is no build step and no presentation service or account.

## Authoring reference

See [PRESENTATION_FORMAT.md](PRESENTATION_FORMAT.md) for ZIP contents, Markdown syntax, layouts, CSS hooks, asset packaging, and an authoring prompt. Use a separate design guide for typography, colors, and composition.

## Open the tool

Open `slide_editor/index.html` from the web workspace in a modern browser. Keep the application files in `slide_editor` and the shared `one.css`, `one.js`, and font assets in its parent directory. Click **Open ZIP** and select a presentation archive. Leave the presentation ZIP compressed when importing it.

The header, responsive main/aside grid, controls, surfaces, typography and dialogs use the shared `one.css`. Shared UI helpers and ZIP generation load from `../one.js`; Markdown rendering uses `../md-renderer.js`. Application-specific rules and inert slide defaults live in `index.html`; additional presentation rules live in each presentation's `slides.css`. Keep the adjacent JavaScript modules with the editor. There is no application build step or runtime package dependency.

The interface uses the local Inter and Material Symbols font assets provided by the shared stylesheet. Keep those assets alongside `one.css` when packaging the tool.

Some browser configurations restrict local-file storage or browser APIs. A local static server is another way to open the tool:

```sh
cd path/to/web
python -m http.server 8000
```

Then open `http://localhost:8000/slide_editor/` in your browser. The tool requires JavaScript, CSS `:has()` and `light-dark()`, `ResizeObserver`, and the normal browser Blob/stream APIs. Compressed ZIP import additionally requires `DecompressionStream("deflate-raw")`; uncompressed ZIPs do not need the decompressor.

## Edit and present

The aside has separate, continuously editable **slides.md** and **slides.css** fields. Both update the preview after a short debounce. On smaller screens, the header's menu control opens the same aside as a drawer.

**Add slide** inserts a new slide at the end. **Bold**, **Italic** and **Strikethrough** wrap selected Markdown. **Copy Markdown** copies the complete Markdown source. **New** starts a two-slide presentation with commented brand-token overrides and a sample SVG logo in each slide's top-right corner; replacing an edited deck asks for confirmation. The logo is included as `images/logo.svg` in the downloaded ZIP. Replace that asset with your own and retain the `logo` and `logo-alt` metadata on slides that should display it. Opening the tool restores an existing saved draft before offering this starter.

Use the arrow buttons or keyboard to navigate. Overview jumps to any slide; Notes shows the current slide's speaker notes. Present opens a full-screen canvas. Print uses a separate, complete slide document rather than printing the tool interface. The K shortcut retains the optional confetti effect and respects reduced-motion preferences.

The complete syntax and shortcuts are available through the info button at the top right.

## Presentation ZIP format

Required UTF-8 text files at the ZIP root:

```text
slides.md
slides.css
```

A single enclosing folder is also accepted. Include images and other referenced assets alongside those files or in subfolders. The required filenames are case-sensitive. Every additional non-directory file is retained in downloads, except macOS metadata files. For example:

```text
slides.md
slides.css
images/logo.svg
images/diagram.png
```

**Download ZIP** writes the current contents of both editors and all imported assets using shared `one.zip.create` in STORE mode. This keeps exported decks readable without native compression or decompression support. No tool HTML, temporary blob URLs or application styles are inserted into those source files. Textarea line endings are normalized by the browser; imported UTF-8 BOMs are not retained. Image/binary assets remain byte-for-byte unchanged. Export rejects nonportable asset paths, including characters such as `:` and `"`; rename those assets and update their source references before importing the deck.

**Open ZIP**, or dropping a ZIP onto the canvas, restores both editor files and resolves relative image and CSS `url(...)` references to local archive assets. Temporary image/media Blob URLs and embedded font data URLs exist only in the rendered slide documents. The ZIP reader supports stored and DEFLATE-compressed files, including data descriptors. It rejects encrypted, multi-part, large ZIP64, ambiguous, path-traversing or corrupt archives.

Limits: 32 MiB archive, 64 MiB total uncompressed, 16 MiB per file, 256 entries and 250 slides. Exports are checked against the same import limits so an exported file remains importable. Font binaries are not included with the supplied tool or sample presentation.

## Bundled fonts

Presentation ZIPs may contain font assets. The updated loader recognizes `.woff2`, `.woff`, `.ttf`, and `.otf`. Reference them with relative `url(...)` sources inside `@font-face` rules in `slides.css`; `local(...)` alone only uses an installed font. Imported font bytes and source-relative CSS paths are preserved on export. Network font URLs and CSS imports are blocked. There is no separate binary-asset upload control: add assets to the ZIP and import it again. Use font files you are authorized to package and distribute. No font binaries are included in this tool archive.

The loader now embeds ZIP font bytes as data URLs in the preview and print stylesheets. It does not depend on a font Blob URL created in the parent document. CSS URL parsing supports escaped characters and function names, quoted filenames with spaces or parentheses, percent-encoded paths, and a single enclosing ZIP folder. These substitutions only affect runtime CSS; exports keep the original relative sources and font bytes.

Expand **Fonts & assets** below the editors for a report showing the files in the ZIP, unreferenced fonts, missing or blocked URLs, local-only sources, per-document font decoding status, and the current slide's requested heading/body font families. **Decoded** means that the browser accepted the face, not that every glyph on the slide uses it. Use **Copy report** when diagnosing a presentation. Font loading is awaited before printing; reapplying unchanged CSS does not reset the font faces.

A font must be both declared and selected. `local(...)` does not read the ZIP, and a `body { font-family: ... }` rule does not override headings that already have their own font family. Set `--body` and `--display`, or target the relevant selectors. Use `format("truetype")` for TTF and `format("opentype")` for OTF, or omit the optional format hint; the hint is not the filename extension.

CSS source-map/sourceURL comments are omitted from the rendered copy, where relative debugging URLs have no useful archive location. Source files and ZIP downloads retain those comments. This is separate from font selection or decoding.

See the dedicated authoring reference for complete font examples.

## Markdown and CSS

Separate slides with `---` on its own line. Each slide needs a top-level `#` heading. Fenced code blocks can contain literal separator lines. `==text==` becomes highlighted text. Put `<!-- notes -->` on its own line before speaker notes.

Optional metadata goes at the very start of a slide:

```markdown
<!-- layout: cover | section: Introduction | footer: Source description | lang: en -->
# A clear ==main message.==

A subtitle.

### First point
Supporting copy.

### Second point
Supporting copy.

<!-- notes -->
Speaker notes, not shown on the slide.
```

Available layouts include `generic`, `cover`, `caveat`, `metric`, `metric-pie`, `quality` and `result`, plus the layouts below:

| Layout | Markdown structure and options |
| --- | --- |
| `columns` | Heading/body blocks in two equal columns. |
| `cards` | The same blocks as cards; `numbered: true` generates badges, and `columns: 1`–`4` controls row width. |
| `numbered-list` | An ordinary ordered list with indented, blank-separated supporting paragraphs. |
| `timeline` | Heading/body event blocks in authored order; `[Q1](#date)` is an optional label. |
| `roadmap` | Equal-width phase blocks connected by arrows in authored order; `columns: 1`–`4` controls phases per row. |
| `tree` | Nested lists; `icons: folders` adds generated SVG folder icons. |
| `faq` | Question headings and full Markdown answers; `bubbles: true` adds a speech-bubble treatment. |

Heading layouts group by the shallowest direct heading level below the slide title. Deeper headings remain inside their block. Prefaces, quotes, lists, trailing content, and extra blocks are retained; extra cards/phases wrap into additional rows. The fixed canvas does not grow or shrink text automatically, so split slides that contain too much content.

`list: warning` styles an ordinary warning list. An unknown lowercase layout name uses generic content and is available as a CSS class. Unknown metadata keys are ignored. Other recognized metadata keys are `logo`, `logo-alt`, `stat-label` and `unit`.

Chart tables use labels in column one, values in column two, and optional descriptions in column three. Their sanitized inline formatting and protected tokens survive rendering. `unit: number` uses periods for three-digit thousands groups and a decimal comma; `unit: decimal` uses commas for three-digit groups and a decimal point; `unit: duration` accepts `4 min 03 s`. Malformed numbers, signs, ranges, exponents and extra columns report an error. The `result` layout requires exactly two data rows and two columns. Unconsumed metric/quality content is retained below the primary layout.

### One brand stylesheet

The canvas is 1600 × 900. `slides.css` overrides neutral defaults within isolated preview and print documents. This small brand changes shared typography, colors, spacing and radii:

```css
:root {
    --ink: #183142;
    --surface: #eef5f6;
    --rule: #c7dadd;
    --accent: #087f8c;
    --display: Georgia, serif;
    --body: system-ui, sans-serif;
    --type-scale: 0.95;
    --component-padding: 28px;
    --component-gap: 28px;
    --component-radius: 20px;
}
```

Set `--series-1` through `--series-6` for chart colors and `--connector-color`, `--connector-width`, `--connector-radius` and `--connector-dash` for connections. The complete semantic token table and stable selector contract are in `PRESENTATION_FORMAT.md`.

Detailed brands can use ordinary CSS, for example `.content-card { --component-bg: var(--paper); }` or `.faq-item { --component-radius: 28px; }`. Cards and diagram nodes share `.content-panel`/`.content-title`. SVG shapes use `fill`/`stroke`; HTML surfaces use `background`, and generated icons use `stroke: currentColor`. Canvas dimensions, visibility, and print pagination are protected application mechanics.

No inline style attributes are added by the tool. The renderer's table-alignment attributes become CSS classes. Diagram placement uses generated numeric stylesheet rules; chart/connector geometry uses generated SVG attributes.

### Components and technical identifiers

Use reserved Markdown fragment links such as `[3](#badge)`, `[Ready](#dot-accent)`, `[Cycle](#circle)`, and `[Done](#icon-check)`. Components preserve their labels and inline formatting; icons are fixed generated SVG artwork. Alert blocks beginning with `> [!CALLOUT]`, `> [!BUBBLE]`, or `> [!WARNING]` stay in content flow. No raw SVG or HTML wrapper is required.

Identifiers such as `ABC-123` and `blub-blab-11` receive generated no-wrap wrappers without replacing their hyphens. Ordinary hyphenated prose keeps normal wrapping. Protect any occurrence with `[a **formatted** phrase](#nowrap)`. Optional additional rules go at the very beginning of `slides.md`:

```markdown
<!-- text-protection: {"words":["Acme Cloud"],"patterns":["SDK-*"]} -->
```

Patterns match whole tokens and accept one bounded wildcard: `*` for zero or more letters/digits, `?` for one, or `#` for digits. Arbitrary regular expressions are not accepted. The format reference defines exact boundaries, limits, and Unicode behavior. Code blocks and asset paths remain literal. Long protected text can still exceed the available width.

### Source-only diagrams

Use one fenced `diagram` extension:

````markdown
```diagram
node source "Source" at 40,100
  | Keep **readable** content.
node result "Result" at 540,100 variant accent
edge source.right -> result.left label "Build"
```
````

Nodes have stable IDs, explicit positions, automatic content height, and light/dark/accent/optional variants. Groups name member nodes. Connections attach to sides and optional fractional positions, with orthogonal rounded routes, shared bend lines, explicit loops, labels, dashed strokes, and end/both/no arrowheads. Geometry is measured in each document after layout/fonts settle and refreshed when relevant source, styles or sizes change. There is no dragging, diagram dependency, or general obstacle-avoidance engine.

### Example deck

`examples/slides.md` and `examples/slides.css` provide an 18-slide example deck covering layouts, components, charts, branding, identifiers, grouped diagrams, shared routes and loops. Paste their contents into the editors, or zip these two files at the archive root and use **Open ZIP**. The tour uses illustrative content and no external assets. Review preview and print after changing its typography.

## Drafts and isolation

Drafts include Markdown, CSS, the presentation name, position and local assets. The tool saves them through the supplied `one.storage` IndexedDB utility. Drafts are browser/origin-specific, not a replacement for a downloaded ZIP. If storage is unavailable, the editor and ZIP workflow continue and the status explains that a download is needed to keep changes.

Invalid Markdown leaves the last valid preview intact while keeping the unfinished source editable, locally saveable and downloadable. After a reload, an unfinished draft can still be recovered in the editors. A failed ZIP import does not replace the current presentation.

Slide CSS is applied inside a sandboxed iframe, not to the tool's document. Raw Markdown HTML is sanitized; slide scripts, remote images, CSS imports and external stylesheets are blocked. Local archive assets and data URLs work. The sandbox separates presentation content and styling from application controls. Browser resource limits still apply to imported content.

## Files and verification

| File | Responsibility |
| --- | --- |
| `app.js` | Editing, transactional preview commits, navigation, draft persistence, font diagnostics, printing and downloads. |
| `slide-renderer.js` | Inert document construction, legacy layouts, charts and composition of the feature modules. |
| `source.js` | Slide boundaries, fence-aware notes and slide metadata. |
| `layouts.js` | Markdown layout transformations and shared generated components. |
| `text-protection.js` | Bounded metadata parsing, deterministic matching and rendered text protection. |
| `diagram.js` | DOM-free grammar, validation, routing and geometry. |
| `diagram-dom.js` | Sanitized node content, generated SVG, local measurement and observer lifecycle. |
| `asset-loader.js`, `zip-reader.js` | Archive asset resolution and bounded import; the shared parent `one.js` writes ZIPs. |
| `index.html` | Editor shell, shared brand/component styles and protected canvas/print mechanics. |

Development checks require Node 22.22.2 or later within version 22, Node 24.15.0 or later within version 24, or Node 26 or later, plus Python 3 for independent ZIP validation. Install development-only dependencies and run the checks from `slide_editor`:

```sh
npm install
npm test
npx playwright install chromium
npm run test:browser
```

The application itself needs no npm installation. The unit/DOM suite uses Node's built-in test runner and jsdom; source, matcher and diagram-core tests have no DOM dependency. The editor package scopes its test modules to CommonJS. Tests load the shared classic Markdown script through a test helper because its parent package uses ESM. ZIP round-trip tests use the production ZIP writer/reader and Python's independent ZIP reader. Browser tests use Playwright and Python. They cover HTTP/`file://` import/edit/export/re-import, source and binary preservation, native-codec absence, narrow/dark and wide/light UI, error recovery, wrapping geometry, brand consistency, diagram attachment updates, and preview/print equivalence. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to use an existing Chromium executable instead of downloading Playwright's browser.
