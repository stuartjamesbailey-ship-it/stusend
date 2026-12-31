/* StuSend: build a small, valid EPUB 3 (with an EPUB 2 NCX for older Kindle software) from cleaned article HTML.
   Pictures are downloaded, converted to JPEG and shrunk to Kindle screen size; any that fail are left out quietly. */
const {JSDOM, VirtualConsole} = require('jsdom');
const JSZip = require('jszip');
const sharp = require('sharp');
const crypto = require('crypto');
const {fetchUrl} = require('./extract');

const MAX_IMAGES = 150, MAX_IMG_BYTES = 8 * 1024 * 1024, MAX_TOTAL = 14 * 1024 * 1024;   // stay under the ~18 MB email limit
const IMG_W = 1264, IMG_H = 1680;

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const CSS = `
body{margin:0 4%;line-height:1.5;text-align:justify;widows:2;orphans:2}
p{margin:0 0 .8em;text-indent:0}
h1,h2,h3,h4{text-align:left;line-height:1.25;page-break-after:avoid;margin:1.2em 0 .5em}
h1{font-size:1.5em}h2{font-size:1.25em}h3{font-size:1.1em}h4{font-size:1em}
.ss-head{margin:0 0 1.6em;text-align:left}
.ss-head h1{font-size:1.6em;margin:0 0 .4em}
.ss-meta{font-size:.85em;color:#555;margin:0 0 .2em;text-indent:0}
.ss-rule{border:0;border-top:1px solid #999;margin:1em 0 1.4em}
img{max-width:100%;height:auto}
figure{margin:1em 0;text-align:center;page-break-inside:avoid}
figure img{display:block;margin:0 auto}
figcaption{font-size:.8em;color:#555;margin-top:.4em;text-align:left}
blockquote{margin:1em 1.5em;font-style:italic}
pre,code{font-family:monospace;font-size:.85em}
pre{white-space:pre-wrap;text-align:left}
table{border-collapse:collapse;margin:1em 0;font-size:.9em}
td,th{border:1px solid #999;padding:.2em .4em;text-align:left}
a{color:inherit}
.ss-foot{font-size:.8em;color:#555;margin-top:2em;text-align:left}
.ss-toc h1{font-size:1.6em;margin:0 0 .3em}
.ss-toc ol{padding-left:1.4em;margin:1em 0}
.ss-toc li{margin:0 0 .9em;text-align:left}
.ss-toc li a{text-decoration:none;font-weight:bold}
.ss-toc .ss-meta{margin-top:.15em}
.ss-toc ol ol{margin:.6em 0 0}
.ss-toc ol ol li{margin:0 0 .6em}
.ss-toc ol ol a{font-weight:normal}
.ss-aside{color:#555;margin-left:1.4em}
.ss-pause{color:#555;font-size:.85em;text-align:center;margin:0 0 .8em}
.ss-part{text-align:center;margin-top:35%}
`.trim();

const quiet = () => { const vc = new VirtualConsole(); vc.on('error', () => {}); return vc; };

async function loadImage(src){
  let buf;
  if (src.startsWith('data:')){
    const m = /^data:image\/[\w.+-]+;base64,(.*)$/s.exec(src);
    if (!m) return null;
    buf = Buffer.from(m[1], 'base64');
  } else {
    ({buf} = await fetchUrl(src, {timeoutMs:12000, maxBytes:MAX_IMG_BYTES, accept:'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8'}));
  }
  const img = sharp(buf, {failOn:'none', animated:false});
  const m = await img.metadata();
  if (!m.width || !m.height) return null;
  if (m.width < 40 && m.height < 40) return null;   // tracking pixels and icons
  return img.rotate().resize({width:IMG_W, height:IMG_H, fit:'inside', withoutEnlargement:true})
    .flatten({background:'#ffffff'}).jpeg({quality:78, mozjpeg:true}).toBuffer();
}

