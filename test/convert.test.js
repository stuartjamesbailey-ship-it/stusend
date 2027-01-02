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

test('Gemini tidy: falls through unknown models, restores pictures, handles limits', async () => {
  const {tidy} = require('../functions/lib/gemini');
  const real = global.fetch;
  const seen = [];
  const words = Array.from({length:40}, (_, i) => 'word' + i).join(' ');
  global.fetch = async (url, opts) => {
    const model = url.split('/models/')[1].split(':')[0]; seen.push(model);
    const sent = JSON.parse(opts.body).contents[0].parts[0].text;
    if (model === 'gemini-flash-lite-latest') return {status:404, json:async () => ({error:{message:'not found'}})};
    assert.ok(sent.includes('src="stusend-img-0"') && !sent.includes('data:image'));
    return {status:200, json:async () => ({candidates:[{content:{parts:[{text:'```html\n<p>' + words + '</p><figure><img src="stusend-img-0"></figure>\n```'}]}}]})};
  };
  try {
    const r = await tidy('AIzaTESTKEY1234567890123', {html:`<p>${words}</p><p>Share this</p><figure><img src="data:image/png;base64,AAAA"></figure>`, title:'T'});
    assert.deepEqual(seen, ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite']);
    assert.ok(r.html.includes('src="data:image/png;base64,AAAA"'));
    assert.ok(!r.html.includes('```') && !r.html.includes('Share this'));
    global.fetch = async () => ({status:429, json:async () => ({error:{details:[{violations:[{quotaId:'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue:'1500'}]}]}})});
    await assert.rejects(tidy('AIzaTESTKEY1234567890123', {html:'<p>x</p>'}), /today's Gemini Flash-Lite allowance \(1,500 a day\).*Nothing has been charged/);
    await assert.rejects(tidy('AIzaTESTKEY1234567890123', {html:'<p>x</p>', feature:{prompt:'Reword it', placement:'replace', model:'flash'}}), /Gemini Flash allowance.*switch this command/);
    global.fetch = async () => ({status:429, json:async () => ({error:{details:[{violations:[{quotaId:'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue:'15'}]}, {retryDelay:'34s'}]}})});
    await assert.rejects(tidy('AIzaTESTKEY1234567890123', {html:'<p>x</p>'}), /Wait 34 seconds/);
    global.fetch = async () => ({status:200, json:async () => ({candidates:[{content:{parts:[{text:'<p>Short and sweet.</p>'}]}}]})});
    const long = '<p>' + 'word '.repeat(100) + '</p>';
    assert.equal((await tidy('AIzaTESTKEY1234567890123', {html:long, feature:{prompt:'Sum it up in three words', placement:'replace'}})).wordsAfter, 3);
    await assert.rejects(tidy('AIzaTESTKEY1234567890123', {html:long}), /almost everything/);
    let used; global.fetch = async url => { used = url; return {status:200, json:async () => ({candidates:[{finishReason:'MAX_TOKENS', content:{parts:[{text:long}]}}]})}; };
    await assert.rejects(tidy('AIzaTESTKEY1234567890123', {html:long, feature:{prompt:'Reword it', placement:'replace', model:'flash'}}), /too long for Gemini to write out/);
    assert.ok(used.includes('/gemini-flash-latest:'));
    global.fetch = async () => ({status:429, json:async () => ({})}); await assert.rejects(tidy('AIzaTESTKEY1234567890123', {html:'<p>x</p>'}), e => /didn't say which limit/.test(e.message) && e.why === 'unclear');      // not taken for the daily one
    await assert.rejects(tidy(null, {html:'<p>x</p>'}), /Gemini API key/);
  } finally { global.fetch = real; }
});

test('languages are spotted without any AI', () => {
  const {detect} = require('../functions/lib/speech');
  const T = {en:['Second thought, a bit longer.', 'Officials in Lyon said two people were injured.', 'How much is it?', 'Order a caffè at the bar and pay before you leave.', 'See you tomorrow!'],
    fr:['Combien ça coûte ?', 'Merci beaucoup.', 'C’est la première fois que je visite Florence.', 'Il pleut depuis hier.'], it:['Quanto costa?', 'Vorrei un caffè.', 'È la prima volta che visito Parigi.', 'Piove da ieri.']};
  for (const l in T) for (const t of T[l]) assert.equal(detect(t, ['en', 'fr', 'it']), l, t);
  assert.equal(detect('Second thought, a bit longer.', ['en', 'fr', 'it', 'es', 'de', 'pt']), 'en');
});
