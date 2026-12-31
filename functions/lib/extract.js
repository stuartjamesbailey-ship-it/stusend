/* StuSend: turn a link, pasted text or an uploaded file into clean article HTML.
   Everything here returns the same shape, so the preview and the EPUB builder don't care where it came from:
   {kind:'html', title, author, siteName, published, lang, sourceUrl, html, words}
   or, for files Kindle already reads well (PDF, EPUB), a pass-through:
   {kind:'file', format:'pdf'|'epub', filename, title, size}                                              */
const {JSDOM, VirtualConsole} = require('jsdom');
const {Readability} = require('@mozilla/readability');
const {marked} = require('marked');
const mammoth = require('mammoth');
const {detectAll} = require('tinyld');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const MAX_PAGE = 12 * 1024 * 1024;
const quiet = () => { const vc = new VirtualConsole(); vc.on('error', () => {}); return vc; };

class UserError extends Error {}

/* ---------- fetching ---------- */
async function fetchUrl(url, {timeoutMs = 20000, maxBytes = MAX_PAGE, accept, headers = {}} = {}){
  let u;
  try { u = new URL(url); } catch { throw new UserError("That doesn't look like a web address."); }
  if (!/^https?:$/.test(u.protocol)) throw new UserError('Only http and https links work.');
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(u, {redirect:'follow', signal:ctl.signal, headers:{
      'User-Agent':UA, 'Accept':accept || 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8', 'Accept-Language':'en-GB,en;q=0.9', ...headers
    }});
  } catch(e){
    clearTimeout(t);
    throw Object.assign(new UserError(e.name === 'AbortError' ? 'The site took too long to answer.' : `Couldn't reach the site (${e.cause?.code || e.message}).`), {unreachable:!/ENOTFOUND/.test(e.cause?.code || '')});
  }
  if (!res.ok){
    clearTimeout(t);
    const why = res.status === 429 ? ' (it turns away requests from cloud servers)' : res.status === 403 || res.status === 401 ? ' (it blocks automated readers or needs a login)' : '';
    const e = new UserError(`The site answered ${res.status}${why}.`); e.status = res.status; throw e;
  }
  const len = Number(res.headers.get('content-length') || 0);
  if (len > maxBytes){ clearTimeout(t); throw new UserError('That file is too big.'); }
  const chunks = []; let total = 0;
  for await (const c of res.body){ total += c.length; if (total > maxBytes){ ctl.abort(); clearTimeout(t); throw new UserError('That file is too big.'); } chunks.push(c); }
  clearTimeout(t);
  return {buf:Buffer.concat(chunks), finalUrl:res.url || u.href, type:(res.headers.get('content-type') || '').toLowerCase()};
}

/* ---------- cleaning ---------- */
const DROP = 'script,style,noscript,iframe,form,input,button,select,textarea,video,audio,svg,object,embed,canvas,template,link,meta,source,track,map,dialog';
const KEEP_ATTR = {a:['href'], img:['src', 'alt'], td:['colspan', 'rowspan'], th:['colspan', 'rowspan'], ol:['start'], abbr:['title'], time:['datetime']};
const ALLOWED = new Set(('p,br,hr,h1,h2,h3,h4,h5,h6,a,img,figure,figcaption,blockquote,q,cite,em,i,strong,b,u,s,sub,sup,small,mark,code,pre,kbd,samp,' +
  'ul,ol,li,dl,dt,dd,table,thead,tbody,tfoot,tr,td,th,caption,abbr,time,span,div,section,article,aside,header,footer').split(','));

function bestFromSrcset(ss){
  if (!ss) return null;
  const cands = ss.split(/,\s+(?=\S)/).map(s => s.trim().split(/\s+/)).filter(p => p[0])
    .map(([u, d]) => ({u, w:d && /w$/.test(d) ? parseInt(d) : d && /x$/.test(d) ? parseFloat(d) * 600 : 600}));
  if (!cands.length) return null;
  cands.sort((a, b) => a.w - b.w);
  return (cands.find(c => c.w >= 900) || cands[cands.length - 1]).u;
}

