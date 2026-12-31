/* StuSend: turn a page or book into a script to be read aloud. Nothing here talks to Google or to any AI:
   it splits pages into paragraphs, works out each one's language, and decides which voice reads it.
   The website shows the result, the cloud voices read it (lib/tts.js) and so does the Android app.

   Voices are written as "phone:<name>" or "cloud:<name>". A choice can be made on the book, a chapter, a page or a
   paragraph; the nearest one that speaks the paragraph's language wins, and otherwise that language's default is used.  */
const crypto = require('crypto');
const {JSDOM, VirtualConsole} = require('jsdom');
const {detectAll} = require('tinyld');

// Languages StuSend can offer. `alt` are other accents of the same language.
const LANGS = {
  en:{name:'English', locale:'en-GB', alt:['en-US', 'en-AU', 'en-IN']}, fr:{name:'French', locale:'fr-FR', alt:['fr-CA']}, it:{name:'Italian', locale:'it-IT', alt:[]},
  es:{name:'Spanish', locale:'es-ES', alt:['es-US']}, de:{name:'German', locale:'de-DE', alt:[]}, pt:{name:'Portuguese', locale:'pt-PT', alt:['pt-BR']},
  nl:{name:'Dutch', locale:'nl-NL', alt:['nl-BE']}, sv:{name:'Swedish', locale:'sv-SE', alt:[]}, da:{name:'Danish', locale:'da-DK', alt:[]},
  no:{name:'Norwegian', locale:'nb-NO', alt:[]}, fi:{name:'Finnish', locale:'fi-FI', alt:[]}, pl:{name:'Polish', locale:'pl-PL', alt:[]},
  cs:{name:'Czech', locale:'cs-CZ', alt:[]}, tr:{name:'Turkish', locale:'tr-TR', alt:[]}, el:{name:'Greek', locale:'el-GR', alt:[]},
  ja:{name:'Japanese', locale:'ja-JP', alt:[]}
};
const langOf = locale => { const l = String(locale || '').toLowerCase().slice(0, 2); return l === 'nb' ? 'no' : l; };

const DEFAULTS = () => ({
  languages:['en', 'fr', 'es', 'it'].map(code => ({code, locale:LANGS[code].locale, speed:1, phone:null, cloud:null})),
  quickVoice:null, starred:[], hidden:[], shown:[], names:[], pron:[], limit:0
});
function audioSettings(saved){
  const d = DEFAULTS(), s = Object.assign(d, saved || {});
  s.languages = (s.languages || []).filter(l => l && LANGS[l.code]);
  if (saved && !saved.v && !s.languages.some(l => l.code === 'es')) s.languages.push(DEFAULTS().languages.find(l => l.code === 'es'));   // Spanish joined the starting list later
  s.v = 2;
  if (!s.languages.some(l => l.code === 'en')) s.languages.unshift(DEFAULTS().languages[0]);   // English is always there: Quick audio needs it
  return s;
}

/* ---------- paragraphs ---------- */
const quiet = () => { const vc = new VirtualConsole(); vc.on('error', () => {}); return vc; };
const BLOCK = new Set('p,h1,h2,h3,h4,h5,h6,ul,ol,li,dl,dt,dd,blockquote,figure,figcaption,table,caption,thead,tbody,tfoot,tr,td,th,div,section,article,aside,header,footer,pre,hr'.split(','));
const hash = t => crypto.createHash('sha1').update(t).digest('hex').slice(0, 10);

