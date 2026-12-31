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
  languages:['en', 'fr', 'it'].map(code => ({code, locale:LANGS[code].locale, speed:1, phone:null, cloud:null})),
  quickVoice:null, starred:[], hidden:[], shown:[], names:[], pron:[], limit:0
});
function audioSettings(saved){
  const d = DEFAULTS(), s = Object.assign(d, saved || {});
  s.languages = (s.languages || []).filter(l => l && LANGS[l.code]);
  if (!s.languages.some(l => l.code === 'en')) s.languages.unshift(DEFAULTS().languages[0]);   // English is always there: Quick audio needs it
  return s;
}

/* ---------- paragraphs ---------- */
const quiet = () => { const vc = new VirtualConsole(); vc.on('error', () => {}); return vc; };
const BLOCK = new Set('p,h1,h2,h3,h4,h5,h6,ul,ol,li,dl,dt,dd,blockquote,figure,figcaption,table,caption,thead,tbody,tfoot,tr,td,th,div,section,article,aside,header,footer,pre,hr'.split(','));
const hash = t => crypto.createHash('sha1').update(t).digest('hex').slice(0, 10);

// → [{k:'p'|'h'|'li'|'cap', t:text, h:short fingerprint}]
function paragraphs(html){
  const doc = new JSDOM(`<!DOCTYPE html><body>${html || ''}</body>`, {virtualConsole:quiet()}).window.document;
  const out = [];
  let buf = '';
  const flush = kind => {
    for (const bit of buf.split(/\n\s*\n/)){
      const t = bit.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
      if (/[\p{L}\p{N}]/u.test(t)) out.push({k:kind, t, h:hash(t)});
    }
    buf = '';
  };
  const walk = (node, kind) => {
    for (const c of node.childNodes){
      if (c.nodeType === 3){ buf += c.textContent.replace(/\s+/g, ' '); continue; }
      if (c.nodeType !== 1) continue;
      const tag = c.tagName.toLowerCase();
      if (tag === 'br'){ buf += '\n'; continue; }
      if (tag === 'img') continue;
      if (tag === 'sup' && /^\W*\d{1,3}\W*$/.test(c.textContent)) continue;      // footnote numbers
      if (!BLOCK.has(tag)){ walk(c, kind); continue; }
      flush(kind);
      if (tag === 'tr'){ buf = [...c.children].map(x => x.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).join(', '); flush('p'); continue; }
      const k = /^h[1-6]$/.test(tag) ? 'h' : tag === 'li' ? 'li' : tag === 'figcaption' || tag === 'caption' ? 'cap' : kind;
      walk(c, k); flush(k);
    }
  };
  walk(doc.body, 'p'); flush('p');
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
   Small everyday words settle most sentences; a compact statistical detector (tinyld) decides the rest. All of it runs here. */
const COMMON = {
  en:'a the and of to is in it for on with that as at are was this which you by from where very please before every not have has will they we your i an be or if his her their there what when who how my me do does can could would should been but our its about into over after more than'.split(' '),
  fr:'le la les des du de un une et est dans pour sur avec que qui au aux ne pas je vous nous on se où il elle en par plus merci très ce cette ces son sa ses mon ma mes tout toute mais ou donc être avoir fait était sont suis à y leur chez sans sous entre comme quand voici oui bonjour ce soir demain hier peux dois vais va allons leurs'.split(' '),
  it:'il lo la le gli i di del della dei delle degli dal dalla al alla alle ai e è un una uno in per con che chi non si ci sono sei dove dov grazie mille molto favore vorrei questo questa questi da ma anche più come nel nella nei ho hai ha abbiamo mi ti sul sulla quando sì buongiorno perché ogni tutto stasera oggi domani ieri andiamo vado posso devo suo sua suoi loro noi'.split(' '),
  es:'el la los las de del un una y es en por para con que no se me te lo su sus al más pero como muy está son soy hay este esta estos gracias dónde qué cuando ya también sin sobre entre'.split(' '),
  de:'der die das den dem des und ist in im ein eine einen zu mit von auf für nicht sich auch es ich sie wir ihr bei aus nach wie wo was wenn aber oder als sind war hat haben bitte danke sehr'.split(' '),
  pt:'o a os as de do da dos das um uma e é em no na nos nas por para com que não se eu você ele ela muito obrigado onde quando mais mas como este esta são está ao à também foi'.split(' ')
};
const COMMON_SETS = Object.fromEntries(Object.entries(COMMON).map(([k, v]) => [k, new Set(v)]));
function detect(text, codes, hint){
  codes = codes.filter(c => LANGS[c]);
  if (codes.length < 2) return codes[0] || 'en';
  const toks = text.toLowerCase().replace(/[’`]/g, "'").match(/[\p{L}]+(?:'(?=[\p{L}]))?/gu) || [];
  const score = Object.fromEntries(codes.map(c => [c, 0]));
  for (const raw of toks){
    const elided = raw.endsWith("'"), w = raw.replace("'", '');
    if (elided){
      if (score.fr != null && /^(l|d|j|qu|n|s|c|m|t|jusqu|lorsqu)$/.test(w)) score.fr += .8;
      if (score.it != null && /^(l|dell|nell|all|un|c|dall|sull|quest|dov|com|quell|d|s)$/.test(w)) score.it += .8;
      if (score.en != null && /^(don|isn|doesn|didn|can|won|it|that|you|we|they|i|he|she|there|what|let)$/.test(w)) score.en += .8;
    } else { const has = codes.filter(c => COMMON_SETS[c] && COMMON_SETS[c].has(w)); for (const c of has) score[c] += 1 / has.length; }   // a word that's common in several languages says less
  }
  const rank = Object.entries(score).sort((a, b) => b[1] - a[1]);
  const [first, second] = rank;
  if (first[1] >= 2 && first[1] >= second[1] * 1.6 + .5 && COMMON[first[0]]) return first[0];
  const guess = detectAll(text, {only:codes});
  if (guess.length && (toks.length >= 4 || guess[0].accuracy > .5)){
    if (first[1] > 0 && first[1] > second[1] && COMMON[first[0]] && first[0] !== guess[0].lang && COMMON[guess[0].lang]) return first[0];
    return guess[0].lang;
  }
  if (first[1] > second[1]) return first[0];
  if (hint && codes.includes(hint)) return hint;
  return guess.length ? guess[0].lang : codes[0];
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

module.exports = {LANGS, langOf, DEFAULTS, audioSettings, paragraphs, marksFor, packMarks, carryMarks, detect, engineOf, nameOf, voiceLang, resolve, pronounce, readPage, buildScript, splitText, cloudTier, tally};