async function mapLimit(items, n, fn){
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({length:Math.min(n, items.length)}, async () => { while (i < items.length){ const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

// Split long documents at their main headings so the Kindle "Go to" menu is useful. Articles stay one chapter.
function splitChapters(body){
  // look through single wrapper elements (<div><article>…) to the real top level
  let root = body;
  while (root.children.length === 1 && /^(div|article|section)$/i.test(root.children[0].tagName) && !(root.textContent.replace(root.children[0].textContent, '').trim())) root = root.children[0];
  if (root !== body) body = root;
  for (const tag of ['h1', 'h2']){
    const top = [...body.children].filter(e => e.tagName.toLowerCase() === tag);
    const need = tag === 'h1' ? 2 : 3;
    if (top.length >= need){
      const chapters = []; let cur = {title:null, nodes:[]};
      for (const n of [...body.childNodes]){
        if (n.nodeType === 1 && n.tagName.toLowerCase() === tag){ if (cur.nodes.some(x => (x.textContent || '').trim() || (x.querySelector && x.querySelector('img')))) chapters.push(cur); cur = {title:n.textContent.trim(), nodes:[n]}; }
        else cur.nodes.push(n);
      }
      chapters.push(cur);
      return chapters.map((c, i) => ({title:c.title || (i === 0 ? 'Start' : `Part ${i + 1}`), nodes:c.nodes}));
    }
  }
  return [{title:null, nodes:[...body.childNodes]}];
}

const fmtDate = iso => { try { return new Date(iso).toLocaleDateString('en-GB', {day:'numeric', month:'long', year:'numeric'}); } catch { return ''; } };
const xhtml = (lang, title, inner, cssHref = '../style.css') => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}">
<head><meta charset="UTF-8"/><title>${esc(title)}</title><link rel="stylesheet" type="text/css" href="${cssHref}"/></head>
<body>
${inner}
</body>
</html>`;

/**
 * Build an EPUB from one or more pages.
 * @param {object} book {title, author, lang, includeImages, contents (add a clickable contents page first), split (split a single page at its headings),
 *                       pages:[{title, author, siteName, published, sourceUrl, html, words, chapter (name of the chapter it's in, if any)}]}
 * @returns {Promise<{buffer:Buffer, images:number, imagesFailed:number, chapters:number}>}
 */
async function buildBook(book){
  const pages = (book.pages || []).filter(p => p && (p.html || '').trim());
  if (!pages.length) throw new Error('Nothing to put in the book.');
  const title = (book.title || pages[0].title || 'Untitled').trim();
  const author = (book.author || 'StuSend').trim();
  const lang = (book.lang || pages[0].lang || 'en').slice(0, 2);
  const uid = 'urn:uuid:' + crypto.randomUUID();
  const dom = new JSDOM(`<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body>${pages.map((p, i) => `<div data-ss-page="${i}">${p.html}</div>`).join('')}</body></html>`, {virtualConsole:quiet()});
  const doc = dom.window.document, body = doc.body;
  const ser = new dom.window.XMLSerializer();

  // pictures, shared across all pages
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', {compression:'STORE'});
  const imgs = [...body.querySelectorAll('img')];
  const manifestImgs = []; let failed = 0, total = 0;
  if (book.includeImages === false) imgs.forEach(im => { const fig = im.closest('figure'); if (fig && fig.querySelectorAll('img').length === 1 && !fig.textContent.trim().length) fig.remove(); else im.remove(); });
  else {
    const cache = new Map();
    const todo = imgs.slice(0, MAX_IMAGES); imgs.slice(MAX_IMAGES).forEach(im => im.remove());
    await mapLimit(todo, 6, async im => {
      const src = im.getAttribute('src');
      try {
        let name = cache.get(src);
        if (!name){
          const jpg = await loadImage(src);
          if (!jpg || total + jpg.length > MAX_TOTAL) throw new Error('skip');
          total += jpg.length;
          name = `images/img${String(manifestImgs.length + 1).padStart(3, '0')}.jpg`;
          manifestImgs.push(name); cache.set(src, name);
          zip.file('OEBPS/' + name, jpg);
        }
        im.setAttribute('src', name);
      } catch { failed++; const fig = im.closest('figure'); if (fig && fig.querySelectorAll('img').length === 1) fig.remove(); else im.remove(); }
    });
  }

  // one or more files per page, each starting with the page's own title block; a named chapter starts with a page of its own
  const files = [], partKey = p => p.chapter ? p.chapterId || p.chapter : null;
  pages.forEach((p, i) => {
    if (p.chapter && (i === 0 || partKey(pages[i - 1]) !== partKey(p))){
      const n = files.length + 1, part = doc.createElement('div'); part.setAttribute('class', 'ss-part');
      part.innerHTML = `<h1>${esc(p.chapter)}</h1>`;
      files.push({id:`c${n}`, href:`text/ch${String(n).padStart(3, '0')}.xhtml`, title:p.chapter, part:partKey(p), nodes:[part]});
    }
    const wrap = body.querySelector(`[data-ss-page="${i}"]`);
    const ptitle = (p.title || `Page ${i + 1}`).trim();
    const metaBits = [p.author && p.siteName && p.author !== p.siteName ? `${p.author} · ${p.siteName}` : (p.author || p.siteName), p.published ? fmtDate(p.published) : null].filter(Boolean);
    const head = doc.createElement('div'); head.setAttribute('class', 'ss-head');
    head.innerHTML = `<h1>${esc(ptitle)}</h1>` + metaBits.map(m => `<p class="ss-meta">${esc(m)}</p>`).join('') + '<hr class="ss-rule"/>';
    const parts = book.split && pages.length === 1 ? splitChapters(wrap) : [{title:null, nodes:[...wrap.childNodes]}];
    parts.forEach((c, k) => {
      const n = files.length + 1;
      files.push({id:`c${n}`, href:`text/ch${String(n).padStart(3, '0')}.xhtml`, title:k === 0 ? ptitle : c.title, page:i, first:k === 0, nodes:k === 0 ? [head, ...c.nodes] : c.nodes});
    });
    if (p.sourceUrl){
      const foot = doc.createElement('p'); foot.setAttribute('class', 'ss-foot');
      foot.innerHTML = `Source: <a href="${esc(p.sourceUrl)}">${esc(p.sourceUrl.replace(/^https?:\/\//, '').slice(0, 90))}</a>`;
      files[files.length - 1].nodes.push(foot);
    }
  });

  for (const f of files){
    const inner = f.nodes.map(n => n.nodeType === 1 ? ser.serializeToString(n).replace(/ xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"/g, '') :
      n.nodeType === 3 ? esc(n.textContent) : '').join('\n').replace(/src="images\//g, 'src="../images/');
    zip.file('OEBPS/' + f.href, xhtml(lang, f.title, inner));
  }

  // chapters with their pages inside them, for the contents page and the Kindle's own menu
  const tree = []; let inPart = null;
  for (const f of files){
    if (f.part){ inPart = {f, kids:[]}; tree.push(inPart); }
    else if (inPart && partKey(pages[f.page]) === inPart.f.part) inPart.kids.push({f, kids:[]});
    else { inPart = null; tree.push({f, kids:[]}); }
  }
  const list = (nodes, li) => nodes.map(n => li(n.f, n.kids.length ? `\n<ol>\n${list(n.kids, li)}\n</ol>` : '')).join('\n');

  // clickable contents page as the first page of a book
  let tocFile = null;
  if (book.contents){
    tocFile = {id:'contents', href:'text/contents.xhtml', title:'Contents'};
    const firsts = nodes => nodes.filter(n => n.f.part || n.f.first).map(n => ({f:n.f, kids:firsts(n.kids)}));
    const items = list(firsts(tree), (f, inner) => {
      const p = f.part ? null : pages[f.page];
      const meta = p ? [p.siteName || p.author, p.words ? `${Math.max(1, Math.round(p.words / 230))} min` : null].filter(Boolean).join(' · ') : '';
      return `<li><a href="${f.href.replace('text/', '')}">${esc(f.title)}</a>${meta ? `<p class="ss-meta">${esc(meta)}</p>` : ''}${inner}</li>`;
    });
    const totalWords = pages.reduce((a, p) => a + (p.words || 0), 0);
    zip.file('OEBPS/' + tocFile.href, xhtml(lang, 'Contents', `<div class="ss-toc"><h1>${esc(title)}</h1>
<p class="ss-meta">${pages.length} page${pages.length > 1 ? 's' : ''}${totalWords ? ` · about ${Math.max(1, Math.round(totalWords / 230))} min reading` : ''} · ${esc(fmtDate(new Date().toISOString()))}</p>
<hr class="ss-rule"/>
<ol>
${items}
</ol></div>`));
  }

  const spine = tocFile ? [tocFile, ...files] : files;
  const navPoints = nodes => nodes.map(({f, kids}) => { const n = spine.indexOf(f) + 1; return `<navPoint id="np${n}" playOrder="${n}"><navLabel><text>${esc(f.title)}</text></navLabel><content src="${f.href}"/>${kids.length ? '\n' + navPoints(kids) + '\n' : ''}</navPoint>`; }).join('\n');
  zip.file('OEBPS/style.css', CSS);
  zip.file('OEBPS/nav.xhtml', `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}">
<head><meta charset="UTF-8"/><title>Contents</title></head>
<body>
<nav epub:type="toc" id="toc"><h1>Contents</h1><ol>
${list([...(tocFile ? [{f:tocFile, kids:[]}] : []), ...tree], (f, inner) => `<li><a href="${f.href}">${esc(f.title)}</a>${inner}</li>`)}
</ol></nav>
<nav epub:type="landmarks" hidden=""><ol>${tocFile ? `<li><a epub:type="toc" href="${tocFile.href}">Contents</a></li>` : ''}<li><a epub:type="bodymatter" href="${files[0].href}">Start</a></li></ol></nav>
</body>
</html>`);
  zip.file('OEBPS/toc.ncx', `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="${uid}"/><meta name="dtb:depth" content="${tree.some(n => n.kids.length) ? 2 : 1}"/><meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>
<docTitle><text>${esc(title)}</text></docTitle>
<navMap>
${navPoints([...(tocFile ? [{f:tocFile, kids:[]}] : []), ...tree])}
</navMap>
</ncx>`);
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const one = pages.length === 1 ? pages[0] : {};
  zip.file('OEBPS/content.opf', `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${lang}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="bookid">${uid}</dc:identifier>
<dc:title>${esc(title)}</dc:title>
<dc:creator>${esc(author)}</dc:creator>
<dc:language>${lang}</dc:language>
${one.siteName ? `<dc:publisher>${esc(one.siteName)}</dc:publisher>` : ''}
${one.published ? `<dc:date>${esc(one.published.slice(0, 10))}</dc:date>` : ''}
${one.sourceUrl ? `<dc:source>${esc(one.sourceUrl)}</dc:source>` : ''}
<meta property="dcterms:modified">${now}</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
<item id="css" href="style.css" media-type="text/css"/>
${spine.map(f => `<item id="${f.id}" href="${f.href}" media-type="application/xhtml+xml"/>`).join('\n')}
${manifestImgs.map((n, i) => `<item id="im${i + 1}" href="${n}" media-type="image/jpeg"/>`).join('\n')}
</manifest>
<spine toc="ncx">
${spine.map(f => `<itemref idref="${f.id}"/>`).join('\n')}
</spine>
<guide>${tocFile ? `<reference type="toc" title="Contents" href="${tocFile.href}"/>` : ''}<reference type="text" title="Start" href="${files[0].href}"/></guide>
</package>`);
  zip.file('META-INF/container.xml', `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);

  const buffer = await zip.generateAsync({type:'nodebuffer', compression:'DEFLATE', compressionOptions:{level:9}, mimeType:'application/epub+zip'});
  return {buffer, images:manifestImgs.length, imagesFailed:failed, chapters:files.length};
}

// A single article/document: one page, split at its main headings if it's long.
const buildEpub = a => buildBook({title:a.title, author:a.author || a.siteName, lang:a.lang, includeImages:a.includeImages, split:true, pages:[a]});

// A filename Kindle and mail servers are both happy with
const safeName = (t, ext) => (String(t || 'Document').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w .-]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Document') + '.' + ext;

module.exports = {buildEpub, buildBook, safeName};