const docOf = html => new JSDOM(`<!DOCTYPE html><body>${html || ''}</body>`, {virtualConsole:quiet()}).window.document;
// → [{k:'p'|'h'|'li'|'cap', t:text, h:short fingerprint}]
const paragraphs = html => paragraphsIn(docOf(html)).map(({k, t, h}) => ({k, t, h}));
// the same, with `el` (the block it's in) and `nodes` (the pieces of text it's made from)
function paragraphsIn(doc){
  const out = [];
  let buf = '', from = [];                                   // from: which text node each stretch of buf came from
  const add = (text, node) => { if (node) from.push({at:buf.length, to:buf.length + text.length, node}); buf += text; };
  const flush = (kind, el) => {
    let at = 0;
    for (const bit of buf.split(/(\n\s*\n)/)){
      const end = at + bit.length, t = bit.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
      if (/[\p{L}\p{N}]/u.test(t)) out.push({k:kind, t, h:hash(t), el, nodes:from.filter(f => f.at < end && f.to > at && f.node.textContent.trim()).map(f => f.node)});
      at = end;
    }
    buf = ''; from = [];
  };
  const walk = (node, kind, el) => {
    for (const c of node.childNodes){
      if (c.nodeType === 3){ add(c.textContent.replace(/\s+/g, ' '), c); continue; }
      if (c.nodeType !== 1) continue;
      const tag = c.tagName.toLowerCase();
      if (tag === 'br'){ add('\n'); continue; }
      if (tag === 'img') continue;
      if (tag === 'sup' && /^\W*\d{1,3}\W*$/.test(c.textContent)) continue;      // footnote numbers
      if (!BLOCK.has(tag)){ walk(c, kind, el); continue; }
      flush(kind, el);
      if (tag === 'tr'){ add([...c.children].map(x => x.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).join(', ')); flush('p', c); continue; }
      const k = /^h[1-6]$/.test(tag) ? 'h' : tag === 'li' ? 'li' : tag === 'figcaption' || tag === 'caption' ? 'cap' : kind;
      walk(c, k, c); flush(k, c);
    }
  };
  walk(doc.body, 'p', doc.body); flush('p', doc.body);
  return out;
}

/* ---------- each paragraph's own choices: {i, h, voice, skip, gap, lang} ----------
   They're remembered by position and fingerprint, so they stay with the right paragraph after the text is edited. */
const MARK_KEYS = ['voice', 'skip', 'gap', 'lang'];
const hasMark = m => m && MARK_KEYS.some(k => m[k] != null);
function marksFor(paras, marks){
  const out = paras.map(() => ({})), left = [];
  for (const m of marks || []){ if (paras[m.i] && paras[m.i].h === m.h) out[m.i] = pick(m); else left.push(m); }
  for (const m of left){ const i = paras.findIndex((p, k) => p.h === m.h && !hasMark(out[k])); if (i >= 0) out[i] = pick(m); }
  return out;
}
const pick = m => Object.fromEntries(MARK_KEYS.filter(k => m[k] != null).map(k => [k, m[k]]));
const packMarks = (paras, list) => list.map((m, i) => hasMark(m) && paras[i] ? Object.assign({i, h:paras[i].h}, pick(m)) : null).filter(Boolean);