// Lazy-loading sites hide the real picture in data-* attributes or <picture> sources; put it back in src first.
function unlazyImages(doc){
  for (const img of doc.querySelectorAll('img')){
    const src = img.getAttribute('src') || '';
    const lazy = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original') || img.getAttribute('data-url');
    const set = img.getAttribute('srcset') || img.getAttribute('data-srcset');
    let pic = null;
    if (img.parentElement && img.parentElement.tagName === 'PICTURE'){
      const s = img.parentElement.querySelector('source[srcset]');
      if (s) pic = bestFromSrcset(s.getAttribute('srcset'));
    }
    const placeholder = !src || /^data:image\/(gif|svg)/.test(src) || /placeholder|blank|grey|spacer|lazy/i.test(src);
    const better = lazy || bestFromSrcset(set) || pic;
    if (better && (placeholder || set)) img.setAttribute('src', better);
  }
  // <noscript><img></noscript> fallbacks used by some lazy loaders
  for (const ns of doc.querySelectorAll('noscript')){
    if (/<img/i.test(ns.textContent) && ns.parentElement){
      const prev = ns.previousElementSibling;
      if (!prev || prev.tagName !== 'IMG' || /^data:/.test(prev.getAttribute('src') || '')){
        const tmp = doc.createElement('div'); tmp.innerHTML = ns.textContent;
        const im = tmp.querySelector('img'); if (im){ if (prev && prev.tagName === 'IMG') prev.remove(); ns.replaceWith(im); }
      }
    }
  }
}

