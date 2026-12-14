# arXiv Cite Reader (Edge and Chrome extension)

The same folder works in both browsers.

Two parts:
1. **PDF reader**: every PDF you open in Edge or Chrome opens in an Edge-style reader built on PDF.js.
2. **arXiv HTML pages** (`arxiv.org/html/...`): citation hover cards, click-to-open and title swapping on the web page.

## PDF reader

| Action | Result |
|---|---|
| Select text | Popup with highlight colours + Copy (like Edge) |
| **Highlight** button on | Selecting text highlights it straight away; ▾ picks the colour |
| Click a highlight | Recolour, copy or remove it |
| **Erase** on | Click highlights to delete them |
| **Add text**, then click the page | Sticky-note text box; type straight away |
| Selected text box | Bar above it: A− / size / A+, colour, **B** bold, background-opacity slider (text stays solid), delete. Drag the blue right-edge handle for width, drag the edge (dashed outline) to move. Esc to finish; an empty box disappears |
| **Ctrl+S** / Save | Downloads the PDF with highlights and text boxes embedded (PDF highlight and FreeText annotations) |
| Hover a citation | Card with title, authors, year, venue, abstract |
| Click a citation | Opens the cited paper's PDF in this reader, in a new tab |
| Alt+click a citation | Normal jump to the bibliography |
| Hover "Figure 2", "Table 1", "Section 5", an equation, appendix or footnote link | Scrollable preview of that spot, marked with a blue line; click it or **Go there** to jump |
| **Back to page N** pill / Alt+← | Returns to where you were before any jump (links, contents pane, "Jump to reference") |
| **Titles** button | Small tag above each citation with the paper's short title |
| **Ctrl+F** | Find bar: `Aa` match case, `ab` whole word, `.*` regex; list button shows every match with context |
| Enter / Shift+Enter, F3 | Next / previous match |
| Ctrl+P, Ctrl +/−, Ctrl+wheel, Ctrl+] | Print, zoom, rotate |
| ⋯ menu | Open in the browser's own PDF viewer (Edge or Chrome), or download the original |

Highlights are also kept in the extension's storage per PDF, so reopening the same paper shows them even without saving.

**Limits**
- Citation cards and tags need clickable citations in the PDF. Most arXiv/LaTeX papers have them; some old or Word-made PDFs don't.
- Title tags sit in the gap above the line, so they can cover a little of the line above. Turn them off with **Titles**.
- Highlights made earlier in Edge or Chrome show up, but can't be edited here.
- No Draw / Read aloud.

## Get it
```
git clone https://github.com/div652/arxiv-cite-reader.git
```
or **Code → Download ZIP** on https://github.com/div652/arxiv-cite-reader and unzip it. To update later: `git pull` in the folder, then **Reload** the extension.

## Install
1. Open `edge://extensions` in Edge, or `chrome://extensions` in Chrome
2. Turn on **Developer mode** (left pane in Edge, top-right in Chrome)
3. **Load unpacked** → pick the `arxiv-cite-reader` folder (the one with `manifest.json`)
4. For local PDFs (`file://`): click **Details** on the extension → turn on **Allow access to file URLs**

After editing the code, click **Reload** on the extension card (in each browser you use).

Each browser keeps its own highlights and text boxes; use **Ctrl+S** to carry them across in the PDF itself.

## Data sources
- Semantic Scholar reference list for the paper (one request per paper, cached)
- arXiv API for abstracts it lacks
- Crossref + Semantic Scholar title search for references neither of the above matched

Bundled: PDF.js 6.4 and pdf-lib 1.17 (`vendor/`, Apache-2.0 and MIT).
