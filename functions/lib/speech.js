/* StuSend: turn a page or book into a script to be read aloud. Nothing here talks to Google or to any AI:
   it splits pages into paragraphs, works out each one's language, and decides which voice reads it.
   The website shows the result, the cloud voices read it (lib/tts.js) and so does the Android app.

   Voices are written as "phone:<name>" or "cloud:<name>". A choice can be made on the book, a chapter, a page or a
   paragraph; the nearest one that speaks the paragraph's language wins, and otherwise that language's default is used.

   There are five types of voice: the phone's own, and Google's four (natural, studio, neural and WaveNet), which are also its four free
   allowances, so they have the same keys as in lib/allowance.js. Each language has a female and a male default of every type. "cloud:@f.neural"
   means "the female neural default for whatever language this is"; u instead of f or m means whichever of the two that language usually uses.

   The sixth type, "gemini:Kore" or "gemini:@f", is Gemini API TTS: another engine altogether (lib/gemini-tts.js), whose voices read any language.
   If the classic cloud voices are switched off in Settings, anything set to one is read by Gemini until they're switched on again (live, below).  */
const crypto = require('crypto');
const {JSDOM, VirtualConsole} = require('jsdom');
const {detectAll} = require('tinyld');
const AL = require('./allowance');
const GT = require('./gemini-voices');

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

const CLOUD_TYPES = ['hd', 'studio', 'neural', 'basic'], TYPES = ['phone', ...CLOUD_TYPES, 'gemini'];
const SLOTS = TYPES.flatMap(t => [t + 'F', t + 'M']);                         // phoneF, phoneM, hdF, hdM and so on: a language's default voices
const NEW_LANG = code => ({code, locale:LANGS[code].locale, speed:1, main:'f', ...Object.fromEntries(SLOTS.map(k => [k, null]))});
// type: what new audio books start with, and what reads a cloud book when no voice has been chosen
// classic: whether the classic cloud voices may be used at all. gemini: which model, how it should read, and whether the paid key may be used once the free one runs out
const GEMINI = g => { g = g || {}; return {model:GT.MODELS[g.model] ? g.model : 'flash', style:String(g.style || '').replace(/\s+/g, ' ').trim().slice(0, 200), fallback:g.fallback === true, textFallback:g.textFallback === true}; };      // textFallback: the same for AI commands
const DEFAULTS = () => ({type:'hd', classic:true, gemini:GEMINI(), languages:['en', 'fr', 'es', 'it'].map(NEW_LANG), quickVoice:null, starred:[], hidden:[], notes:[], pron:[]});
const MEN = /-(Achird|Algenib|Algieba|Alnilam|Charon|Enceladus|Fenrir|Iapetus|Orus|Puck|Rasalgethi|Sadachbia|Sadaltager|Schedar|Umbriel|Zubenelgenubi)$/;
function audioSettings(saved){
  const d = DEFAULTS(), s = Object.assign(d, saved || {});
  s.languages = (s.languages || []).filter(l => l && LANGS[l.code]).map(l => {
    if ('phone' in l || 'cloud' in l){
      // there used to be one default voice of each kind, and voices could be renamed
      const {phone, cloud, ...rest} = l, man = MEN.test(cloud || '');
      l = Object.assign(rest, {phoneF:phone || null, [man ? 'cloudM' : 'cloudF']:cloud || null, main:man ? 'm' : 'f'});
    }
    // then one male and one female cloud default, whatever type they were; now each goes with its own type
    const {cloudF, cloudM, ...rest} = l, out = Object.assign(NEW_LANG(l.code), rest);
    for (const [who, v] of [['F', cloudF], ['M', cloudM]]) if (v && !out[cloudTier(v) + who]) out[cloudTier(v) + who] = v;
    return out;
  });
  if (!TYPES.includes(s.type)) s.type = 'hd';
  s.classic = s.classic !== false; s.gemini = GEMINI(s.gemini);
  delete s.shown;                                                          // the older cloud voices used to be hidden until you showed them
  if (s.names){ s.notes = [...(s.notes || []), ...s.names.map(n => ({v:n.v, note:n.name}))]; delete s.names; }
  if (saved && !saved.v && !s.languages.some(l => l.code === 'es')) s.languages.push(NEW_LANG('es'));   // Spanish joined the starting list later
  s.allowance = AL.clean(s.allowance); delete s.limit;                     // there used to be a monthly spending limit; now every job past the stop is asked about
  s.v = 4;
  if (!s.languages.some(l => l.code === 'en')) s.languages.unshift(NEW_LANG('en'));   // English is always there: Quick audio needs it
  return s;
}

