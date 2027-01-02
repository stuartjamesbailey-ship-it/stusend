# StuSend

Turn web articles, pasted text and documents into something to read on a Kindle or listen to. StuSend keeps the pages and books you make, not the finished files.

**Pages** is where everything arrives.
- **Link**: fetches the page, strips menus and adverts (Mozilla Readability, the engine behind Firefox Reader View), keeps the headline, byline, date and pictures. **Text**: paste anything; Markdown works. **File**: Word, HTML, text and Markdown are converted; PDF and EPUB go to the Kindle as they are.
- **Edit** (fix the text, tap away clutter, run an AI command), **Add to book**, **Send** to the Kindle, **Save for later**, or **Quick audio**.
- Saved pages wait here until they go into a book, if they ever do. Sent pages stay, marked as sent.

**Books** hold pages, in collapsible chapters if you like. A book is one of two kinds, and can be duplicated as the other.
- **Text**: sent to the Kindle as one EPUB, with an optional clickable contents page.
- **Audio**: read by the phone's voices, Google's cloud voices, or a mixture. A voice can be set for the book, a chapter, a page or a sentence; the nearest one that speaks the sentence's language is used, and otherwise that language's default. Next to every voice is its type (phone, natural, neural, WaveNet, studio or Gemini), with what's left free. Paragraphs can be skipped or followed by a gap. Languages are spotted by a small piece of code, not AI. The result is an MP3 with a chapter marker at every page (or one MP3 per chapter), for Pocket Casts or anything else.

**Settings**: Kindle and email, voices and languages (the default type, a male and a female default of every type for each language, star, hide, note, speed), the four free allowances and where to warn and stop, pronunciation, the Android app, things deleted in the last week, Gemini commands, web scrapers.

**StuSend Audio** (`android/`) is a small companion app. Only an app can save audio in the phone's own voices, so the website queues the work and the app does it. Books using phone or mixed voices are made there; cloud-only books are made in the browser. Quick audio is made in whichever fits the type of voice chosen for it in Settings.

**Two engines**, kept completely apart:

- *Classic Cloud TTS* (`lib/tts.js`) talks only to `texttospeech.googleapis.com`, for the voices with monthly free characters. `classicOnly` refuses anything that isn't plainly one of those before it's sent, as Google would also take Gemini voices there and charge for all of it. A switch in Settings stops every call to it, even for the list of voices; anything set to a classic voice is then read by the nearest Gemini one (`live` in `lib/speech.js`) until it's switched on again.
- *Gemini API TTS* (`lib/gemini-tts.js`, from AI Studio) talks only to `generativelanguage.googleapis.com/v1beta`, over REST, with `gemini-3.8-flash-tts` or `gemini-3.8-flash-lite-tts`. Tone and pace go in `speech_metadata.style` and two readers in `speech_metadata.speaker`, never in the words. Free use is limited by requests a day, so `group` in `lib/gemini-voices.js` puts about six minutes in each, and `split` finds the pauses in the recording to put the right gaps and chapter markers in.

`gemini-keys.js` has the rules about money. The free key (`geminiFreeKey`, from a project without billing) always goes first. The paid one (`geminiPaidKey`, Prepay) is only used if that's switched on in Settings, and only once a 429 names a `PerDay` limit; the free key goes first again after midnight Pacific. A `PerMinute` limit means a short wait, a 429 that gives no reason never counts as daily, and a 402 stops the paid key until you say you've topped up. Other trouble with the paid key isn't retried. When a key is saved it's tried on a model with no free tier, which shows whether its project has billing. `test/gemini.test.js` covers all of this with `test/fake-gemini.js`.

*AI commands* (`lib/gemini.js`, called through `text` in `gemini-keys.js`) follow the same rules with the same two keys, and share the Prepay total and its stop. They have a switch of their own, `gemini.textFallback`, also off to begin with; reading aloud uses `gemini.fallback`. Flash and Flash-Lite run out separately. Without a free key they use `geminiKey`, one just for AI commands, which can't be a billed one either. The paid key is asked for the model by its full name rather than `-latest`, so that the price is known.

