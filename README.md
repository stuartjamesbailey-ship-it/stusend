# StuSend

Send web articles, pasted text and documents to a Kindle, tidied up for reading.

- **Link**: fetches the page, strips menus and adverts (Mozilla Readability, the engine behind Firefox Reader View), keeps the headline, byline, date and pictures.
- **Text**: paste anything; Markdown headings, lists and emphasis work.
- **File**: Word (.docx) and HTML are converted; text and Markdown too. PDF and EPUB go through as they are.
- Everything except PDF/EPUB becomes a clean EPUB 3 (pictures shrunk to Kindle size, chapters at headings for long documents), emailed from your Gmail or GMX account (or any SMTP server) to your Send to Kindle address.
- Preview in a Kindle-style frame, edit the title and author, choose whether to include pictures.
- History of what was sent: articles and books are kept so they can be reopened in the preview or rebuilt as a book; entries (and their kept copies) can be deleted, or the whole history cleared.
- "Use AI" tickbox with a command dropdown on the Send page and in the bookmarklet window; commands live in Settings.
- Edit before sending: fix text or tap away clutter in the preview; obvious clutter (related links, share bars, sign-up prompts) is removed automatically.
- Formatting buttons for pasted text.
- Books: collect pages, reorder/rename/edit/delete them, then send as one EPUB with a clickable contents page.
- Bookmarklets: straight to Kindle, to the Inbox, to a chosen book (these carry a personal key and work without opening the app), or preview first. Android share target when installed to the home screen.
- Optional Gemini in the preview (only when tapped; key saved in Settings, server-side only): built-in Tidy plus your own AI features (name, description, instructions, and whether the answer replaces the page or is added at the start/end).
- Inbox: pages wait there to be sent singly, moved into a book, or sent all together.

Live at **https://stusend-4a248.web.app**

## How it fits in the shared project

| | |
|---|---|
| Project | `stutrack-4a248` (shared with StuTrack, AquaSmart and the others) |
| Hosting | its own site, `stusend-4a248` |
| Functions | codebase `stusend`, all named `stusend-…`, region europe-west2 |
| Data | the shared (default) database under `stusend/…`, read and written only by the functions, so no rules changes anywhere |
| Sign-in | the project's Google sign-in; only `OWNER_EMAIL` (and any `EXTRA_EMAILS`) in `functions/.env` can use it |

The Gmail app password is stored in `stusend/secrets/users/{uid}`, which only the functions can read. It never goes back to the browser.

## Files

```
public/index.html        the whole web app
public/manifest…         home-screen install + share target
functions/index.js       callable functions: prepare, send, getSettings, saveSettings, test, history
functions/lib/extract.js link / text / file → clean article HTML
functions/lib/epub.js    article HTML → EPUB (pictures via sharp)
functions/lib/mail.js    Gmail → Send to Kindle
test/                    offline tests, run by the deploy
```

## Deploying

Pushes to `main` run the tests and deploy hosting and the `stusend` functions codebase only. The workflow also creates the hosting site and adds it to the sign-in allowed domains the first time.

One-off: the repo needs a `FIREBASE_SERVICE_ACCOUNT` secret. It uses the same deploy account as AquaSmart. In Cloud Shell (works in a phone browser at shell.cloud.google.com):

```
gcloud iam service-accounts keys create k.json --iam-account=aquasmart-deploy@stutrack-4a248.iam.gserviceaccount.com --project=stutrack-4a248 && cat k.json && rm k.json
```

Copy everything it prints into GitHub → this repo → Settings → Secrets and variables → Actions → New repository secret, named `FIREBASE_SERVICE_ACCOUNT`. Then Actions → Deploy StuSend → Run workflow.

## Kindle side (once)

1. Settings in StuSend: your Send to Kindle address and the sending account. GMX: your normal password, with POP3 & IMAP access turned on in GMX settings. Gmail: an app password (needs 2-Step Verification; not available with Advanced Protection). Outlook/Hotmail no longer allow password sending.
2. Amazon → Content Library → Preferences → Personal Document Settings → add the sending address to the Approved Personal Document Email List.
3. Settings → Send test book.

## Limits

- Paywalled or login-only pages, and pages built entirely in JavaScript, can't be fetched. Paste the text instead.
- Some sites block automated readers (they answer 403).
- Files up to 15 MB in; emails up to about 18 MB out (Gmail's limit after encoding). Send without pictures if a long piece is too big.