/* ---------- paragraphs ---------- */
const quiet = () => { const vc = new VirtualConsole(); vc.on('error', () => {}); return vc; };
const BLOCK = new Set('p,h1,h2,h3,h4,h5,h6,ul,ol,li,dl,dt,dd,blockquote,figure,figcaption,table,caption,thead,tbody,tfoot,tr,td,th,div,section,article,aside,header,footer,pre,hr'.split(','));
const hash = t => crypto.createHash('sha1').update(t).digest('hex').slice(0, 10);

const docOf = html => new JSDOM(`<!DOCTYPE html><body>${html || ''}</body>`, {virtualConsole:quiet()}).window.document;
// → [{k:'p'|'h'|'li'|'cap', t:text, h:short fingerprint}]
const paragraphs = html => paragraphsIn(docOf(html)).map(({k, t, h}) => ({k, t, h}));
// the same, with `el` (the block it's in) and `cs`, which says where each character of the text came from: {c, n:text node, o:place in it}
const isSpace = c => /\s/.test(c);
function charsOf(node){
  const out = [], raw = node.data;
  for (let i = 0; i < raw.length; i++){ if (!isSpace(raw[i])) out.push({c:raw[i], n:node, o:i}); else if (!i || !isSpace(raw[i - 1])) out.push({c:' ', n:node, o:i}); }
  return out;
}
function tidyChars(cs){                                                      // runs of spaces become one, none next to a line break or at the ends
  const out = [];
  for (const x of cs){
    const last = out[out.length - 1];
    if (x.c === ' ' && (!last || last.c === ' ' || last.c === '\n')) continue;
    if (x.c === '\n'){ if (last && last.c === ' ') out.pop(); if (!out.length) continue; }
    out.push(x);
  }
  while (out.length && isSpace(out[out.length - 1].c)) out.pop();
  return out;
}
function paragraphsIn(doc){
  const out = [];
  let buf = [];
  const push = (cs, k, el) => { cs = tidyChars(cs); const t = cs.map(x => x.c).join(''); if (/[\p{L}\p{N}]/u.test(t)) out.push({k, t, h:hash(t), el, cs}); };
  const flush = (k, el) => {
    const s = buf.map(x => x.c).join(''), gap = /\n\s*\n/g; let at = 0, m;    // an empty line starts a new paragraph
    while ((m = gap.exec(s))){ push(buf.slice(at, m.index), k, el); at = m.index + m[0].length; }
    push(buf.slice(at), k, el); buf = [];
  };
  const walk = (node, kind, el) => {
    for (const c of node.childNodes){
      if (c.nodeType === 3){ for (const x of charsOf(c)) buf.push(x); continue; }
      if (c.nodeType !== 1) continue;
      const tag = c.tagName.toLowerCase();
      if (tag === 'br'){ buf.push({c:'\n'}); continue; }
      if (tag === 'img') continue;
      if (tag === 'sup' && /^\W*\d{1,3}\W*$/.test(c.textContent)) continue;      // footnote numbers
      if (!BLOCK.has(tag)){ walk(c, kind, el); continue; }
      flush(kind, el);
      if (tag === 'tr'){                                                        // a row of a table is read as a list
        const cells = [...c.children].map(x => tidyChars(textIn(x).flatMap(charsOf))).filter(x => x.length);
        push(cells.flatMap((x, i) => i ? [{c:','}, {c:' '}, ...x] : x), 'p', c); continue;
      }
      const k = /^h[1-6]$/.test(tag) ? 'h' : tag === 'li' ? 'li' : tag === 'figcaption' || tag === 'caption' ? 'cap' : kind;
      walk(c, k, c); flush(k, c);
    }
  };
  walk(doc.body, 'p', doc.body); flush('p', doc.body);
  return out;
}
const textIn = n => n.nodeType === 3 ? [n] : [...n.childNodes].flatMap(textIn);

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

/* ---------- boxes ----------
   In an audio book each sentence is a box of its own: {id, t:text, voice, lang, skip, gap}. A page's boxes are worked out from its text
   until something about them is changed, and from then on they're kept beside it (boxesGz). The page itself is always kept in step, so
   the same words go to the Kindle, and boxes are only believed while their words match the page's.
   Once lined up with the page they also have p (which paragraph), k (its kind) and from/to (where in the paragraph).               */