const words = t => new Set(t.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
function alike(a, b){ const A = words(a), B = words(b); if (!A.size || !B.size) return 0; let n = 0; for (const w of A) if (B.has(w)) n++; return n / Math.max(A.size, B.size); }
// The text has been edited: move the choices from the old paragraphs to the new ones.
function carryMarks(oldParas, marks, newParas){
  const old = marksFor(oldParas, marks), out = newParas.map(() => ({})), used = new Set(), taken = new Set();
  const give = (i, j) => { out[j] = old[i]; used.add(i); taken.add(j); };
  old.forEach((m, i) => { if (!hasMark(m)) return; const same = newParas.map((p, j) => j).filter(j => newParas[j].h === oldParas[i].h && !taken.has(j)); if (same.length) give(i, same.sort((a, b) => Math.abs(a - i) - Math.abs(b - i))[0]); });
  old.forEach((m, i) => {
    if (!hasMark(m) || used.has(i)) return;
    let best = -1, score = .45;
    newParas.forEach((p, j) => { if (taken.has(j)) return; const s = alike(oldParas[i].t, p.t) - Math.abs(i - j) * .01; if (s > score){ score = s; best = j; } });
    if (best >= 0) give(i, best);
  });
  return packMarks(newParas, out);
}

/* ---------- which language is this? ----------
   Only the languages listed in Settings are considered. Each word is looked up in a list of every language's 1,500 commonest words
   (words.json): the commoner it is in a language, the more it counts. A compact statistical detector (tinyld) helps with words that
   aren't in any list. No AI, and nothing leaves the server. */
const WORDS = require('./words.json');
const ranks = {};
const rankOf = c => ranks[c] = ranks[c] || new Map((WORDS[c] || '').split(' ').map((w, i) => [w, i]));
const SCRIPT = {el:/\p{Script=Greek}/gu, ja:/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu};      // languages with an alphabet of their own
const LETTERS = {es:/[ñ¿¡]|[íóúá]/g, it:/[ìò]|zz|gli/g, fr:/[çêëîïôûœ]|eau|oux/g, de:/[äß]|sch/g, pt:/[ãõ]|ção|nh/g, pl:/[ąęłńśźż]/g, cs:/[ěřůčšž]/g, tr:/[ğış]/g, sv:/å|ä/g, da:/[æø]|å/g, no:/[æø]|å/g, fi:/ää|yy|kk/g};
const ELIDED = {fr:/^(l|d|j|qu|n|s|c|m|t|jusqu|lorsqu|puisqu|aujourd)$/, it:/^(l|dell|nell|all|un|c|dall|sull|quest|dov|com|quell|d|s|m|t|v|cos)$/, en:/^(don|isn|doesn|didn|can|won|wouldn|couldn|it|that|you|we|they|i|he|she|there|what|let|who)$/};
const MISS = Math.log(1 / 9000);
function detect(text, codes, hint){
  codes = codes.filter(c => LANGS[c]);
  if (codes.length < 2) return codes[0] || 'en';
  text = String(text).toLowerCase().replace(/[’`]/g, "'");
  const letters = (text.match(/\p{L}/gu) || []).length || 1;
  for (const c of codes) if (SCRIPT[c] && (text.match(SCRIPT[c]) || []).length > letters * .4) return c;
  codes = codes.filter(c => !SCRIPT[c]);
  if (codes.length < 2) return codes[0] || 'en';
  const toks = (text.match(/\p{L}+(?:'(?=\p{L}))?/gu) || []).slice(0, 400), score = Object.fromEntries(codes.map(c => [c, 0]));
  let known = 0;
  for (const raw of toks){
    const w = raw.replace("'", '');
    if (raw.endsWith("'")){ for (const c of codes) score[c] += ELIDED[c] && ELIDED[c].test(w) ? 0 : -3; known++; continue; }
    const r = codes.map(c => rankOf(c).get(w));
    if (r.every(x => x === undefined)) continue;                                  // a name, or just an unusual word
    known++;
    codes.forEach((c, i) => { score[c] += r[i] === undefined ? MISS : Math.log(1 / (r[i] + 12)); });
  }
  for (const c of codes) score[c] += Math.min(6, 1.5 * (LETTERS[c] ? (text.match(LETTERS[c]) || []).length : 0));
  const guess = detectAll(text, {only:codes});
  for (const g of guess) if (score[g.lang] !== undefined) score[g.lang] += g.accuracy * (known ? 2.5 : 5);
  if (hint && score[hint] !== undefined) score[hint] += known ? .5 : 1.5;          // when it's close, go with the paragraph before
  return codes.reduce((a, c) => score[c] > score[a] + 1e-9 ? c : a, codes[0]);
}

/* ---------- which voice reads it? ---------- */
const engineOf = ref => ref ? String(ref).split(':')[0] : null;
const nameOf = ref => String(ref).slice(String(ref).indexOf(':') + 1);
// "cloud:fr-FR-Chirp3-HD-Kore" → fr; "phone:fr-fr-x-frd-local" → fr (a phone voice's language can also be looked up in what the app reported)
const voiceLang = (ref, phoneVoices) => {
  const n = nameOf(ref);
  if (engineOf(ref) === 'phone'){ const v = (phoneVoices || []).find(x => x.name === n); if (v) return langOf(v.locale); }
  return langOf(n);
};
const allowed = (source, ref) => source === 'mixed' || engineOf(ref) === source;
const DEFAULT_CLOUD = 'Chirp3-HD-Kore';

function resolve({source, levels, mark, lang, settings, phoneVoices}){
  const L = settings.languages.find(l => l.code === lang) || {code:lang, locale:(LANGS[lang] || LANGS.en).locale, speed:1};
  const speed = Number(L.speed) || 1;
  if (mark && mark.voice && allowed(source, mark.voice)) return {voice:mark.voice, from:'paragraph', speed, locale:L.locale};
  for (const [from, ref] of levels) if (ref && allowed(source, ref) && voiceLang(ref, phoneVoices) === lang) return {voice:ref, from, speed, locale:L.locale};
  const engine = source === 'cloud' ? 'cloud' : 'phone';                      // in a mixed book, the phone reads anything you haven't chosen a voice for
  if (engine === 'phone') return {voice:L.phone || 'phone:', from:'default', speed, locale:L.locale};
  return {voice:L.cloud || `cloud:${L.locale}-${DEFAULT_CLOUD}`, from:'default', speed, locale:L.locale};
}

/* ---------- words → what's actually said ---------- */
const rx = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function pronounce(text, list, lang){
  for (const p of list || []){
    if (!p || !p.from || !p.to || (p.lang && p.lang !== lang)) continue;
    text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${rx(p.from.trim())}(?![\\p{L}\\p{N}])`, 'giu'), () => p.to.trim());
  }
  return text;
}
const spoken = (t, list, lang) => pronounce(t.replace(/https?:\/\/\S+/g, '').replace(/\p{Extended_Pictographic}\uFE0F?/gu, ''), list, lang).replace(/[^\S\n]+/g, ' ').trim();
const sentenceEnd = t => /[.!?…:;»”"')\]]$/.test(t) ? t : t + '.';

/* ---------- pages and books → a script ----------
   page: {id, title, html, lang, audio:{voice, lang, marks}}   chapter: {id, title, voice}
   book: {title, audio:{source, voice, gap, titles, split}, chapters:[…]}                                         */
const bytes = t => Buffer.byteLength(t, 'utf8');
const CPM = 900;                                                             // characters read in a minute, at normal speed
const pageLang = (page, codes) => { const a = page.audio || {}; return a.lang || (codes.includes(langOf(page.lang)) ? langOf(page.lang) : null); };

// The paragraphs of one page with everything worked out; the page editor shows exactly this.
function readPage(page, {source, bookVoice, chapterVoice, settings, phoneVoices, quick}){
  const codes = quick ? ['en'] : settings.languages.map(l => l.code);
  const paras = paragraphs(page.html), a = page.audio || {}, marks = marksFor(paras, quick ? [] : a.marks);
  const levels = quick ? [['quick', settings.quickVoice]] : [['page', a.voice], ['chapter', chapterVoice], ['book', bookVoice]];
  const base = quick ? 'en' : pageLang(page, codes);
  const say = (t, mark, hint) => {
    const lang = quick ? 'en' : (mark && mark.lang) || (page.audio && page.audio.lang) || detect(t, codes, hint);
    return Object.assign({lang}, resolve({source, levels, mark, lang, settings, phoneVoices}));
  };
  let hint = base;
  const list = paras.map((p, i) => {
    const m = marks[i], r = say(p.t, m, hint);
    if (p.t.length > 40) hint = r.lang;
    const skip = m.skip != null ? !!m.skip : p.k === 'cap';                    // picture captions aren't read unless you ask
    const text = spoken(p.t, settings.pron, r.lang);
    return {i, k:p.k, t:p.t, h:p.h, mark:m, lang:r.lang, voice:r.voice, from:r.from, speed:r.speed, locale:r.locale, skip, gap:m.gap != null ? Number(m.gap) : null, text, chars:skip ? 0 : text.length};
  });
  const tr = say(page.title || 'Untitled', null, base);
  const title = Object.assign({text:sentenceEnd(spoken(page.title || 'Untitled', settings.pron, tr.lang))}, tr);
  return {title, paras:list};
}

const cloudTier = name => /Chirp/i.test(name) ? 'hd' : /Neural2|Polyglot/i.test(name) ? 'neural' : /Studio/i.test(name) ? 'studio' : 'basic';
function tally(items){
  const s = {chars:0, phone:0, cloud:{}, cloudChars:0, seconds:0};
  for (const it of items){
    const n = it.text.length; s.chars += n; s.seconds += n / CPM * 60 / (it.speed || 1) + (it.gap || 0);
    if (it.engine === 'cloud'){ const t = cloudTier(it.name); s.cloud[t] = (s.cloud[t] || 0) + n; s.cloudChars += n; } else s.phone += n;
  }
  s.seconds = Math.round(s.seconds);
  return s;
}

function buildScript(book, pages, settings, {phoneVoices, quick} = {}){
  const a = book.audio || {}, source = quick ? 'phone' : a.source || 'phone', gap = a.gap != null ? Number(a.gap) : .6, titles = a.titles !== false;
  const chapters = [{id:null, title:null}, ...(book.chapters || [])];
  const known = new Set(chapters.map(c => c.id));
  const item = (r, text, g, extra) => Object.assign({engine:engineOf(r.voice), name:nameOf(r.voice), locale:r.locale, lang:r.lang, speed:r.speed, text, gap:g}, extra);
  const parts = [], perPage = {}, perChapter = {};
  for (const c of chapters){
    const mine = pages.filter(p => (p.chapterId && known.has(p.chapterId) ? p.chapterId : null) === c.id);
    if (!mine.length) continue;
    const part = {title:c.title, items:[], marks:[]};
    mine.forEach((p, n) => {
      const r = readPage(p, {source, bookVoice:a.voice, chapterVoice:c.voice, settings, phoneVoices, quick});
      const start = part.items.length;
      part.marks.push({title:p.title || 'Untitled', at:start});
      if (titles && c.title && n === 0){
        const codes = settings.languages.map(l => l.code), lang = detect(c.title, codes, 'en');
        const cr = Object.assign({lang}, resolve({source, levels:[['chapter', c.voice], ['book', a.voice]], lang, settings, phoneVoices}));
        part.items.push(item(cr, sentenceEnd(spoken(c.title, settings.pron, lang)), 1.2, {page:p.id}));
      }
      if (titles) part.items.push(item(r.title, r.title.text, 1, {page:p.id}));
      r.paras.forEach(x => { if (!x.skip && x.text) part.items.push(item(x, x.text, x.gap != null ? x.gap : x.k === 'h' ? Math.max(gap, .8) : gap, {page:p.id})); });
      if (part.items.length > start) part.items[part.items.length - 1].gap = Math.max(part.items[part.items.length - 1].gap, 1.5);   // a breath between pages
      perPage[p.id] = tally(part.items.slice(start));
    });
    if (c.id) perChapter[c.id] = tally(part.items);
    parts.push(part);
  }
  // one file with every page as a chapter marker, or one file per chapter
  let files;
  if (a.split && parts.length > 1) files = parts.map((p, i) => ({title:p.title || book.title, name:`${String(i + 1).padStart(2, '0')} ${p.title || book.title}`, items:p.items, marks:p.marks}));
  else {
    const f = {title:book.title, name:book.title, items:[], marks:[]};
    for (const p of parts){
      p.marks.forEach(m => f.marks.push({title:p.title ? `${p.title}: ${m.title}` : m.title, at:f.items.length + m.at}));
      f.items.push(...p.items);
    }
    files = [f];
  }
  return {title:book.title, source, files, total:tally(files.flatMap(f => f.items)), pages:perPage, chapters:perChapter};
}

/* ---------- an audio book's words, to follow on the Kindle ----------
   Each page as it's written, with the pauses you've added and anything marked "Don't read this" in italics. */
const textIn = n => n.nodeType === 3 ? [n] : [...n.childNodes].flatMap(textIn);
function transcript(book, pages, settings){
  const a = book.audio || {}, codes = settings.languages.map(l => l.code), usual = a.gap != null ? Number(a.gap) : .6, total = {};
  const done = pages.map(p => {
    const doc = docOf(p.html), list = paragraphsIn(doc);
    const read = readPage(p, {source:a.source || 'phone', bookVoice:a.voice, settings}).paras;
    list.forEach((x, i) => {
      const r = read[i], tag = x.el.tagName.toLowerCase(), row = tag === 'tr';
      const alone = x.el !== doc.body && list.filter(y => y.el === x.el).length === 1;
      if (!r.skip) total[r.lang] = (total[r.lang] || 0) + x.t.length;
      if (alone) x.el.setAttribute('lang', r.lang === 'no' ? 'nb' : r.lang);
      if (r.mark.skip){
        const em = n => { const e = doc.createElement('em'); n.replaceWith(e); e.append(n); return e; };
        const put = (row ? textIn(x.el).filter(n => n.textContent.trim()) : x.nodes).map(em);
        if (!row) x.nodes = put;
        if (alone && !row) x.el.classList.add('ss-aside');
      } else if (r.gap != null && r.gap > usual){                              // only the pauses you've put in, not the usual breath between paragraphs
        const n = Math.round(r.gap * 10) / 10, e = doc.createElement('em'); e.textContent = `Pause: ${n} second${n === 1 ? '' : 's'}`; e.setAttribute('lang', 'en');
        const last = x.el.lastElementChild;
        if (alone && /^(p|div|h\d|pre)$/.test(tag) && !x.el.closest('li, td, th, figure, dl') && !x.el.querySelector('p, div, ul, ol, table, blockquote')){ const para = doc.createElement('p'); para.className = 'ss-pause'; para.append(e); x.el.after(para); }
        else if (row) last.append(doc.createElement('br'), e);
        else { let at = x.nodes[x.nodes.length - 1]; while (at.parentNode && !BLOCK.has(at.parentNode.tagName.toLowerCase())) at = at.parentNode; at.after(doc.createElement('br'), e); }
      }
    });
    return Object.assign({}, p, {html:doc.body.innerHTML});
  });
  const lang = Object.keys(total).sort((x, y) => total[y] - total[x])[0] || 'en';
  return {pages:done, lang:lang === 'no' ? 'nb' : lang};
}

/* ---------- long paragraphs are read in pieces ----------
   Google takes 5,000 bytes at a time and dislikes very long sentences, so split at sentence ends, then at commas. */
function splitText(text, max = 2200, maxSentence = 700){
  const cut = (s, limit, re) => {
    const out = []; let cur = '';
    for (const bit of s.split(re)){ if (cur && bytes(cur + bit) > limit){ out.push(cur); cur = ''; } cur += bit; }
    if (cur) out.push(cur);
    return out;
  };
  const sentences = text.split(/(?<=[.!?…]["”»’)]*\s+)|(?<=\n)/).filter(s => s.trim()).flatMap(s => bytes(s) <= maxSentence ? [s]
    : cut(s, maxSentence, /(?<=[,;:–—]\s)/).flatMap(x => bytes(x) <= maxSentence * 1.5 ? [x] : cut(x, maxSentence, /(?<=\s)/)).map(x => /[.!?…,;:]\s*$/.test(x) ? x : x.trim() + ', '));
  const out = []; let cur = '';
  for (const s of sentences){ if (cur && bytes(cur + s) > max){ out.push(cur.trim()); cur = ''; } cur += s; }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

module.exports = {LANGS, langOf, DEFAULTS, audioSettings, paragraphs, marksFor, packMarks, carryMarks, detect, engineOf, nameOf, voiceLang, resolve, pronounce, readPage, buildScript, transcript, splitText, cloudTier, tally};