function sanitise(html, baseUrl){
  const dom = new JSDOM(`<!DOCTYPE html><body>${html}</body>`, {url:baseUrl || 'https://stusend.invalid/', virtualConsole:quiet()});
  const doc = dom.window.document, body = doc.body;
  body.querySelectorAll(DROP).forEach(e => e.remove());
  const walk = el => {
    for (const child of [...el.children]){
      const tag = child.tagName.toLowerCase();
      if (tag === 'picture'){ const im = child.querySelector('img'); if (im) child.replaceWith(im); else child.remove(); continue; }
      if (!ALLOWED.has(tag)){
        // unknown wrapper: keep its contents
        walk(child); child.replaceWith(...child.childNodes); continue;
      }
      const keep = KEEP_ATTR[tag] || [];
      for (const a of [...child.attributes]) if (!keep.includes(a.name)) child.removeAttribute(a.name);
      if (tag === 'a'){
        const href = child.getAttribute('href') || '';
        if (/^javascript:/i.test(href) || !href) child.removeAttribute('href');
        else if (!href.startsWith('#')){ try { child.setAttribute('href', new URL(href, baseUrl).href); } catch { child.removeAttribute('href'); } }
      }
      if (tag === 'img'){
        const src = child.getAttribute('src') || '';
        let abs = null;
        if (/^data:image\//.test(src)) abs = src;
        else if (src){ try { abs = new URL(src, baseUrl).href; } catch {} }
        if (!abs || !/^(https?:|data:image\/)/.test(abs)) { child.remove(); continue; }
        child.setAttribute('src', abs);
        if (!child.hasAttribute('alt')) child.setAttribute('alt', '');
      }
      walk(child);
    }
  };
  walk(body);
  // tidy: drop empty containers, collapse empty paragraphs
  for (const e of [...body.querySelectorAll('p,div,span,section,figure,li,blockquote,h1,h2,h3,h4,h5,h6')].reverse()){
    if (!e.textContent.trim() && !e.querySelector('img,br,hr,table')) e.remove();
  }
  return body.innerHTML;
}

const countWords = html => (html.replace(/<[^>]+>/g, ' ').match(/[\p{L}\p{N}’'-]+/gu) || []).length;
const meta = (doc, ...names) => {
  for (const n of names){
    const el = doc.querySelector(`meta[property="${n}"],meta[name="${n}"],meta[itemprop="${n}"]`);
    if (el && el.getAttribute('content')) return el.getAttribute('content').trim();
  }
  return null;
};

/* ---------- sources ---------- */
function fromHtml(html, url){
  const dom = new JSDOM(html, {url, virtualConsole:quiet()});
  const doc = dom.window.document;
  unlazyImages(doc);
  const siteName = meta(doc, 'og:site_name', 'application-name') || null;
  const published = meta(doc, 'article:published_time', 'datePublished', 'pubdate', 'date', 'dc.date', 'parsely-pub-date') ||
    (doc.querySelector('time[datetime]') && doc.querySelector('time[datetime]').getAttribute('datetime')) || null;
  const lang = (doc.documentElement.getAttribute('lang') || '').split(/[-_]/)[0] || null;
  const art = new Readability(doc, {charThreshold:300, keepClasses:false}).parse();
  if (!art || !art.content || countWords(art.content) < 40){
    throw new UserError("Couldn't find an article on that page. It may need a login, or be built entirely in JavaScript.");
  }
  let title = (art.title || meta(doc, 'og:title') || '').trim();
  // strip " - Site Name" style suffixes
  if (siteName && title.toLowerCase().endsWith(siteName.toLowerCase())) title = title.slice(0, -siteName.length).replace(/[\s\-|–—:]+$/, '').trim();
  let author = (art.byline || meta(doc, 'author', 'article:author', 'parsely-author') || '').replace(/^by\s+/i, '').trim();
  if (/^https?:/.test(author)) author = '';
  const clean = sanitise(art.content, url);
  // Readability often repeats the headline as the first heading; we add our own title block.
  const tidy = declutter(dropLeadingByline(dropLeadingTitle(clean, title), author));
  const out = tidy.html;
  return {kind:'html', title:title || new URL(url).hostname, author:author || null, siteName:siteName || art.siteName || new URL(url).hostname.replace(/^www\./, ''),
    published:normaliseDate(art.publishedTime || published), lang:art.lang || lang || 'en', sourceUrl:url, html:out, words:countWords(out), tidied:tidy.removed};
}

function dropLeadingTitle(html, title){
  if (!title) return html;
  const dom = new JSDOM(`<body>${html}</body>`, {virtualConsole:quiet()});
  const b = dom.window.document.body;
  const first = b.querySelector('h1,h2');
  const norm = s => s.toLowerCase().replace(/\s+/g, ' ').trim();
  if (first && norm(first.textContent) === norm(title)){
    // only if it's genuinely at the top (no meaningful text before it)
    const range = b.textContent.indexOf(first.textContent);
    if (range >= 0 && b.textContent.slice(0, range).trim().length < 5) first.remove();
  }
  return b.innerHTML;
}

/* Web pages leave behind boxes that make no sense on a Kindle: "Related topics", lists of links, sign-up prompts,
   share buttons, "Advertisement". Remove blocks that are mostly links, or whose text is a known bit of furniture. */
const JUNK = /^(advertisement|advert|sponsored|related( (stories|articles|topics|content|links|reading|internet links))?|more (on this story|from|stories|like this)|read more|see also|you may also like|recommended|most read|top stories|also in|sign up|subscribe|newsletter|follow us|share (this|on)|listen( to)?|watch( now)?|get in touch|comments?|image (source|caption)|skip (advert|to content)|copyright|©)\b/i;
function declutter(html){
  const dom = new JSDOM(`<body>${html}</body>`, {virtualConsole:quiet()});
  const b = dom.window.document.body;
  const text = e => e.textContent.replace(/\s+/g, ' ').trim();
  const linkText = e => [...e.querySelectorAll('a')].reduce((n, a) => n + text(a).length, 0);
  let removed = 0;
  // headings that introduce furniture: drop the heading and the block after it
  for (const h of [...b.querySelectorAll('h2,h3,h4,h5,h6')]){
    const t = text(h);
    if (t.length < 60 && JUNK.test(t)){
      const next = h.nextElementSibling;
      if (next && /^(UL|OL|DIV|SECTION|ASIDE|P)$/.test(next.tagName) && text(next).length < 600 && linkText(next) / Math.max(1, text(next).length) > 0.5) next.remove();
      h.remove(); removed++;
    }
  }
  for (const e of [...b.querySelectorAll('ul,ol,div,section,aside,p,figure,header,footer')].reverse()){
    if (!e.isConnected) continue;
    const t = text(e);
    if (!t){ if (!e.querySelector('img,table,br,hr')) { e.remove(); removed++; } continue; }
    const links = e.querySelectorAll('a').length;
    const density = linkText(e) / t.length;
    const isList = /^(UL|OL)$/.test(e.tagName);
    // lists and boxes that are nearly all links (related stories, tag clouds, share bars)
    if (links >= 2 && density > 0.7 && t.length < 800 && (isList || e.tagName !== 'P' || links >= 3)) { e.remove(); removed++; continue; }
    // short lines that are known furniture
    // (a real sentence ends with a full stop, so "Watch the video below." style lines stay)
    if (t.length < 90 && JUNK.test(t) && !/[.!?]["”’)]?$/.test(t) && !e.querySelector('img')) { e.remove(); removed++; continue; }
    // footers and asides inside the article
    if (/^(ASIDE|FOOTER)$/.test(e.tagName) && t.length < 1500) { e.remove(); removed++; }
  }
  return {html:b.innerHTML, removed};
}

// "By Jane Smith" as the first line duplicates the title block's byline
function dropLeadingByline(html, author){
  const dom = new JSDOM(`<body>${html}</body>`, {virtualConsole:quiet()});
  const b = dom.window.document.body;
  const first = [...b.querySelectorAll('p,div,span')].find(e => { const t = e.textContent.trim(); return t && t.length < 120; });
  if (first){
    const t = first.textContent.trim();
    if (t.length < 120 && /^by\s/i.test(t) && (!author || t.toLowerCase().includes(author.toLowerCase().split(/\s+/)[0]))){
      if (b.textContent.trim().startsWith(t)) { first.remove(); return b.innerHTML; }
    }
  }
  return html;
}

function normaliseDate(d){
  if (!d) return null;
  const t = Date.parse(d);
  return isNaN(t) ? null : new Date(t).toISOString();
}

function fromText(text, title){
  text = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!text) throw new UserError('Paste some text first.');
  // Pasted prose often has one paragraph per line with no blank lines between; treat each line as a paragraph then.
  if (!/\n\s*\n/.test(text)) text = text.replace(/\n/g, '\n\n');
  const html = sanitise(marked.parse(text, {gfm:true, breaks:false}));
  let t = (title || '').trim();
  let body = html;
  if (!t){
    const m = /^\s*#\s+(.+)$/m.exec(text);
    if (m && text.trim().startsWith('#')){ t = m[1].trim(); body = dropLeadingTitle(html, t); }
    else t = text.split('\n').find(l => l.trim()).trim().replace(/^[#>*\-\s]+/, '').slice(0, 80) + (text.length > 80 ? '…' : '');
  }
  return {kind:'html', title:t, author:null, siteName:null, published:null, lang:'en', sourceUrl:null, html:body, words:countWords(body)};
}

const stripExt = n => n.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();

async function fromUpload(name, buf){
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') return {kind:'file', format:'pdf', filename:name, title:stripExt(name), size:buf.length};
  if (ext === 'epub') return {kind:'file', format:'epub', filename:name, title:stripExt(name), size:buf.length};
  if (ext === 'docx'){
    const {value} = await mammoth.convertToHtml({buffer:buf}, {styleMap:["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => p:fresh"]});
    const html = sanitise(value);
    const dom = new JSDOM(`<body>${html}</body>`, {virtualConsole:quiet()});
    const h = dom.window.document.querySelector('h1');
    const title = h && h.textContent.trim() || stripExt(name);
    const body = dropLeadingTitle(html, title);
    return {kind:'html', title, author:null, siteName:null, published:null, lang:'en', sourceUrl:null, html:body, words:countWords(body)};
  }
  if (ext === 'txt' || ext === 'md' || ext === 'markdown'){
    const r = fromText(buf.toString('utf8'), ext === 'txt' ? stripExt(name) : '');
    return r;
  }
  if (ext === 'html' || ext === 'htm'){
    const r = fromHtml(buf.toString('utf8'), 'https://stusend.invalid/' + encodeURIComponent(name));
    r.sourceUrl = null; if (r.siteName === 'stusend.invalid') r.siteName = null;
    return r;
  }
  throw new UserError(`.${ext} files aren't supported. Try PDF, Word (.docx), EPUB, text, Markdown or HTML.`);
}

// When a site refuses us (common for news sites with cloud-server IPs), ask a reader service that loads
// the page in a real browser and hands back its HTML. Only used as a fallback.
async function viaReader(url){
  const {buf} = await fetchUrl('https://r.jina.ai/' + url, {timeoutMs:25000, accept:'text/html',
    headers:{'X-Return-Format':'html', 'X-Timeout':'30'}});
  return fromHtml(buf.toString('utf8'), url);
}

const BLOCKED = new Set([401, 403, 429, 451, 503]);

// Something StuSend couldn't read for itself, but a web scraper might
const offer = e => { e.scrape = true; return e; };
async function fromUrl(url){
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url.trim();
  let got;
  try { got = await fetchUrl(url); }
  catch(e){
    if (!e.status) throw e.unreachable ? offer(e) : e;
    if (!BLOCKED.has(e.status)) throw e.status >= 500 ? offer(e) : e;
    try { const r = await viaReader(url); r.via = 'reader'; return r; } catch { throw offer(e); }
  }
  const {buf, finalUrl, type} = got;
  const path = new URL(finalUrl).pathname.toLowerCase();
  if (type.includes('application/pdf') || path.endsWith('.pdf'))
    return {kind:'file', format:'pdf', filename:decodeURIComponent(path.split('/').pop() || 'document.pdf'), title:stripExt(decodeURIComponent(path.split('/').pop() || 'Document')), size:buf.length, sourceUrl:finalUrl, _buf:buf};
  if (type.includes('epub') || path.endsWith('.epub'))
    return {kind:'file', format:'epub', filename:decodeURIComponent(path.split('/').pop()), title:stripExt(decodeURIComponent(path.split('/').pop())), size:buf.length, sourceUrl:finalUrl, _buf:buf};
  if (path.endsWith('.docx')) { const r = await fromUpload(path.split('/').pop(), buf); r.sourceUrl = finalUrl; return r; }
  if (type && !/html|xml|text\/plain/.test(type)) throw new UserError(`That link is a ${type.split(';')[0]} file, which StuSend can't convert.`);
  if (type.includes('text/plain')){ const r = fromText(buf.toString('utf8')); r.sourceUrl = finalUrl; return r; }
  // respect the page's declared charset where it isn't UTF-8
  let html;
  const cs = (/charset=([\w-]+)/.exec(type) || [])[1];
  try { html = new TextDecoder(cs || 'utf-8').decode(buf); } catch { html = buf.toString('utf8'); }
  if (!cs){ const m = /<meta[^>]+charset=["']?([\w-]+)/i.exec(html.slice(0, 4000)); if (m && !/utf-?8/i.test(m[1])) { try { html = new TextDecoder(m[1]).decode(buf); } catch {} } }
  try { return fromHtml(html, finalUrl); } catch(e){ throw e instanceof UserError ? offer(e) : e; }
}

// What a web scraper brought back (lib/scrape.js) → an article, or null if there isn't one in it.
// It may be the whole page, the scraper's own idea of the article, or both.
function fromScraped({rawHtml, html, markdown, meta, at}, url){
  const m = meta || {}, one = x => String(Array.isArray(x) ? x[0] : x || '').trim();
  try { at = new URL(at || url).href; } catch { at = url; }
  let art = null;
  try { if (rawHtml) art = fromHtml(rawHtml, at); } catch(e){ if (!(e instanceof UserError)) console.error('scraped', e); }
  // the scraper's version is used when StuSend can't find the article, or finds only a scrap of it
  const main = html ? sanitise(html, at) : markdown ? sanitise(marked.parse(markdown, {gfm:true}), at) : '', n = countWords(main);
  if (n >= 40 && (!art || (n > 300 && art.words < n * .3))){
    const head = /^#{1,2}\s+(.+?)\s*#*$/m.exec(markdown || ''), slug = decodeURIComponent(new URL(at).pathname.split('/').filter(Boolean).pop() || '').replace(/\.\w+$/, '').replace(/[-_]+/g, ' ').trim();
    const title = (art && art.title) || one(m.ogTitle) || one(m.title) || (head && head[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').trim()) || (/[a-z]{3}.* /i.test(slug) && slug[0].toUpperCase() + slug.slice(1)) || new URL(at).hostname;
    const tidy = declutter(dropLeadingTitle(main, title));
    art = Object.assign({author:one(m.author) || null, siteName:one(m.ogSiteName) || new URL(at).hostname.replace(/^www\./, ''), published:normaliseDate(one(m.publishedTime) || null), lang:one(m.language).split(/[-_]/)[0] || (detectAll(tidy.html.replace(/<[^>]+>/g, ' ').slice(0, 3000))[0] || {}).lang || 'en'}, art, {kind:'html', title, html:tidy.html, words:countWords(tidy.html), tidied:tidy.removed});
  }
  return art && Object.assign(art, {sourceUrl:at});
}

module.exports = {fromScraped, fromUrl, fromText, fromUpload, fromHtml, fetchUrl, sanitise, declutter, countWords, UserError, UA};
