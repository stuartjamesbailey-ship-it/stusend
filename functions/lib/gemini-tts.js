/* StuSend: the second way of reading aloud, Gemini API TTS (from Google AI Studio). It has nothing to do with the classic cloud voices in lib/tts.js:
   it only ever talks to generativelanguage.googleapis.com, with Gemini keys of its own, and lib/tts.js refuses anything with a Gemini voice or model.

   What's different about it:
   - It's limited by how many requests a day, not by characters, so as much as sensibly fits goes into each one. Google doesn't publish how many are free.
   - How to read is said separately from the words (speech_metadata.style), so it's never read aloud. Two readers can share a request (speech_metadata.speaker).
   - There's no setting for speed, so that goes in the style as well, and none for gaps. The pauses it leaves are found in the recording and swapped for
     the exact gaps asked for (split, below), which also says where each page starts.
   Keys, what's been used, and when to stop are in gemini-audio.js. */
const {UserError} = require('./extract');
const TTS = require('./tts');
const {MODELS, BUILT_IN, WOMEN, TOKENS_A_SECOND, reader} = require('./gemini-voices');
const API = 'https://generativelanguage.googleapis.com/v1beta/';
const deps = {fetch:(...a) => fetch(...a), sleep:ms => new Promise(ok => setTimeout(ok, ms)), now:() => Date.now()};         // swapped out in the tests

/* ---------- talking to Google ---------- */
async function ask(key, path, body, ms = 240000){
  const url = API + path, ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await deps.fetch(url, {method:body ? 'POST' : 'GET', signal:ctl.signal, headers:{'x-goog-api-key':key, 'Content-Type':'application/json'}, body:body ? JSON.stringify(body) : undefined});
    return {status:r.status || (r.ok ? 200 : 500), body:await r.json().catch(() => ({}))};
  } catch(e){ return {status:0, body:{error:{message:e.name === 'AbortError' ? 'it took too long' : e.message}}}; }
  finally { clearTimeout(t); }
}
/* What an answer means → {why, wait, limit, free, message}
   ok       it worked
   prepay   the paid key has run out of credit: 402, or (as it used to be) 429 saying so. Never worth trying again
   daily    today's requests have run out: only when Google names a per-day limit
   none     a per-day limit of nought, so this project gets no free goes at all with this model
   minute   too many in a short time: fine again after a pause
   unclear  429 without saying which limit. Never treated as daily
   key, model, busy, other
   free: whether Google says the limit belongs to the Free tier (null if it doesn't say) */
function meaning({status, body}){
  const e = (body && body.error) || {}, message = e.message || '', details = e.details || [], all = JSON.stringify(e);
  if (status === 200) return {why:'ok'};
  if (status === 402 || /prepay(ment)? credits? (are|is|have been) depleted|payment.required/i.test(all)) return {why:'prepay', message};
  if (status === 429){
    const v = details.flatMap(d => d.violations || []), id = x => `${x.quotaId || ''} ${x.quotaMetric || ''}`, day = v.find(x => /PerDay/i.test(x.quotaId || '')), wait = Math.ceil(parseFloat((details.find(d => d.retryDelay) || {}).retryDelay) || 0);
    const free = v.length ? v.some(x => /free_?tier/i.test(id(x))) : null, limit = day && day.quotaValue != null ? Number(day.quotaValue) : null;
    return {why:day ? (limit === 0 ? 'none' : 'daily') : v.some(x => /Per(Minute|Second)/i.test(x.quotaId || '')) ? 'minute' : 'unclear', wait, limit, free, message};
  }
  if (status === 401 || status === 403 || (status === 400 && /API.?key/i.test(all))) return {why:'key', message};
  if (status === 404) return {why:'model', message};
  return {why:!status || status >= 500 ? 'busy' : 'other', message};
}

/* ---------- is a key on the Free tier? ----------
   Google has no way of asking, and a key from a project with billing charges from the first word, so this tries a model that has no free goes at all. A free key
   is turned away with a Free tier limit. A billed one gets an answer, one word long, which costs about a thousandth of a penny.
   → 'free', 'billed', 'bad' (not accepted) or 'unknown' */
const PAID_ONLY = ['gemini-3.1-pro-preview', 'gemini-4-neon'];
async function tier(key){
  const m = meaning(await ask(key, 'models?pageSize=1', null, 20000)); if (m.why === 'key') return 'bad';
  for (const model of PAID_ONLY){
    const r = await ask(key, `models/${model}:generateContent`, {contents:[{role:'user', parts:[{text:'Hi'}]}], generationConfig:{maxOutputTokens:1}}, 30000), x = meaning(r);
    if (x.why === 'ok' || x.why === 'prepay') return 'billed';
    if (r.status === 429 && /free_?tier/i.test(JSON.stringify(r.body))) return 'free';
    if (x.why !== 'model') return 'unknown';
  }
  return 'unknown';
}

