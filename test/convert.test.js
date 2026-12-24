// Offline checks of the conversion: no network, no Firebase. Run with: node --test test/
const test = require('node:test');
const assert = require('node:assert');
const JSZip = require('../functions/node_modules/jszip');
const X = require('../functions/lib/extract');
const {buildEpub, safeName} = require('../functions/lib/epub');

const para = i => `<p>Paragraph ${i} with <a href="/news/x">a link</a> &amp; enough words for Readability to treat this as a proper article about late trains in the Midlands.</p>`;
const PAGE = `<html lang="en-GB"><head><title>Trains late again - BBC News</title>
<meta property="og:site_name" content="BBC News"><meta property="article:published_time" content="2026-12-05T09:00:00Z"><meta name="author" content="Jane Smith"></head>
<body><nav>Home News Sport Weather</nav><article><h1>Trains late again</h1><p>By Jane Smith</p>${Array.from({length:10}, (_, i) => para(i)).join('')}
<figure><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/pic.jpg"><figcaption>A train</figcaption></figure>
<h2>Next</h2><p>More &mdash; text<br>and a break.</p><script>alert(1)</script></article><footer>© BBC</footer></body></html>`;

test('article extraction', () => {
  const a = X.fromHtml(PAGE, 'https://www.bbc.co.uk/news/articles/abc');
  assert.equal(a.title, 'Trains late again');
  assert.equal(a.author, 'Jane Smith');
  assert.equal(a.siteName, 'BBC News');
  assert.equal(a.published, '2026-12-05T09:00:00.000Z');
  assert.ok(!/<script|<nav|By Jane/.test(a.html));
  assert.ok(a.html.includes('href="https://www.bbc.co.uk/news/x"'));
  assert.ok(a.html.includes('src="https://www.bbc.co.uk/pic.jpg"'), 'lazy image restored and made absolute');
  assert.ok(a.words > 100);
});

test('pasted text and markdown', () => {
  const t = X.fromText('# My notes\n\nFirst.\n\n## One\n\nA *b*.\n\n## Two\n\nC.\n\n## Three\n\nD & <b>e</b>.');
  assert.equal(t.title, 'My notes');
  assert.ok(!t.html.includes('<h1>'));
  const plain = X.fromText('Line one\nLine two');
  assert.equal((plain.html.match(/<p>/g) || []).length, 2);
});

test('EPUB is well-formed and split at headings', async () => {
  const t = X.fromText('# Notes\n\nIntro.\n\n## One\n\nA.\n\n## Two\n\nB.\n\n## Three\n\nC & D.');
  const r = await buildEpub(t);
  assert.equal(r.chapters, 4);
  const z = await JSZip.loadAsync(r.buffer);
  assert.equal(Object.keys(z.files)[0], 'mimetype');
  assert.equal(await z.file('mimetype').async('string'), 'application/epub+zip');
  const opf = await z.file('OEBPS/content.opf').async('string');
  assert.ok(opf.includes('<dc:title>Notes</dc:title>'));
  const ch = await z.file('OEBPS/text/ch004.xhtml').async('string');
  assert.ok(ch.includes('C &amp; D'));
});

test('images are converted to JPEG and failures dropped', async () => {
  const sharp = require('../functions/node_modules/sharp');
  const png = await sharp({create:{width:300, height:200, channels:4, background:{r:200, g:50, b:50, alpha:.5}}}).png().toBuffer();
  const html = `<p>Hi</p><figure><img src="data:image/png;base64,${png.toString('base64')}"><figcaption>ok</figcaption></figure><figure><img src="data:image/png;base64,AAAA"><figcaption>bad</figcaption></figure>`;
  const r = await buildEpub({title:'Pics', html});
  assert.equal(r.images, 1); assert.equal(r.imagesFailed, 1);
  const z = await JSZip.loadAsync(r.buffer);
  assert.ok(z.file('OEBPS/images/img001.jpg'));
  const ch = await z.file('OEBPS/text/ch001.xhtml').async('string');
  assert.ok(!ch.includes('bad'));
  const off = await buildEpub({title:'Pics', html, includeImages:false});
  assert.equal(off.images, 0);
});

test('safe filenames', () => {
  assert.equal(safeName('Café: “quotes” / slashes?', 'epub'), 'Cafe quotes slashes.epub');
});

test('clutter is removed but real text stays', () => {
  const h = '<p>Real paragraph about late trains in the Midlands with plenty of words.</p><h2>Related topics</h2><ul><li><a href="https://x/a">Trains</a></li><li><a href="https://x/b">Rugby</a></li></ul>' +
    '<p>Another paragraph with <a href="https://x">one link</a> which should stay.</p><div><a href="https://x/1">Facebook</a> <a href="https://x/2">X</a> <a href="https://x/3">Email</a></div>' +
    '<p>Advertisement</p><p>Watch the video below.</p><p>Final words.</p>';
  const r = X.declutter(h);
  assert.ok(!/Related|Trains|Facebook|Advertisement/.test(r.html));
  assert.ok(/one link/.test(r.html) && /Watch the video below/.test(r.html) && /Final words/.test(r.html));
  assert.ok(r.removed >= 3);
});

test('book has a clickable contents page first', async () => {
  const {buildBook} = require('../functions/lib/epub');
  const a = X.fromText('# Alpha\n\nOne.'), b = X.fromText('Beta.'); b.title = 'Beta'; b.siteName = 'BBC News';
  const r = await buildBook({title:'My book', contents:true, pages:[a, b]});
  assert.equal(r.chapters, 2);
  const z = await JSZip.loadAsync(r.buffer);
  const opf = await z.file('OEBPS/content.opf').async('string');
  assert.ok(opf.indexOf('idref="contents"') < opf.indexOf('idref="c1"'));
  const toc = await z.file('OEBPS/text/contents.xhtml').async('string');
  assert.ok(toc.includes('<a href="ch001.xhtml">Alpha</a>') && toc.includes('<a href="ch002.xhtml">Beta</a>'));
});
