/* StuSend: optional "Tidy with Gemini". Only runs when the user taps the button in the preview.
   Sends the article's HTML to Google's Gemini API with instructions to remove leftover clutter and fix
   broken paragraphs without rewriting anything, and returns the cleaned HTML. */
const {UserError, sanitise, countWords} = require('./extract');

// Which model to ask. Flash-Lite is quick and gets by far the most free requests, so it's used unless a command asks for Flash.
// The later names are only tried if Google stops offering the first.
const MODELS = {
  lite:['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite'],
  flash:['gemini-flash-latest', 'gemini-3.8-flash', 'gemini-2.5-flash']
};
const NAMES = {lite:'Flash-Lite', flash:'Flash'};
const WAIT = 270000;                                        // long pages take a few minutes to write out

const INSTRUCTIONS = `You clean up web articles and documents so they read well on an e-reader.
You are given HTML. Return the same article as clean HTML.

Do:
- Remove leftover website furniture: navigation, "related"/"read more"/"most read" links, share and follow prompts, newsletter or sign-up boxes, adverts, cookie or subscription notices, comment prompts, "Image source"/"Getty Images" style credit lines, timestamps repeated mid-text, and stray single words or buttons.
- Fix broken formatting: join sentences or paragraphs that were split in the wrong place, remove duplicated passages, turn fake lists into real lists, and turn obvious section titles into <h2> or <h3>.
- Keep every <img> tag exactly as given (same src), with its caption if it has a real one.

Don't:
- Don't rewrite, summarise, translate, correct, shorten or add to the author's text. Keep the wording, spelling and punctuation of the real content exactly as it is.
- Don't add a title, introduction, notes or comments of your own.

Use only these tags: p, h2, h3, h4, ul, ol, li, blockquote, figure, img, figcaption, a, em, strong, b, i, br, hr, table, thead, tbody, tr, th, td, pre, code, sub, sup.
Reply with the HTML only, with no explanation and no code fences.`;

// What every custom feature is told about the format, on top of the user's own instructions.
const formatRules = placement => `

How to reply (these rules come from StuSend, the app that will show your answer on a Kindle):
- Reply with HTML only, with no explanation of what you did and no code fences.
- Use only these tags: p, h2, h3, h4, ul, ol, li, blockquote, figure, img, figcaption, a, em, strong, b, i, br, hr, table, thead, tbody, tr, th, td, pre, code, sub, sup.
${placement === 'replace'
  ? '- Return the whole page as it should now read. Keep every <img> tag exactly as given (same src).'
  : `- Return only the new material, which will be added at the ${placement === 'start' ? 'start' : 'end'} of the page. Don't repeat the original article.`}`;

async function callGemini(key, model, html, title, system = INSTRUCTIONS){
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), WAIT);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method:'POST', signal:ctl.signal,
      headers:{'Content-Type':'application/json', 'x-goog-api-key':key},
      body:JSON.stringify({
        systemInstruction:{parts:[{text:system}]},
        contents:[{role:'user', parts:[{text:`Title (for context only, don't include it): ${title || 'Untitled'}\n\n${html}`}]}],
        generationConfig:{temperature:0.1}
      })
    });
    const body = await res.json().catch(() => ({}));
    return {status:res.status, body};
  } catch(e){
    throw new UserError(e.name === 'AbortError' ? 'Gemini took too long to answer, so your page is as it was. If it’s a long page, split it in two or use a Flash-Lite command, which is quicker.' : `Couldn't reach Gemini (${e.message}).`);
  } finally { clearTimeout(t); }
}

// Google limits both how many commands you can run in a minute and how many in a day, and says which one you've hit.
function tooMany(body, kind){
  const about = ((body.error || {}).details || []), v = about.flatMap(x => x.violations || []), wait = parseInt((about.find(x => x.retryDelay) || {}).retryDelay, 10);
  const day = v.find(x => /PerDay/i.test(x.quotaId || ''));
  if (day || !v.length) return `You've used today's Gemini ${NAMES[kind]} allowance${day && Number(day.quotaValue) ? ` (${Number(day.quotaValue).toLocaleString('en-GB')} a day)` : ''}, so it has stopped. Nothing has been charged or changed. It starts again at 8am UK time.${kind === 'flash' ? ' Flash-Lite has its own allowance, so you could switch this command to that in Settings.' : ''}`;
  return `That's a lot for Gemini in one go. Wait ${wait > 0 ? `${wait} seconds` : 'a minute'} and try again; the page hasn't been changed.`;
}

// feature: optional {prompt, placement:'replace'|'end'|'start', model:'lite'|'flash'}; without one, this is the built-in tidy.
async function tidy(key, {html, title, feature}){
  if (!key) throw new UserError('Add a Gemini API key in Settings first.');
  html = String(html || '');
  if (!html.trim()) throw new UserError('There is nothing to tidy.');
  // pictures pasted into Word files arrive as huge data: addresses; swap them for short placeholders and put them back after
  const blobs = [];
  const slim = html.replace(/src="(data:[^"]+)"/g, (m, d) => { blobs.push(d); return `src="stusend-img-${blobs.length - 1}"`; });
  if (slim.length > 400000) throw new UserError('That page is too long to tidy in one go.');

  const kind = feature && feature.model === 'flash' ? 'flash' : 'lite';
  let last = null;
  for (const model of MODELS[kind]){
    const system = feature ? String(feature.prompt || '') + formatRules(feature.placement) : INSTRUCTIONS;
    const {status, body} = await callGemini(key, model, slim, title, system);
    if (status === 404) { last = body; continue; }                       // model name not available; try the next
    if (status === 400 && /API key/i.test(JSON.stringify(body))) throw new UserError("Gemini didn't accept the API key. Check it in Settings.");
    if (status === 401 || status === 403) throw new UserError("Gemini didn't accept the API key. Check it in Settings.");
    if (status === 429) throw new UserError(tooMany(body, kind));
    if (status >= 400) throw new UserError(`Gemini couldn't do it (${(body.error && body.error.message) || status}).`);
    const cand = body.candidates && body.candidates[0];
    const text = cand && cand.content && (cand.content.parts || []).map(p => p.text || '').join('');
    if (!text) throw new UserError(`Gemini sent nothing back${cand && cand.finishReason ? ` (${cand.finishReason})` : ''}.`);
    if (cand.finishReason === 'MAX_TOKENS') throw new UserError('That page is too long for Gemini to write out in one go, so StuSend kept your original. Split it into two pages and run the command on each.');
    let out = text.trim().replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/, '');
    out = out.replace(/src="stusend-img-(\d+)"/g, (m, i) => `src="${blobs[+i] || ''}"`);
    out = sanitise(out);
    const before = countWords(html), after = countWords(out);
    if (feature && feature.placement !== 'replace'){
      if (!after) throw new UserError('Gemini sent back nothing to add.');
      return {html:out, model, placement:feature.placement, wordsAdded:after};
    }
    if (!after || (!feature && after < Math.min(20, before / 2))) throw new UserError('Gemini removed almost everything, so StuSend kept your original.');   // your own commands can make a page as short as you like
    return {html:out, model, placement:'replace', wordsBefore:before, wordsAfter:after};
  }
  throw new UserError(`None of the Gemini models StuSend knows about are available to your key${last && last.error ? ` (${last.error.message})` : ''}.`);
}

module.exports = {tidy, MODELS};