**Changes at Google**: when the website is opened, `lib/watch.js` compares Google's price list, its voices in your languages and its Gemini Flash models with last time, at most once a day. Anything new is shown in a banner until it's closed, and listed in Settings. Something that vanishes has to be missing twice, half a day apart. It's kept in `watch/google` beside the other data. Nothing is changed by itself: new limits and prices wait for a tap. Google doesn't publish Gemini's free limits, so those aren't covered. To see it locally, run `node test/local.js`, open the page, visit `/fake/news`, then reload.

**The free allowance** is four separate monthly ones ("pots"), one for each of Google's billing codes: natural (Chirp 3 HD), studio, neural (Neural2) and basic (WaveNet and Standard together). `lib/allowance.js` has the sums. Each pot's free limit and price can be typed into Settings or filled in from Google's price list (`lib/prices.js`, the Cloud Billing Catalog). At one percentage a banner appears; at the other StuSend stops, and every job that would go past it has to be allowed. The override leaves a one-job allowance in `…/allow/{id}`, for exactly as many characters as that job needs, which the server uses up as it reads.

**Settings** are all kept in Firestore, in `stusend/data/users/{uid}` (keys and passwords in `stusend/secrets/…`). Two also have a copy on the device: the appearance, so each device can have its own, and the Android app's one switch.

An audio book can also be sent to the Kindle as a transcript, to follow while listening: added gaps, and anything that isn't read aloud, are in italics.

**Audio pages** are edited as boxes, one for each sentence (`pageBoxes`, `saveBoxes` in `lib/speech.js`). Boxes are worked out from the page until something is changed, then kept beside it in `boxesGz`. The page's HTML stays the truth: every edit is written back into it, touching only the words that changed, and boxes are only believed while their words match. Neighbouring sentences in the same voice are still read in one go. Voices can be `cloud:@m.neural` or `phone:@f`, meaning that type's male or female default for whichever language is being read; `u` means whichever of the two that language usually uses. Until a default is chosen in Settings it's Kore or Charon for natural, and the first in Google's list for the others. Where Google doesn't make a type in a language, a natural voice stands in. The server (`defaultVoice`) and the page (`defaultRef`) do the same sum. ▶ plays Google's own recordings from its documentation.

**Files**: pages and books can be saved as `.stusend.json` and brought back (`exportPage`, `importBook`, `importPage`).

Live at **https://stusend-4a248.web.app**

## How it fits in the shared project

| | |
|---|---|
| Project | `stutrack-4a248` (shared with StuTrack, AquaSmart and the others) |
| Hosting | its own site, `stusend-4a248` |
| Functions | codebase `stusend`, all named `stusend-…`, region europe-west2 |
| Data | the shared (default) database under `stusend/…`, read and written only by the functions, so no rules changes anywhere. It also reads, and never writes, StuSchedule's spending figure and limit in `users/{uid}/stuschedule/billing` and `/settings` |
| Sign-in | the project's Google sign-in; only the one account whose fingerprint is in `functions/.env` can use it. Signed out, the site is a blank white page with a small grey square to sign in with |

The Gmail app password, and the Gemini and web scraper keys, are stored in `stusend/secrets/users/{uid}`, which only the functions can read. They never go back to the browser, apart from the last four characters of a web scraper key, to tell them apart.

## Files

