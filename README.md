# Skill-to-Job Matcher — Web Build

A standalone, dependency-free browser app. No build step, no bundler, no npm
packages, no server-side code. Just HTML, CSS and plain JavaScript.

Everything runs client-side: the role/job dataset, the scoring engine, and the
resume parser all ship in `js/`. A resume is read in the browser and never
uploaded anywhere.

## Run it locally

Any static file server works. From the repository root:

```bash
python -m http.server 8080 --directory web-hosting
```

Then open <http://localhost:8080>.

> Opening `index.html` directly via `file://` also works for the paste-text and
> manual-entry paths, but the **file upload** path needs a real origin, because
> the browser's `DecompressionStream` and `FileReader` are restricted on
> `file://` URLs. Use the HTTP server if you want to test PDF/DOCX/CSV upload.

## Deploy it

Upload the whole `web-hosting/` folder as the root of any static host —
GitHub Pages, Netlify, Vercel, Cloudflare Pages, S3, nginx. There is nothing to
build and no environment to configure.

## Files

| Path                  | Purpose                                                        |
| --------------------- | -------------------------------------------------------------- |
| `index.html`          | Page structure: tabs, forms, result containers                   |
| `css/style.css`       | Solid dark theme. Flat panels and borders, no gradients or glass. |
| `js/data.js`          | Generated dataset — 98 role profiles, 105 jobs, 324 skills, 43 countries |
| `js/matcher.js`       | Scoring engine (60% required skills, 18% preferred, 10% experience, 5% education, 4% age, 3% gender) |
| `js/job_fetcher.js`   | Country-aware job search links (Indeed per-country domains, LinkedIn geoIds) |
| `js/resume_parser.js` | Regex-based skill / experience / education / internship extraction from text |
| `js/doc_parser.js`    | Self-contained PDF, DOCX and CSV text extraction — no third-party library |
| `js/app.js`           | Controller: tab routing, form wiring, result rendering           |

## Regenerating `js/data.js`

`data.js` is generated wholesale from the Python sources so the two engines can
never drift. From the repository root:

```bash
python tools/export_web_data.py
```

Then run the parity check, which compares the JavaScript engine against the
Python engine on a set of fixed candidates:

```bash
python tools/make_expected.py
node tools/test_web.cjs
```

## Supported uploads

- **PDF** — text extracted from the content stream; Flate-compressed streams
  are inflated with the built-in `DecompressionStream`.
- **DOCX** — a ZIP container; the central directory is walked by hand and the
  document XML is inflated the same way.
- **CSV** — read as plain text, one cell per line.
- **TXT** — read verbatim.

Encrypted or image-only PDFs yield no text; paste the text instead.