/* ---------- the voices ----------
   Thirty built-in ones, and Google's Extended Voice Library, which has accents → [{id, name, gender, lang, accent, about}] */
let library = null;
const builtIn = () => [...BUILT_IN].sort().map(id => ({id, name:id, gender:WOMEN.includes(id) ? 'female' : 'male', lang:null, accent:null, about:null}));
async function voices(key){
  if (!key) return builtIn();
  if (!library || deps.now() - library.at > 12 * 3600e3){
    const list = []; let page = '', n = 0;
    do {
      const r = await ask(key, `voices?page_size=1000${page && '&page_token=' + encodeURIComponent(page)}`, null, 30000);
      if (r.status !== 200){ console.error('gemini voices', r.status, JSON.stringify(r.body).slice(0, 300)); break; }
      for (const v of r.body.voices || []){ const id = String(v.id || v.name || '').replace(/^voices\//, ''), lang = v.language_code || v.languageCode || null; if (/^[\w.-]{2,100}$/.test(id) && !BUILT_IN.has(id)) list.push({id, name:v.display_name || v.displayName || id, gender:/^f/i.test(v.gender || '') ? 'female' : /^m/i.test(v.gender || '') ? 'male' : '', lang, accent:v.accent || null, about:v.description ? String(v.description).slice(0, 90) : null}); }
      page = r.body.next_page_token || r.body.nextPageToken || '';
    } while (page && ++n < 5);
    library = {at:deps.now(), list};
  }
  return [...builtIn(), ...library.list];
}

/* ---------- words → a request ----------
   items: [{name, text, speed, gap, style}], all to go in one request (see group in gemini-voices.js) */
const words = t => String(t).replace(/[<>]/g, ' ').replace(/[^\S\n]+/g, ' ').trim();      // pointed brackets mean something to it
const pause = gap => gap >= .5 ? '<long pause>' : '<short pause>';
function request(items){
  const readers = [...new Set(items.map(reader))], parts = [];
  items.forEach((it, i) => {
    const text = words(it.text) + (i < items.length - 1 ? ` ${pause(it.gap)}` : ''), last = parts.at(-1);
    if (last && last.who === reader(it)) last.text += '\n\n' + text; else parts.push({who:reader(it), style:it.style || '', text});
  });
  if (readers.length > 2) throw new UserError('Gemini can only have two readers at once.');
  const two = readers.length === 2, label = who => `Reader ${readers.indexOf(who) + 1}`, voice = who => who.split('|')[0];
  return {
    contents:[{role:'user', parts:parts.map(p => { const m = Object.assign({}, two && {speaker:label(p.who)}, p.style && {style:p.style}); return Object.assign({text:p.text}, Object.keys(m).length && {speech_metadata:m}); })}],
    generationConfig:{responseModalities:['AUDIO'], speechConfig:two ? {multiSpeakerVoiceConfig:{speakerVoiceConfigs:readers.map(r => ({speaker:label(r), voiceConfig:{prebuiltVoiceConfig:{voiceName:voice(r)}}}))}} : {voiceConfig:{voice:voice(readers[0])}}}
  };
}
// → {why:'ok', pcm, tokens:{in, out}}, or what went wrong. It asks once and never tries again by itself: that's decided in gemini-audio.js
async function read(key, model, items, ms){
  const M = MODELS[model]; if (!M) throw new UserError('StuSend doesn’t know that Gemini model.');
  const r = await ask(key, `models/${M.id}:generateContent`, request(items), ms), m = meaning(r);
  if (m.why !== 'ok') return m;
  const c = (r.body.candidates || [])[0] || {}, bits = ((c.content || {}).parts || []).map(p => p.inlineData || p.inline_data).filter(d => d && d.data), u = r.body.usageMetadata || {};
  const all = bits.map(d => TTS.wavSamples(Buffer.from(d.data, 'base64'))), pcm = new Int16Array(all.reduce((a, x) => a + x.length, 0)); let at = 0; for (const x of all){ pcm.set(x, at); at += x.length; }
  const tokens = {in:Number(u.promptTokenCount) || Math.round(items.reduce((a, i) => a + i.text.length, 0) / 4), out:Number(u.candidatesTokenCount) || Math.round(pcm.length / TTS.RATE * TOKENS_A_SECOND)};
  const block = (r.body.promptFeedback || {}).blockReason;
  if (!pcm.length) return {why:'empty', tokens, message:block || (c.finishReason && c.finishReason !== 'STOP' ? c.finishReason : '')};
  if (c.finishReason === 'MAX_TOKENS') return {why:'cut', tokens};
  return {why:'ok', pcm, tokens};
}

/* ---------- finding where each piece starts ----------
   Each piece should last about as long as its share of the words, and there's a pause after each, so this picks the set of pauses that fits best.
   → {pieces:[pcm, …]} with the pauses taken off, or {starts:[samples]} as a best guess if they can't be told apart, with the recording left as it is */
function split(pcm, items){
  const N = items.length, F = 480, n = Math.floor(pcm.length / F); if (N < 2 || n < 10) return {pieces:[pcm]};
  const level = new Float64Array(n); for (let i = 0; i < n; i++){ let s = 0; for (let k = i * F; k < (i + 1) * F; k++) s += pcm[k] * pcm[k]; level[i] = Math.sqrt(s / F); }
  const quiet = Math.max(40, [...level].sort((a, b) => a - b)[Math.floor(n * .9)] * .05), loud = i => level[i] > quiet;
  let first = 0, last = n - 1; while (first < n && !loud(first)) first++; while (last > first && !loud(last)) last--;
  const size = items.map(i => (i.text.length + 6) / (Number(i.speed) || 1)), total = size.reduce((a, b) => a + b, 0), span = last - first + 1;
  let gaps = []; for (let i = first; i <= last; i++) if (!loud(i)){ let j = i; while (j <= last && !loud(j)) j++; if (j - i >= 7) gaps.push({a:i, b:j, len:j - i}); i = j; }
  const pick = gaps.slice().sort((x, y) => y.len - x.len).slice(0, Math.max(60, N * 6)); gaps = gaps.filter(g => pick.includes(g));
  const rest = Math.max(1, span - pick.slice(0, N - 1).reduce((a, g) => a + g.len, 0)), want = size.map(s => s / total * rest), M = gaps.length;
  const off = (d, w) => ((d - w) / (.3 * w + 15)) ** 2, guess = () => { const starts = [0]; let at = first; for (let i = 0; i < N - 1; i++){ at += size[i] / total * span; const near = gaps.filter(g => Math.abs(g.b - at) < 100).sort((x, y) => Math.abs(x.b - at) - Math.abs(y.b - at))[0]; starts.push(Math.max(starts.at(-1), Math.round((near ? near.b : at) * F))); } return {starts}; };
  if (M < N - 1) return guess();
  // best[k][g]: the cheapest way for piece k to end at pause g
  let best = gaps.map(g => off(g.a - first, want[0]) - Math.min(g.len, 60) / 40); const from = [];
  for (let k = 1; k < N - 1; k++){
    const now = new Array(M).fill(Infinity), via = new Array(M).fill(-1);
    for (let g = k; g < M; g++) for (let p = k - 1; p < g; p++){ const c = best[p] + off(gaps[g].a - gaps[p].b, want[k]) - Math.min(gaps[g].len, 60) / 40; if (c < now[g]){ now[g] = c; via[g] = p; } }
    best = now; from.push(via);
  }
  let g = 0, low = Infinity; for (let i = N - 2; i < M; i++){ const c = best[i] + off(last + 1 - gaps[i].b, want[N - 1]); if (c < low){ low = c; g = i; } }
  const cut = [gaps[g]]; for (let k = from.length - 1; k >= 0; k--){ g = from[k][g]; if (g < 0) return guess(); cut.unshift(gaps[g]); }
  const edges = [first, ...cut.map(c => c.b)], ends = [...cut.map(c => c.a), last + 1];
  if (edges.some((a, i) => { const d = ends[i] - a; return d < want[i] * .4 - 15 || d > want[i] * 2.3 + 40; })) return guess();
  return {pieces:edges.map((a, i) => pcm.subarray(Math.max(0, a - 3) * F, Math.min(n, ends[i] + 5) * F))};
}
// a recording of several pieces → an MP3 with the gaps asked for, in the same form as lib/tts.js makes them
async function toMp3(pcm, items){
  const s = split(pcm, items);
  if (s.pieces) return TTS.join(s.pieces.map((p, i) => ({pcm:p, gap:items[i].gap})));
  const r = await TTS.join([{pcm, gap:items.at(-1).gap}]); return {mp3:r.mp3, ms:r.ms, starts:s.starts.map(x => Math.round(x / TTS.RATE * 1000))};
}

module.exports = {API, deps, meaning, tier, voices, request, read, split, toMp3};