```
public/index.html        the whole web app
public/mp3.js            joins pieces of MP3 and adds the title and chapter markers
functions/index.js       pages, books, sending, settings
functions/audio.js       scripts, cloud reading, the one-job override, the phone's queue, pairing with the Android app
functions/lib/speech.js  page → paragraphs → language and voice for each → a script to be read
functions/lib/tts.js     Google Text-to-Speech → MP3
functions/lib/allowance.js  the four free pots: limits, prices, and when to warn and stop
functions/lib/prices.js  fetches those limits and prices from Google
functions/gemini-keys.js  Gemini's keys, for reading aloud and AI commands: which one, when, and when to stop
functions/lib/gemini-tts.js  Gemini API TTS → MP3; gemini-voices.js has its models and voices
functions/lib/watch.js   has Google changed its prices, voices or Gemini models?
functions/lib/extract.js link / text / file → clean article HTML
functions/lib/scrape.js  the web scrapers
functions/lib/epub.js    article HTML → EPUB (pictures via sharp)
functions/lib/mail.js    your mailbox → Send to Kindle
android/                 the StuSend Audio app
cloud-setup.sh           the one-off Google set-up
billing-setup.sh         optional, one-off: lets Settings show Google's own count of characters
test/                    run by the deploy; `node test/local.js` runs the whole app on this computer with everything outside it faked
```

Audio is always 24 kHz mono at 64 kbps, so pieces from Google and from the phone join end to end. No audio is stored: only the number of characters used each month, in `stusend/data/users/{uid}/usage/{month}`.

The Pages tab is stored as the special book `inbox`. The old History was copied into Pages the first time the new version opened, and its collection left alone.

## Deploying

Pushes to `main` run the tests and deploy hosting and the `stusend` functions codebase only. The workflow also creates the hosting site and adds it to the sign-in allowed domains the first time.

One-off: the repo needs a `FIREBASE_SERVICE_ACCOUNT` secret. It uses the same deploy account as AquaSmart. In Cloud Shell (works in a phone browser at shell.cloud.google.com):

```
gcloud iam service-accounts keys create k.json --iam-account=aquasmart-deploy@stutrack-4a248.iam.gserviceaccount.com --project=stutrack-4a248 && cat k.json && rm k.json
```

Copy everything it prints into GitHub → this repo → Settings → Secrets and variables → Actions → New repository secret, named `FIREBASE_SERVICE_ACCOUNT`. Then Actions → Deploy StuSend → Run workflow.

One-off, for cloud voices and the Android app: in Cloud Shell, run

```
bash <(curl -s https://raw.githubusercontent.com/stuartjamesbailey-ship-it/stusend/main/cloud-setup.sh)
```

It switches on Text-to-Speech and Secret Manager, makes the app's signing key and lets the builds read it. Then run both workflows again from the Actions tab.

Optional, one-off, to show Google's own count of characters in Settings: run `billing-setup.sh` the same way, then switch on the standard export at console.cloud.google.com/billing/export (project `stutrack-4a248`, dataset `billing_export`). That last part can only be done by hand.

Pushes that change `android/` build the app, try it out on an emulator (`android/try.sh`) and publish it as a GitHub release, which is where the website's download link and the app's own update button look.

## Kindle side (once)

1. Settings in StuSend: your Send to Kindle address and the sending account. GMX: your normal password, with POP3 & IMAP access turned on in GMX settings. Gmail: an app password (needs 2-Step Verification; not available with Advanced Protection). Outlook/Hotmail no longer allow password sending.
2. Amazon → Content Library → Preferences → Personal Document Settings → add the sending address to the Approved Personal Document Email List.
3. Settings → Send test book.

## Limits

- Paywalled or login-only pages can't be fetched. Paste the text instead.
- Some sites block automated readers (they answer 403). StuSend then offers to **try with a web scraper**, a service that opens the page in a real browser. Keys for Firecrawl, ScrapingAnt, Scrape.do, ScraperAPI and Tavily can be added in Settings, and are tried from the top. They're only used when the button is tapped, and don't get past logins or paywalls. To add another service, give it an entry in `PROVIDERS` in `lib/scrape.js` and in `SCRAPERS` in `index.html`.
- Files up to 15 MB in; emails up to about 18 MB out (Gmail's limit after encoding). Send without pictures if a long piece is too big.