const squash = t => t.replace(/\s+/g, '');
const SEGMENTER = new Intl.Segmenter('en', {granularity:'sentence'});
const TITLES = /(?:^|[\s("“‘«])(?:Mr|Mrs|Ms|Mx|Dr|Prof|Rev|St|Gen|Col|Capt|Sgt|Lt|Gov|Sen|Rep|Hon|vs|M|MM|Mme|Mmes|Mlle|Mgr|Dott|Sig|Sigg|Avv|Ing|On|Sr|Sra|Srta|Dña|Ud|Uds|[A-Z])\.$/;
const NUMBERED = /(?:^|[\s("“‘«])(?:No|Nos|pp?|fig|ch|cap|art|c|ca|approx|n|nº)\.$/i;
// places the segmenter misses: after "…", and before a dash that starts someone's line
const MISSED = /[.!?…]["”»’)]*\s+(?=[—–]\s?["“«‘]?\p{Lu})|…["”»’)]*\s+(?=["“«‘¿¡(]?\p{Lu})/gu;
function sentences(t){                                                       // → [{from, to}]
  const out = [], bits = [];
  for (const {segment, index} of SEGMENTER.segment(t)){
    let at = 0; for (const m of segment.matchAll(MISSED)){ bits.push([index + at, segment.slice(at, m.index + m[0].length)]); at = m.index + m[0].length; }
    bits.push([index + at, segment.slice(at)]);
  }
  for (const [index, segment] of bits){
    let from = index + segment.length - segment.trimStart().length, body = segment.trim(); if (!body) continue;
    const last = out[out.length - 1], end = from + body.length;
    if (last && !t.slice(last.to, from).includes('\n')){
      // « Ça va ? » leaves its closing mark at the start of the next one
      const close = /^[»”’)\]]+\s*/.exec(body); if (close){ last.to = from + close[0].trimEnd().length; from += close[0].length; body = body.slice(close[0].length); if (!body) continue; }
      // not really the end of a sentence: "Dr. Smith", "No. 10", “Ciao!” disse Marco, or a stray mark
      const before = t.slice(last.from, last.to);
      if (/^\p{Ll}/u.test(body) || TITLES.test(before) || (NUMBERED.test(before) && /^\d/.test(body)) || !/[\p{L}\p{N}]/u.test(body) || !/[\p{L}\p{N}]/u.test(before)){ last.to = end; continue; }
    }
    out.push({from, to:end});
  }
  return out;
}
// Find each box's words in the page's paragraphs → the boxes with their places, or null if the words don't match
function lineUp(boxes, paras){
  const out = []; let i = 0;
  for (let p = 0; p < paras.length; p++){
    const {t, k} = paras[p], want = squash(t); let got = 0, at = 0;
    while (got < want.length){
      const b = boxes[i++]; if (!b) return null;
      const mine = squash(b.t); if (!mine || want.slice(got, got + mine.length) !== mine) return null;
      while (isSpace(t[at])) at++;
      const from = at; for (let n = 0; n < mine.length; at++) if (!isSpace(t[at])) n++;
      got += mine.length; out.push(Object.assign({}, b, {p, k, from, to:at}));
    }
  }
  return i === boxes.length ? out : null;
}
const freshBoxes = paras => paras.flatMap(({t, k}, p) => sentences(t).map((x, n) => Object.assign({id:`${p}-${n}`, t:t.slice(x.from, x.to), p, k}, x)));
const asParas = boxes => boxes.map(b => ({t:b.t, h:hash(b.t)}));
const packBox = b => Object.assign({id:b.id, t:b.t}, pick(b));
// Choices made on one set of boxes, carried over to another after the page has been rewritten
function carryBoxes(old, fresh){
  for (const m of carryMarks(asParas(old), old.map((b, i) => ({i, h:hash(b.t), ...pick(b)})), asParas(fresh))) Object.assign(fresh[m.i], pick(m));
  return fresh;
}
// page: {html, boxes, audio:{marks}} → {paras, boxes}. Marks are how choices were kept before boxes: one for each paragraph.
function pageBoxes(page, paras = paragraphs(page.html)){
  if (page.boxes){ const b = lineUp(page.boxes, paras); if (b) return {paras, boxes:b}; }
  const boxes = freshBoxes(paras), marks = page.audio && page.audio.marks;
  if (page.boxes) carryBoxes(page.boxes, boxes);
  else if (marks && marks.length) marksFor(paras, marks).forEach((m, p) => { const mine = boxes.filter(b => b.p === p), {gap, ...rest} = m; mine.forEach(b => Object.assign(b, rest)); if (gap != null && mine.length) mine[mine.length - 1].gap = gap; });
  return {paras, boxes};
}
// The page's text has been changed somewhere else (the text editor, or AI): what should its boxes be now? null if there's nothing worth keeping.
function reBox(page, html){
  const {boxes} = pageBoxes(page), paras = paragraphs(html), same = lineUp(boxes, paras);
  const now = same || carryBoxes(boxes, freshBoxes(paras));
  return now.some(hasMark) || (same && page.boxes) ? now.map(packBox) : null;
}

/* Boxes have been typed in, added or deleted: write that back into the page, disturbing its formatting and pictures as little as possible.
   next: [{id, t, voice, lang, skip, gap}], in order. `clean` tidies the HTML the way it will be stored. → {html, boxes} */
function saveBoxes(page, next, clean = h => h){
  const {boxes:old} = pageBoxes(page), was = new Map(old.map((b, i) => [b.id, Object.assign(b, {i})]));
  next = next.map(b => Object.assign({}, b, {t:String(b.t || '').replace(/\s+/g, ' ').trim()})).filter(b => /[\p{L}\p{N}]/u.test(b.t));
  const same = next.length === old.length && next.every((b, i) => b.id === old[i].id && squash(b.t) === squash(old[i].t));
  if (same) return {html:page.html, boxes:next.map(packBox)};
  const doc = docOf(page.html), paras = paragraphsIn(doc), {body} = doc;
  // which paragraph is each one in? A new box between two sentences of a paragraph joins it; anywhere else it becomes a paragraph.
  const home = next.map(b => was.has(b.id) ? was.get(b.id).p : null), added = [];
  for (let i = 0, prev = -1; i < next.length; i++){
    if (home[i] === null){ let j = i; while (j < next.length && home[j] === null) j++; if (prev >= 0 && home[j] === prev) home[i] = prev; else { added.push({after:prev, t:next[i].t}); home[i] = undefined; } }
    if (home[i] !== undefined) prev = home[i];
  }
  const holds = (x, y) => x !== y && (x.el === y.el || x.el.contains(y.el));
  // new paragraphs go in first, while everything is still where it was
  const last = new Map();
  for (const {after, t} of added){
    const x = paras[after], put = last.get(after);
    if (put && put.nodeType === 1){ const e = doc.createElement(put.tagName); e.textContent = t; put.after(e); last.set(after, e); continue; }
    if (!x){ const e = doc.createElement('p'); e.textContent = t; body.prepend(e); last.set(after, e); continue; }
    const tag = x.el.tagName.toLowerCase(), later = paras.slice(after + 1).some(y => holds(x, y));
    if (x.el !== body && !later && /^(p|div|h\d|pre|blockquote|section|article|li)$/.test(tag)){ const e = doc.createElement(tag === 'li' ? 'li' : 'p'); e.textContent = t; x.el.after(e); last.set(after, e); continue; }
    // in the middle of something bigger: on a line of its own
    const at = put || x.cs.filter(c => c.n).pop().n, text = doc.createTextNode(t), br = () => doc.createElement('br');
    if (put || tag !== 'tr'){ at.after(br(), br(), text); } else at.after(doc.createTextNode(' '), text);
    last.set(after, text);
  }
  paras.forEach((x, p) => {
    const mine = next.filter((b, i) => home[i] === p);
    const t = mine.map((b, n) => { const o = was.get(b.id), before = n ? was.get(mine[n - 1].id) : null; return (n ? (o && before && o.i === before.i + 1 ? x.t.slice(before.to, o.from) : ' ') : '') + (o && squash(o.t) === squash(b.t) ? x.t.slice(o.from, o.to) : b.t); }).join('');
    if (t === x.t) return;
    if (!mine.length && x.el !== body && !paras.some(y => holds(x, y)) && !x.el.querySelector('img')){
      let e = x.el; while (e.parentElement && e.parentElement !== body && !e.parentElement.querySelector('img') && e.parentElement.textContent.trim() === e.textContent.trim()) e = e.parentElement;
      return e.remove();
    }
    retype(x, t);
  });
  const html = clean(body.innerHTML), fit = lineUp(next, paragraphs(html));
  if (fit) return {html, boxes:next.map(packBox)};
  // it can't be fitted into the page as it was, so the words come first: one plain paragraph for each
  const esc = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;'), groups = [];
  next.forEach((b, i) => { const g = groups[groups.length - 1]; if (g && home[i] !== undefined && g.p === home[i]) g.t += ' ' + b.t; else groups.push({p:home[i], t:b.t, k:home[i] === undefined ? 'p' : paras[home[i]].k}); });
  return {html:clean(groups.map(g => g.k === 'h' ? `<h2>${esc(g.t)}</h2>` : `<p>${esc(g.t)}</p>`).join('\n')), boxes:next.map(packBox)};
}
// Change a paragraph's words where they stand: only the part that's different is touched, so bold and links around it survive
function retype(x, t){
  const {cs} = x; let a = 0, z = 0;
  while (a < cs.length && a < t.length && cs[a].c === t[a]) a++;
  while (z < cs.length - a && z < t.length - a && cs[cs.length - 1 - z].c === t[t.length - 1 - z]) z++;
  const gone = cs.slice(a, cs.length - z).filter(c => c.n), mid = t.slice(a, t.length - z);
  let at = gone[0] || null, off = at ? at.o : 0;
  if (!at){ at = cs.slice(0, a).filter(c => c.n).pop(); if (at) off = at.o + 1; else { at = cs.find(c => c.n); off = at ? at.o : 0; } }
  if (!at) return;
  const cut = new Map(); for (const c of gone){ const r = cut.get(c.n); if (r) r[1] = c.o + 1; else cut.set(c.n, [c.o, c.o + 1]); }
  if (!cut.has(at.n)) cut.set(at.n, [off, off]);
  for (const [n, [from, to]] of cut) {
    n.data = n.data.slice(0, from) + (n === at.n ? mid : '') + n.data.slice(to);
    let e = n.parentElement; if (n.data) continue;                              // don't leave an empty link or a bold nothing behind
    while (e && e !== x.el && !BLOCK.has(e.tagName.toLowerCase()) && !e.textContent && !e.querySelector('img')){ const up = e.parentElement; e.remove(); e = up; }
  }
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
const allowed = (source, ref) => source === 'mixed' || (engineOf(ref) === 'phone') === (source === 'phone');
// with the classic voices switched off, the nearest Gemini voice reads in place of one. The two have the same names for the natural ones
const live = (ref, settings) => { if (settings.classic !== false || engineOf(ref) !== 'cloud') return ref; const [, who] = stand(ref), name = nameOf(ref).split('-').pop(); return who ? `gemini:@${who}` : /Chirp3-HD/.test(ref) && GT.BUILT_IN.has(name) ? `gemini:${name}` : 'gemini:@u'; };
const usualCloud = settings => settings.type === 'gemini' || settings.classic === false ? 'gemini' : CLOUD_TYPES.includes(settings.type) ? settings.type : 'hd';
// A stand-in for a default voice → [type, 'f'|'m'|'u'], or [] if it's an actual voice. Without a type ("cloud:@m", from before there were types) it's natural
const STAND = /^(phone|cloud|gemini):@([fmu])(?:\.(hd|studio|neural|basic))?$/;
const stand = ref => { const m = STAND.exec(ref || ''); return m ? [m[1] !== 'cloud' ? m[1] : m[3] || 'hd', m[2]] : []; };
const NATURAL = {f:'Chirp3-HD-Kore', m:'Chirp3-HD-Charon'};
/* The actual voice behind a default. If you haven't picked one in Settings: Kore or Charon for natural, and for the other types the first that Google
   has (cloudVoices, from lib/tts.js). Some types don't exist in some languages (there's no Italian studio voice, say), and then a natural one reads it.
   The website does the same sum, in defaultRef. */
function defaultVoice(L, type, who, cloudVoices){
  if (who !== 'f' && who !== 'm') who = L.main || 'f';
  const own = L[type + (who === 'm' ? 'M' : 'F')];
  if (own) return own;
  if (type === 'phone') return 'phone:';
  if (type === 'gemini') return `gemini:${who === 'm' ? 'Charon' : 'Kore'}`;
  if (type !== 'hd'){
    const list = (cloudVoices || []).filter(v => v.locale === L.locale && v.tier === type).sort((a, b) => /Standard/.test(a.name) - /Standard/.test(b.name));
    const v = list.find(x => x.gender === (who === 'm' ? 'male' : 'female')) || list[0];
    return v ? 'cloud:' + v.name : defaultVoice(L, 'hd', who);
  }
  return `cloud:${L.locale}-${NATURAL[who]}`;
}
function resolve({source, levels, mark, lang, settings, phoneVoices, cloudVoices}){
  const L = settings.languages.find(l => l.code === lang) || {code:lang, locale:(LANGS[lang] || LANGS.en).locale, speed:1};
  const speed = Number(L.speed) || 1, real = was => { const ref = live(was, settings), [type, who] = stand(ref); return type ? defaultVoice(L, type, who, cloudVoices) : ref; };
  if (mark && mark.voice && allowed(source, mark.voice)) return {voice:real(mark.voice), from:'box', speed, locale:L.locale};
  for (const [from, ref] of levels) if (ref && allowed(source, ref) && (stand(ref).length || engineOf(ref) === 'gemini' || voiceLang(ref, phoneVoices) === lang)) return {voice:real(ref), from, speed, locale:L.locale};
  // in a mixed book, the phone reads anything you haven't chosen a voice for
  return {voice:defaultVoice(L, source !== 'cloud' ? 'phone' : usualCloud(settings), 'u', cloudVoices), from:'default', speed, locale:L.locale};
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
   page: {id, title, html, lang, boxes, audio:{voice, lang}}   chapter: {id, title, voice}
   book: {title, audio:{source, voice, gap, titles, split}, chapters:[…]}                                         */
const bytes = t => Buffer.byteLength(t, 'utf8');
const CPM = 900;                                                             // characters read in a minute, at normal speed
const pageLang = (page, codes) => { const a = page.audio || {}; return a.lang || (codes.includes(langOf(page.lang)) ? langOf(page.lang) : null); };

// The boxes of one page with everything worked out; the page editor shows exactly this.
function readPage(page, {source, bookVoice, chapterVoice, settings, phoneVoices, cloudVoices, quick}){
  const codes = quick ? ['en'] : settings.languages.map(l => l.code), a = page.audio || {};
  const {paras, boxes} = pageBoxes(quick ? {html:page.html} : page);
  const levels = quick ? [['quick', settings.quickVoice]] : [['page', a.voice], ['chapter', chapterVoice], ['book', bookVoice]];
  const base = quick ? 'en' : pageLang(page, codes);
  const say = (lang, mark) => Object.assign({lang}, resolve({source, levels, mark, lang, settings, phoneVoices, cloudVoices}));
  // a short sentence is easier to place knowing what's around it, so each paragraph is looked at first
  let hint = base; const around = paras.map(p => { const l = detect(p.t, codes, hint); if (p.t.length > 40) hint = l; return l; });
  const list = boxes.map(b => {
    const mark = pick(b), r = say(quick ? 'en' : b.lang || a.lang || (squash(b.t) === squash(paras[b.p].t) ? around[b.p] : detect(b.t, codes, around[b.p])), mark);
    const skip = b.skip != null ? !!b.skip : b.k === 'cap';                    // picture captions aren't read unless you ask
    const text = spoken(b.t, settings.pron, r.lang);
    return {id:b.id, p:b.p, k:b.k, t:b.t, from_:b.from, to_:b.to, mark, lang:r.lang, voice:r.voice, from:r.from, speed:r.speed, locale:r.locale, skip, gap:b.gap != null ? Number(b.gap) : null, text, chars:skip ? 0 : text.length};
  });
  const tr = say(quick ? 'en' : a.lang || detect(page.title || 'Untitled', codes, base));
  const title = Object.assign({text:sentenceEnd(spoken(page.title || 'Untitled', settings.pron, tr.lang))}, tr);
  return {title, boxes:list, paras};
}
// Neighbouring sentences in the same voice are read in one go, as they were written: it sounds more natural than one at a time.
function readings({boxes, paras}, {gap, settings}){
  const out = [];
  let i = -1;
  for (const b of boxes){
    i++; if (b.skip || !b.text) continue;
    const last = out[out.length - 1], tail = last && last.tail;
    if (last && last.p === b.p && tail.gap == null && last.voice === b.voice && last.lang === b.lang && last.locale === b.locale){
      const next = last.i === i - 1, glue = next ? paras[b.p].t.slice(tail.to_, b.from_) : ' ';
      last.raw += (/[.!?…:;,»”"')\]]$/.test(tail.t) || glue.includes('\n') ? '' : '.') + (glue || ' ') + b.t; last.tail = b; last.i = i;
    } else out.push({p:b.p, k:b.k, raw:b.t, tail:b, i, voice:b.voice, lang:b.lang, locale:b.locale, speed:b.speed});
  }
  out.forEach((x, n) => {
    const more = out[n + 1] && out[n + 1].p === x.p;                          // the same paragraph carries on in another voice
    x.text = spoken(x.raw, settings.pron, x.lang);
    x.gap = x.tail.gap != null ? x.tail.gap : more ? Math.min(gap, .3) : x.k === 'h' ? Math.max(gap, .8) : gap;
  });
  return out.filter(x => x.text);
}

const cloudTier = name => /^gemini:/.test(name) ? 'gemini' : /Chirp/i.test(name) ? 'hd' : /Neural2|Polyglot/i.test(name) ? 'neural' : /Studio/i.test(name) ? 'studio' : 'basic';
const typeOf = ref => engineOf(ref) !== 'cloud' ? engineOf(ref) : stand(ref)[0] || cloudTier(nameOf(ref));
function tally(items){
  const s = {chars:0, phone:0, cloud:{}, cloudChars:0, seconds:0, requests:new Set(items.filter(it => it.g != null).map(it => it.g)).size, geminiSeconds:0};      // requests: how many Gemini would need
  for (const it of items){
    const n = it.text.length; s.chars += n; s.seconds += n / CPM * 60 / (it.speed || 1) + (it.gap || 0);
    if (it.g != null) s.geminiSeconds += n / CPM * 60 / (it.speed || 1);
    if (it.engine === 'cloud'){ const t = cloudTier(it.name); s.cloud[t] = (s.cloud[t] || 0) + n; s.cloudChars += n; } else s.phone += n;
  }
  s.seconds = Math.round(s.seconds); s.geminiSeconds = Math.round(s.geminiSeconds);
  return s;
}

// neighbouring pieces that go the same way: to the phone, to the classic voices or to Gemini
const wayOf = it => it.engine === 'phone' ? 'phone' : cloudTier(it.name) === 'gemini' ? 'gemini' : 'classic';
function runsOf(items){ const out = []; for (const it of items){ const last = out.at(-1); if (last && wayOf(last[0]) === wayOf(it)) last.push(it); else out.push([it]); } return out; }
// quick: 'phone' or 'cloud', for Quick audio: one page, all in English, in the voice chosen for that
function buildScript(book, pages, settings, {phoneVoices, cloudVoices, quick} = {}){
  const a = book.audio || {}, source = quick || a.source || 'phone', gap = a.gap != null ? Number(a.gap) : .6, titles = a.titles !== false;
  const chapters = [{id:null, title:null}, ...(book.chapters || [])];
  const known = new Set(chapters.map(c => c.id));
  // a Gemini voice counts as a cloud one here, as the same places ask for it. It keeps its name, "gemini:Kore", which is how the server knows to send it the other way
  const gem = settings.gemini || GEMINI(), item = (r, text, g, extra) => { const e = engineOf(r.voice); return Object.assign({engine:e === 'phone' ? 'phone' : 'cloud', name:e === 'gemini' ? r.voice : nameOf(r.voice), locale:r.locale, lang:r.lang, speed:r.speed, text, gap:g}, e === 'gemini' && {style:GT.styleOf(a.style || gem.style, r.speed), model:gem.model}, extra); };
  const parts = [], perPage = {}, perChapter = {};
  for (const c of chapters){
    const mine = pages.filter(p => (p.chapterId && known.has(p.chapterId) ? p.chapterId : null) === c.id);
    if (!mine.length) continue;
    const part = {title:c.title, items:[], marks:[]};
    mine.forEach((p, n) => {
      const r = readPage(p, {source, bookVoice:a.voice, chapterVoice:c.voice, settings, phoneVoices, cloudVoices, quick});
      const start = part.items.length;
      part.marks.push({title:p.title || 'Untitled', at:start});
      if (titles && c.title && n === 0){
        const codes = settings.languages.map(l => l.code), lang = detect(c.title, codes, 'en');
        const cr = Object.assign({lang}, resolve({source, levels:[['chapter', c.voice], ['book', a.voice]], lang, settings, phoneVoices, cloudVoices}));
        part.items.push(item(cr, sentenceEnd(spoken(c.title, settings.pron, lang)), 1.2, {page:p.id}));
      }
      if (titles) part.items.push(item(r.title, r.title.text, 1, {page:p.id}));
      readings(r, {gap, settings}).forEach(x => part.items.push(item(x, x.text, x.gap, {page:p.id})));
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
  // which Gemini request each piece goes in. The phone asks for less at a time
  let g0 = 0; for (const f of files) for (const run of runsOf(f.items)) if (run[0].model){ const got = GT.group(run.map(it => Object.assign({}, it, {name:nameOf(it.name)})), source === 'cloud' ? {} : {max:2500, most:20}); got.forEach((x, i) => { run[i].g = g0 + x.g; }); g0 += got.at(-1).g + 1; }
  return {title:book.title, source, files, total:tally(files.flatMap(f => f.items)), pages:perPage, chapters:perChapter};
}

/* ---------- an audio book's words, to follow on the Kindle ----------
   Each page as it's written, with the pauses you've added and anything marked "Don't read this" in italics. */
function transcript(book, pages, settings){
  const a = book.audio || {}, usual = a.gap != null ? Number(a.gap) : .6, total = {};
  const done = pages.map(p => {
    const doc = docOf(p.html), list = paragraphsIn(doc), {body} = doc;
    const read = readPage(p, {source:a.source || 'phone', bookVoice:a.voice, settings}).boxes;
    list.forEach((x, i) => {
      const mine = read.filter(b => b.p === i), tag = x.el.tagName.toLowerCase(), langs = {};
      const alone = x.el !== body && list.every(y => y === x || (y.el !== x.el && !x.el.contains(y.el)));
      for (const b of mine){ if (!b.skip) total[b.lang] = (total[b.lang] || 0) + b.t.length; langs[b.lang] = (langs[b.lang] || 0) + b.t.length; }
      const main = Object.keys(langs).sort((m, n) => langs[n] - langs[m])[0];
      if (alone && main) x.el.setAttribute('lang', main === 'no' ? 'nb' : main);
      if (alone && tag !== 'tr' && mine.length && mine.every(b => b.mark.skip)) x.el.classList.add('ss-aside');
      // last to first, so that splitting the text at one place doesn't move the places still to come
      mine.slice().reverse().forEach((b, n) => {
        if (b.mark.skip) return italics(doc, x.cs.slice(b.from_, b.to_));
        if (!(b.gap != null && b.gap > usual)) return;                         // only the pauses you've put in, not the usual breath between paragraphs
        const secs = Math.round(b.gap * 10) / 10, e = doc.createElement('em'); e.textContent = `Pause: ${secs} second${secs === 1 ? '' : 's'}`; e.setAttribute('lang', 'en');
        const end = x.cs.slice(b.from_, b.to_).filter(c => c.n).pop(); if (!end) return;
        if (n){                                                                // in the middle of a paragraph
          if (end.o + 1 < end.n.data.length) end.n.splitText(end.o + 1);
          end.n.after(doc.createTextNode(' '), e, doc.createTextNode(' ')); return;
        }
        if (tag === 'tr') return void x.el.lastElementChild.append(doc.createElement('br'), e);
        if (alone && /^(p|div|h\d|pre)$/.test(tag) && !x.el.closest('li, td, th, figure, dl') && !x.el.querySelector('p, div, ul, ol, table, blockquote')){ const para = doc.createElement('p'); para.className = 'ss-pause'; para.append(e); return void x.el.after(para); }
        let at = end.n; while (at.parentNode && !BLOCK.has(at.parentNode.tagName.toLowerCase())) at = at.parentNode;
        at.after(doc.createElement('br'), e);
      });
    });
    return Object.assign({}, p, {html:body.innerHTML});
  });
  const lang = Object.keys(total).sort((x, y) => total[y] - total[x])[0] || 'en';
  return {pages:done, lang:lang === 'no' ? 'nb' : lang};
}
function italics(doc, cs){
  const by = new Map(); for (const c of cs) if (c.n){ const r = by.get(c.n); if (r) r[1] = c.o + 1; else by.set(c.n, [c.o, c.o + 1]); }
  for (const [n, [from, to]] of by){
    if (to < n.data.length) n.splitText(to);
    const mid = from > 0 ? n.splitText(from) : n, e = doc.createElement('em'); mid.replaceWith(e); e.append(mid);
  }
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

module.exports = {LANGS, TYPES, SLOTS, langOf, DEFAULTS, audioSettings, paragraphs, sentences, pageBoxes, saveBoxes, reBox, hash, detect, engineOf, nameOf, voiceLang, typeOf, runsOf, resolve, pronounce, readPage, buildScript, transcript, splitText, cloudTier, tally};
