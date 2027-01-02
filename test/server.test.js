// The server code from end to end, with a pretend database, mail server and Google.
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');
process.env.OWNER_HASH = require('crypto').createHash('sha256').update('me@example.com').digest('hex'); process.env.GCLOUD_PROJECT = 'test';
const F = require('./fake-firestore');
const W = require('./fake-web');
const BQ = require('./fake-bigquery');
const P = require('./fake-prices');
const mail = require('../functions/lib/mail');
const sent = [];
let mailFails = null;
mail.sendToKindle = async (creds, m) => { if (mailFails){ const X = require('../functions/lib/extract'); throw new X.UserError(mailFails); } sent.push(m); };
const TTS = require('../functions/lib/tts');
const wav = sec => { const n = 24000 * sec | 0, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.write('data', 36); b.writeUInt32LE(n * 2, 40); return b; };
const asked = []; let googleFails = false, models = ['gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-3.8-flash', 'gemini-3.8-pro', 'gemini-3.8-flash-preview-12-2026'];
const voicesAre = {now:[{name:'en-GB-Chirp3-HD-Kore', ssmlGender:'FEMALE'}, {name:'en-GB-Studio-B', ssmlGender:'MALE'}, {name:'en-US-Studio-MultiSpeaker', ssmlGender:'MALE'}, {name:'en-GB-News-G', ssmlGender:'MALE'}, {name:'fr-FR-Wavenet-A', ssmlGender:'FEMALE'}]};
TTS.deps.token = async () => 'token';
TTS.deps.fetch = async (url, o) => {
  if (url.startsWith('https://bigquery.googleapis.com/')) return BQ.answer(url, o);
  if (url.startsWith('https://cloudbilling.googleapis.com/')) return P.answer(url);
  if (googleFails) return {ok:false, status:400, json:async () => ({error:{message:'nope'}})};
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) return /^good/.test(o.headers['x-goog-api-key']) ? {ok:true, json:async () => ({models:models.map(m => ({name:'models/' + m, displayName:m.replace(/-/g, ' ').replace('gemini', 'Gemini')}))})} : {ok:false, status:400, json:async () => ({error:{message:'API key not valid'}})};
  if (url.endsWith('/voices')) return {ok:true, json:async () => ({voices:voicesAre.now})};
  const b = JSON.parse(o.body); asked.push(b);
  return {ok:true, json:async () => ({audioContent:wav(b.input.text.length / 15).toString('base64')})};
};
const {stusend:S} = require('../functions/index.js');
const auth = {uid:'u1', token:{email:'me@example.com', email_verified:true}};
const call = (fn, data) => S[fn].run({data, auth});
const books = (action, d) => call('books', Object.assign({action}, d));
const audio = (action, d) => call('audio', Object.assign({action}, d));
const U = 'stusend/data/users/u1';
const page = (title, html, extra) => ({prepared:Object.assign({title, html, lang:'en'}, extra)});
const appCall = (body, key) => new Promise((ok, no) => { let code = 200; const res = {set(){ return res; }, status(c){ code = c; return res; }, json(j){ ok({code, body:JSON.parse(JSON.stringify(j))}); }, on(){}, getHeader(){}, setHeader(){}, send(x){ ok({code, body:x}); }}; Promise.resolve(S.app({method:'POST', body, headers:{}, get:h => h.toLowerCase() === 'authorization' && key ? 'Bearer ' + key : undefined, on(){}}, res)).catch(no); });

test('old history and the Inbox turn into Pages, once', async () => {
  const gz = h => zlib.gzipSync(Buffer.from(h));
  await F.db.doc(U).set({kindleEmail:'k@kindle.com', gmailAddress:'me@gmx.com'});
  await F.db.doc('stusend/secrets/users/u1').set({gmailAppPassword:'x'});
  await F.db.doc(`${U}/books/inbox`).set({title:'Inbox', pageCount:1, words:2, updatedAt:new Date(1000)});
  await F.db.doc(`${U}/books/inbox/pages/old1`).set({title:'Waiting', words:2, order:5, htmlGz:gz('<p>Hello there</p>'), sourceUrl:'https://a/1'});
  await F.db.doc(`${U}/history/h1`).set({title:'Sent one', status:'sent', kept:'article', at:new Date(5000), words:3, htmlGz:gz('<p>One two three</p>'), sourceUrl:'https://a/2'});
  await F.db.doc(`${U}/history/h2`).set({title:'Sent one', status:'sent', kept:'article', at:new Date(4000), words:3, htmlGz:gz('<p>One two three</p>'), sourceUrl:'https://a/2'});
  await F.db.doc(`${U}/history/h3`).set({title:'Broken', status:'failed', at:new Date(3000)});
  await F.db.doc(`${U}/history/h4`).set({title:'Old book', status:'sent', kept:'book', at:new Date(2000)});
  await F.db.doc(`${U}/history/h4/pages/p1`).set({order:0, title:'Bk page', words:1, htmlGz:gz('<p>Hi</p>')});
  const h = await books('home');
  assert.deepEqual(h.pages.map(p => p.title), ['Sent one', 'Waiting']);
  assert.equal(h.pages[0].sentAt, 5000);
  assert.deepEqual(h.books.map(b => [b.title, b.pageCount, b.lastSentAt]), [['Old book', 1, 2000]]);
  const again = await books('home');
  assert.equal(again.pages.length, 2); assert.equal(again.books.length, 1);
  assert.ok(F.store.has(`${U}/history/h1`), 'the old history is left alone');
  await books('delete', {bookId:h.books[0].id});
  assert.equal((await books('home')).books.length, 0);
});

test('sending from the import screen leaves the page in Pages, marked as sent; failures are kept too', async () => {
  const r = await call('send', page('Fresh', '<p>Something new to read</p>', {sourceUrl:'https://a/3'}));
  assert.ok(r.ok && sent.length === 1 && sent[0].to === 'k@kindle.com');
  let p = (await books('home')).pages.find(x => x.title === 'Fresh');
  assert.ok(p.sentAt && !p.sendError);
  await call('send', page('Fresh', '<p>Something new to read, again</p>', {sourceUrl:'https://a/3'}));
  assert.equal((await books('home')).pages.filter(x => x.title === 'Fresh').length, 1, 'sending the same link again updates it');
  mailFails = 'The mail server said no.';
  await assert.rejects(call('send', page('Unlucky', '<p>Words here</p>')), /said no/);
  mailFails = null;
  p = (await books('home')).pages.find(x => x.title === 'Unlucky');
  assert.ok(!p.sentAt && /said no/.test(p.sendError));
  await books('sendPage', {bookId:'inbox', pageId:p.id});
  p = (await books('home')).pages.find(x => x.title === 'Unlucky');
  assert.ok(p.sentAt && !p.sendError);
});

let B, ids;
test('pages leave Pages when they join a book, and come back when they’re removed', async () => {
  const one = await books('addPage', Object.assign({bookId:'inbox'}, page('One', '<p>The first page of the book is here.</p>')));
  const two = await books('addPage', Object.assign({bookId:'inbox'}, page('Two', '<p>Le train part de la gare à neuf heures et demie.</p><p>The train leaves at half past nine.</p>')));
  const three = await books('addPage', Object.assign({bookId:'inbox'}, page('Three', '<p>The last page of them all.</p>')));
  B = await books('create', {title:'Trip', type:'audio'});
  ids = [one.pageId, two.pageId, three.pageId];
  const m = await books('movePages', {bookId:'inbox', pageIds:ids, toBookId:B.id});
  assert.equal(m.book.pageCount, 3);
  assert.ok(!(await books('home')).pages.some(p => ids.includes(p.id)));
  await books('movePages', {bookId:B.id, pageIds:[ids[2]], toBookId:'inbox'});
  const h = await books('home');
  assert.ok(h.pages.some(p => p.id === ids[2]));
  assert.equal(h.books.find(b => b.id === B.id).pageCount, 2);
  await books('movePages', {bookId:'inbox', pageIds:[ids[2]], toBookId:B.id});
});

test('chapters, order, duplicate, and the Kindle version', async () => {
  await books('arrange', {bookId:B.id, chapters:[{id:'c1', title:'Getting there'}, {id:'c2', title:'After'}], pages:[{id:ids[2], chapterId:'c2'}, {id:ids[1], chapterId:'c1'}, {id:ids[0], chapterId:'c1'}]});
  let o = await books('open', {bookId:B.id});
  assert.deepEqual(o.pages.map(p => p.title), ['Two', 'One', 'Three']);
  const copy = await books('duplicate', {bookId:B.id, type:'text'});
  assert.equal(copy.type, 'text'); assert.equal(copy.title, 'Trip (text)'); assert.equal(copy.pageCount, 3); assert.equal(copy.chapters.length, 2);
  await books('set', {bookId:copy.id, contents:true});
  await books('send', {bookId:copy.id});
  const JSZip = require('../functions/node_modules/jszip');
  const z = await JSZip.loadAsync(sent.at(-1).buffer);
  const toc = await z.file('OEBPS/text/contents.xhtml').async('string');
  assert.ok(/Getting there<\/a>\s*<ol>\s*<li><a href="ch002.xhtml">Two/.test(toc), toc);
  await books('set', {bookId:copy.id, contents:false});
  await books('send', {bookId:copy.id});
  assert.equal((await JSZip.loadAsync(sent.at(-1).buffer)).file('OEBPS/text/contents.xhtml'), null);
  await books('delete', {bookId:copy.id});
});

test('deleted pages and books can be restored for a week, then go', async () => {
  await books('deletePage', {bookId:B.id, pageId:ids[0]});
  assert.equal((await books('open', {bookId:B.id})).pages.length, 2);
  let t = await books('trash');
  assert.deepEqual(t.map(x => [x.kind, x.title]).sort(), [['book', 'Old book'], ['book', 'Trip (text)'], ['page', 'One']]);
  const r = await books('restore', {kind:'page', id:ids[0]});
  assert.equal(r.where, '“Trip”');
  assert.deepEqual((await books('open', {bookId:B.id})).pages.map(p => p.title), ['Two', 'One', 'Three'], 'back in its old place');
  const old = t.find(x => x.title === 'Old book');
  await books('restore', {kind:'book', id:old.id});
  assert.ok((await books('home')).books.some(b => b.title === 'Old book' && b.pageCount === 1));
  await books('delete', {bookId:old.id});
  for (const k of [...F.store.keys()]) if (F.store.get(k).deletedAt) F.store.get(k).deletedAt = new F.Timestamp(Date.now() - 8 * 86400e3);
  await books('home');
  assert.equal((await books('trash')).length, 0);
  assert.ok(![...F.store.keys()].some(k => k.includes(old.id)), 'its pages have gone as well');
});

const edit = async (id, change) => { const p = await audio('page', {bookId:B.id, pageId:id}); const boxes = p.boxes.map(b => ({id:b.id, t:b.t, ...b.mark})); return audio('setPage', {bookId:B.id, pageId:id, rev:p.rev, title:p.title, voice:p.voice, lang:p.lang, boxes:change(boxes) || boxes}); };
test('voices pass down, languages are spotted, and choices survive an edit', async () => {
  await books('set', {bookId:B.id, audio:{source:'cloud', voice:'cloud:en-GB-Chirp3-HD-Kore'}});
  let p = await audio('page', {bookId:B.id, pageId:ids[1]});
  assert.deepEqual(p.boxes.map(x => [x.lang, x.voice, x.from]), [['fr', 'cloud:fr-FR-Chirp3-HD-Kore', 'default'], ['en', 'cloud:en-GB-Chirp3-HD-Kore', 'book']]);
  await books('arrange', {bookId:B.id, chapters:[{id:'c1', title:'Getting there', voice:'cloud:en-GB-Chirp3-HD-Puck'}, {id:'c2', title:'After'}], pages:[{id:ids[1], chapterId:'c1'}, {id:ids[0], chapterId:'c1'}, {id:ids[2], chapterId:'c2'}]});
  p = await audio('page', {bookId:B.id, pageId:ids[1]});
  assert.equal(p.boxes[1].from, 'chapter');
  p = await edit(ids[1], b => { Object.assign(b[0], {voice:'cloud:fr-FR-Chirp3-HD-Puck', gap:4}); b[1].skip = true; });
  assert.equal(p.boxes[0].from, 'box'); assert.equal(p.boxes[0].gap, 4); assert.ok(p.boxes[1].skip && p.boxes[1].chars === 0);
  await books('updatePage', {bookId:B.id, pageId:ids[1], html:'<p>A brand new opening line for this page.</p><p>Le train part de la gare à dix heures et demie.</p><p>The train leaves at half past nine.</p>'});
  p = await audio('page', {bookId:B.id, pageId:ids[1]});
  assert.equal(p.boxes[1].voice, 'cloud:fr-FR-Chirp3-HD-Puck'); assert.equal(p.boxes[1].gap, 4); assert.ok(p.boxes[2].skip); assert.ok(!p.boxes[0].skip);
  // switching the book to phone voices ignores the cloud choices without losing them
  await books('set', {bookId:B.id, audio:{source:'phone'}});
  p = await audio('page', {bookId:B.id, pageId:ids[1]});
  assert.ok(p.boxes.every(x => x.voice.startsWith('phone:')));
  await books('set', {bookId:B.id, audio:{source:'mixed'}});
  p = await audio('page', {bookId:B.id, pageId:ids[1]});
  assert.equal(p.boxes[1].voice, 'cloud:fr-FR-Chirp3-HD-Puck'); assert.equal(p.boxes[0].from, 'chapter');
  await books('set', {bookId:B.id, audio:{source:'cloud'}});
  // the male default follows whichever language is being read
  p = await edit(ids[1], b => b.forEach((x, i) => { if (i !== 1) x.voice = 'cloud:@m'; }));
  assert.deepEqual(p.boxes.map(x => x.voice), ['cloud:en-GB-Chirp3-HD-Charon', 'cloud:fr-FR-Chirp3-HD-Puck', 'cloud:en-GB-Chirp3-HD-Charon']);
  await edit(ids[1], b => b.forEach((x, i) => { if (i !== 1) delete x.voice; }));
  // two people changing the same page: the second is told
  await assert.rejects(audio('setPage', {bookId:B.id, pageId:ids[1], rev:'old', boxes:[]}), /somewhere else/);
});

test('boxes can be typed in, added and deleted without harming the page', () => {
  const SP = require('../functions/lib/speech');
  const html = '<h2>Al ristorante</h2><p>Buonasera, avete un <b>tavolo</b> per due? Vorrei <a href="https://x.com">prenotare</a>. Grazie.</p><figure><img src="a.jpg"><figcaption>Il conto</figcaption></figure><ul><li>Uno.</li><li>Due.</li></ul><p>Fine.<br><br>Davvero.</p>';
  const boxes = SP.pageBoxes({html}).boxes, copy = () => boxes.map(({id, t}) => ({id, t}));
  assert.deepEqual(boxes.map(b => b.t), ['Al ristorante', 'Buonasera, avete un tavolo per due?', 'Vorrei prenotare.', 'Grazie.', 'Il conto', 'Uno.', 'Due.', 'Fine.', 'Davvero.']);
  const run = f => { const n = copy(); f(n); const r = SP.saveBoxes({html}, n), again = SP.pageBoxes({html:r.html, boxes:r.boxes}).boxes; assert.deepEqual(again.map(b => b.t), n.filter(b => b.t.trim()).map(b => b.t)); return r.html; };
  assert.equal(run(() => {}), html);
  assert.equal(run(n => { n[1].t = 'Buonasera, avete un tavolo per tre?'; }), html.replace('due?', 'tre?'));
  assert.equal(run(n => { n[2].t = 'Vorrei prenotare subito.'; }), html.replace('</a>.', ' subito</a>.'));
  assert.equal(run(n => n.splice(2, 1)), html.replace(/Vorrei <a.*?<\/a>\. /, ''));
  assert.equal(run(n => n.splice(4, 1)), html.replace('<figcaption>Il conto</figcaption>', ''));
  assert.equal(run(n => n.splice(5, 2)), html.replace('<ul><li>Uno.</li><li>Due.</li></ul>', ''));
  assert.equal(run(n => n.splice(4, 0, {id:'n1', t:'Prego'})), html.replace('Grazie.</p>', 'Grazie.</p><p>Prego</p>'));
  assert.equal(run(n => n.splice(3, 0, {id:'n1', t:'Subito & <presto>'})), html.replace('. Grazie', '. Subito &amp; &lt;presto&gt; Grazie'));
  assert.equal(run(n => n.splice(6, 0, {id:'n1', t:'Uno e mezzo'}, {id:'n2', t:'Quasi due'})), html.replace('<li>Uno.</li>', '<li>Uno.</li><li>Uno e mezzo</li><li>Quasi due</li>'));
  assert.equal(run(n => n.unshift({id:'n1', t:'Prima'})), '<p>Prima</p>' + html);
  assert.equal(run(n => n.splice(8, 0, {id:'n1', t:'Nel mezzo'}, {id:'n2', t:'Ancora'})), html.replace('Fine.<br><br>', 'Fine.<br><br>Nel mezzo<br><br>Ancora<br><br>'));
  run(n => { n.push({id:'n1', t:'In fondo'}, {id:'n2', t:'  '}); n[0].t = 'Al bar'; n.splice(1, 3); });
  // splitting a sentence in two keeps the words where they were
  assert.equal(run(n => { n[1].t = 'Buonasera, avete un'; n.splice(2, 0, {id:'n1', t:'tavolo per due?'}); }).replace(/<\/?b>/g, ''), html.replace(/<\/?b>/g, ''));
  // everything rewritten at random still comes back exactly as typed
  let seed = 7; const rnd = n => (seed = seed * 16807 % 2147483647) % n, W = 'ciao bella strada (uno) "due" l’acqua 3.5 Mr. Rossi perché — sì'.split(' ');
  for (let k = 0; k < 400; k++) run(n => { for (let j = 0; j < 1 + rnd(5); j++){ const i = rnd(n.length + 1), t = Array.from({length:1 + rnd(5)}, () => W[rnd(W.length)]).join(' ').replace(/^[^a-z0-9]+$/i, 'x'); const what = rnd(3); if (what === 0) n.splice(i, 0, {id:'r' + k + j, t}); else if (what === 1 && n.length > 2) n.splice(Math.min(i, n.length - 1), 1); else if (n[i]) n[i].t = t; } });
});

test('sentences are found where a reader would hear them', () => {
  const SP = require('../functions/lib/speech'), cut = t => SP.sentences(t).map(x => t.slice(x.from, x.to));
  assert.deepEqual(cut('Dr. Smith arrived at 3.30 p.m. on Monday. “Ciao!” disse Marco. No. 10 was shut… Really?'), ['Dr. Smith arrived at 3.30 p.m. on Monday.', '“Ciao!” disse Marco.', 'No. 10 was shut…', 'Really?']);
  assert.deepEqual(cut('—Sì. —No. Grazie.\nM. Dupont est là. ¿Qué tal? Bien.'), ['—Sì.', '—No.', 'Grazie.', 'M. Dupont est là.', '¿Qué tal?', 'Bien.']);
});

test('a page nobody has touched is read in whole paragraphs, as it was before boxes', () => {
  const SP = require('../functions/lib/speech'), S0 = SP.audioSettings();
  const html = '<p>First sentence here. Second one follows it. And a third.</p><p>A line<br>and another line</p>';
  const items = SP.buildScript({title:'T', audio:{source:'cloud', titles:false}}, [{id:'a', title:'A', html, lang:'en'}], S0).files[0].items;
  assert.deepEqual(items.map(i => [i.text, i.gap]), [['First sentence here. Second one follows it. And a third.', .6], ['A line\nand another line', 1.5]]);
  const boxes = SP.pageBoxes({html}).boxes.map(({id, t}, i) => ({id, t, ...(i === 1 ? {voice:'cloud:@m'} : {})}));
  const two = SP.buildScript({title:'T', audio:{source:'cloud', titles:false}}, [{id:'a', title:'A', html, lang:'en', boxes}], S0).files[0].items;
  assert.deepEqual(two.map(i => [i.name.slice(-6), i.text, i.gap]), [['D-Kore', 'First sentence here.', .3], ['Charon', 'Second one follows it.', .3], ['D-Kore', 'And a third.', .6], ['D-Kore', 'A line\nand another line', 1.5]]);
});

test('pages and books can be saved to a file and brought back', async () => {
  const o = await books('open', {bookId:B.id}), pages = [];
  for (const p of o.pages) pages.push(await books('exportPage', {bookId:B.id, pageId:p.id}));
  const file = JSON.parse(JSON.stringify({book:o.book, pages}));
  const n = await books('importBook', {book:file.book});
  for (const [i, page] of file.pages.entries()) await books('importPage', {bookId:n.id, page, order:(i + 1) * 1000});
  const back = await books('open', {bookId:n.id});
  assert.deepEqual(back.pages.map(p => [p.title, p.chapterId]), o.pages.map(p => [p.title, p.chapterId])); assert.deepEqual(back.book.chapters, o.book.chapters); assert.deepEqual(back.book.audio, o.book.audio);
  assert.deepEqual((await audio('script', {bookId:n.id})).files[0].items.map(({page, ...i}) => i), (await audio('script', {bookId:B.id})).files[0].items.map(({page, ...i}) => i));
  await books('delete', {bookId:n.id});
});

test('an audio book’s transcript goes to the Kindle, with pauses and unread notes in italics', async () => {
  const before = await audio('script', {bookId:B.id});
  const r = await books('send', {bookId:B.id, transcript:true});
  assert.equal(r.title, 'Trip (transcript)'); assert.equal(sent.at(-1).filename, 'Trip transcript.epub');
  const z = await require('../functions/node_modules/jszip').loadAsync(sent.at(-1).buffer);
  const all = (await Promise.all(z.file(/text\/ch/).map(f => f.async('string')))).join('\n');
  assert.match(all, /<p lang="fr">Le train part de la gare à dix heures et demie\.<\/p>\s*<p class="ss-pause"><em lang="en">Pause: 4 seconds<\/em><\/p>/);
  assert.match(all, /<p lang="en" class="ss-aside"><em>The train leaves at half past nine\.<\/em><\/p>/);
  assert.ok(z.file('OEBPS/text/contents.xhtml') && all.includes('Getting there'));
  const o = await books('open', {bookId:B.id});
  assert.ok(o.book.transcriptAt && !o.book.lastSentAt);
  assert.deepEqual(await audio('script', {bookId:B.id}), before, 'the audio itself is unchanged');
});

test('a cloud book is read, joined and counted; the stop holds, and the override covers one job', async () => {
  const s = await audio('script', {bookId:B.id});
  assert.equal(s.files.length, 1);
  assert.deepEqual(s.files[0].marks.map(m => m.title), ['Getting there: Two', 'Getting there: One', 'After: Three']);
  assert.equal(s.files[0].items[0].text, 'Getting there.');
  const c = await audio('count', {bookId:B.id});
  assert.equal(c.total.cloudChars, s.files[0].items.reduce((a, i) => a + i.text.length, 0)); assert.equal(c.cost.extra, 0);
  const r = await audio('speak', {items:s.files[0].items, title:'A trip'});
  const mp3 = Buffer.from(r.mp3, 'base64');
  assert.equal(mp3.length % 192, 0); assert.equal(r.starts.length, s.files[0].items.length);
  assert.equal(r.ms, mp3.length / 192 * 24);
  let u = await audio('usage');
  assert.equal(u.used.hd, c.total.cloudChars); assert.equal(u.books, c.total.cloudChars); assert.equal(u.samples, 0);
  await audio('speak', {sample:true, items:[{name:'en-GB-Chirp3-HD-Kore', text:'Hello there.'}]});
  const u2 = await audio('usage'); assert.equal(u2.samples, 12); assert.equal(u2.used.hd, u.used.hd + 12); u = u2;
  // what used it, and when
  assert.deepEqual(u.recent.map(x => [x.title, x.n, x.from]), [['A voice sample', 12, 'website'], ['A trip', c.total.cloudChars, 'website']]); assert.ok(Math.abs(u.changed - Date.now()) < 5000);
  await audio('speak', {sample:true, items:[{name:'en-GB-Chirp3-HD-Kore', text:'Hello again.'}]}); u = await audio('usage'); assert.equal(u.recent.length, 2, 'goes close together are one line'); assert.equal(u.recent[0].n, 24);
  assert.equal(u.recent.reduce((a, x) => a + x.n, 0), u.used.hd, 'the list adds up to the count');
  googleFails = true;
  await assert.rejects(audio('speak', {items:s.files[0].items}), /nope/);
  googleFails = false;
  assert.deepEqual(Object.assign(await audio('usage'), {changed:0}), Object.assign(u, {changed:0}), 'nothing is counted when Google refuses');
  const key = [...F.store.keys()].find(k => k.includes('/usage/'));
  F.store.get(key).hd = 1e6 - 10;
  const items = s.files[0].items, n = c.total.cloudChars, voices = {}; for (const i of items) voices[i.name] = (voices[i.name] || 0) + i.text.length;
  await assert.rejects(audio('speak', {items}), /past 95% of this month’s free characters/);
  assert.equal((await audio('usage')).used.hd, 1e6 - 10, 'and nothing was counted');
  // the question to ask first, and then the override
  let q = await audio('quote', {voices}); assert.deepEqual([q.cost.stopped, q.cost.over, q.allow, q.cost.pots.length], [true, n - 10, null, 1]); assert.ok(Math.abs(q.cost.extra - (n - 10) / 1e6 * 30 * .78) < 1e-9);
  assert.deepEqual((await audio('count', {bookId:B.id})).cost, q.cost, 'the book page says the same');
  q = await audio('quote', {voices, allow:true}); assert.ok(q.allow);
  const gone = () => F.store.get(`${U}/allow/${q.allow}`);
  assert.deepEqual(gone().left, {hd:n});
  googleFails = true; await assert.rejects(audio('speak', {items, allow:q.allow}), /nope/); googleFails = false; assert.deepEqual(gone().left, {hd:n}, 'given back when Google refuses');
  assert.ok((await audio('speak', {items:items.slice(0, 2), allow:q.allow, title:'A trip'})).ms > 0); assert.ok((await audio('speak', {items:items.slice(2), allow:q.allow, title:'A trip'})).ms > 0);
  assert.deepEqual(gone().left, {hd:0}); assert.equal((await audio('usage')).recent[0].allowed, true);
  await assert.rejects(audio('speak', {items, allow:q.allow}), /more than the one job you allowed/, 'the next job isn’t covered');
  await assert.rejects(audio('speak', {items, allow:'made-up'}), /past 95%/); await assert.rejects(audio('speak', {items, allow:true}), /past 95%/);
  await audio('made', {bookId:B.id, allow:q.allow}); assert.equal(gone(), undefined, 'and it goes when the job’s done');
  // an old one is no good
  q = await audio('quote', {bookId:B.id, allow:true}); F.store.get(`${U}/allow/${q.allow}`).at -= 8 * 86400e3; await assert.rejects(audio('speak', {items, allow:q.allow}), /past 95%/);
  await audio('quote', {bookId:B.id, allow:true}); assert.equal(gone(), undefined, 'and is cleared away');
  F.store.get(key).hd = 0;
  assert.equal((await audio('quote', {bookId:B.id, allow:true})).allow, null, 'no override is made when it isn’t needed');
  assert.deepEqual((await audio('voices')).map(v => [v.name, v.tier, v.label]), [['en-GB-Chirp3-HD-Kore', 'hd', 'Kore'], ['en-GB-Studio-B', 'studio', 'Studio B'], ['fr-FR-Wavenet-A', 'basic', 'WaveNet A']]);
});

test('each of Google’s four free pots is counted on its own, and warns and stops where Settings says', async () => {
  const key = [...F.store.keys()].find(k => k.includes('/usage/')), say = (name, text) => audio('speak', {items:[{name, text}]}), set = async al => audio('saveSettings', {settings:Object.assign((await audio('settings')).settings, {allowance:al})});
  F.store.set(key, {});
  await say('en-GB-Chirp3-HD-Kore', 'One two'); await say('en-GB-Studio-B', 'One two three'); await say('en-GB-Neural2-A', 'Four'); await say('en-GB-Wavenet-A', 'Five six'); await say('en-GB-Standard-A', 'Seven');
  let u = await audio('usage'); assert.deepEqual(u.used, {hd:7, studio:13, neural:4, basic:13}, 'WaveNet and Standard share one');
  assert.deepEqual(Object.values(u.pots).map(p => [p.free, p.usd, p.state]), [[1e6, 30, null], [1e6, 160, null], [1e6, 16, null], [4e6, 4, null]]);
  // its own limits, prices and percentages; a gap left empty goes back to the usual
  const r = await set({pots:{hd:{free:1000, usd:10}, studio:{free:'', usd:'nonsense'}, neural:{free:100, usd:16}, basic:{free:-5, usd:4}}, rate:.5, warn:50, stop:90, checked:5});
  assert.deepEqual(r.settings.allowance, {pots:{hd:{free:1000, usd:10}, studio:{free:1e6, usd:160}, neural:{free:100, usd:16}, basic:{free:0, usd:4}}, rate:.5, warn:50, stop:90, checked:5});
  assert.deepEqual((await F.db.doc(U).get()).data().audio.allowance, r.settings.allowance, 'kept in Firebase');
  F.store.set(key, {hd:499, studio:13, neural:90, basic:13}); u = (await books('home')).usage; assert.deepEqual(Object.values(u.pots).map(p => p.state), [null, null, 'stop', 'stop']); assert.equal(u.spent, 13 / 1e6 * 4 * .5);
  F.store.get(key).hd = 500; assert.equal((await audio('usage')).pots.hd.state, 'warn');
  await say('en-GB-Chirp3-HD-Kore', 'x'.repeat(400)); await assert.rejects(say('en-GB-Chirp3-HD-Kore', 'x'), /Natural voices past 90%/); await assert.rejects(say('en-GB-Neural2-A', 'x'), /Neural voices past 90%/);
  await say('en-GB-Studio-B', 'One pot being full doesn’t stop another');
  // free, but past the stop: still asks, and costs nothing. Then past the free limit as well
  let q = await audio('quote', {voices:{'en-GB-Chirp3-HD-Kore':50, 'en-GB-Chirp3-HD-Puck':50, 'en-GB-Studio-B':5}}); assert.deepEqual([q.cost.stopped, q.cost.over, q.cost.extra], [true, 0, 0]); assert.deepEqual(q.cost.pots.map(p => [p.key, p.add, p.pc, p.stop]), [['hd', 100, 100, true], ['studio', 5, q.cost.pots[1].pc, false]]);
  q = await audio('quote', {voices:{'en-GB-Chirp3-HD-Kore':200}}); assert.equal(q.cost.over, 100); assert.ok(Math.abs(q.cost.extra - 100 / 1e6 * 10 * .5) < 1e-12);
  // saving something else from a page that doesn't know about the allowance leaves it alone
  const S0 = (await audio('settings')).settings; delete S0.allowance; assert.equal((await audio('saveSettings', {settings:S0})).settings.allowance.stop, 90);
  await set({}); assert.deepEqual([(await audio('settings')).settings.allowance.warn, (await audio('settings')).settings.allowance.stop], [80, 95]); F.store.set(key, {});
});

test('the free limits and prices come from Google’s price list', async () => {
  let r = await audio('prices'); assert.deepEqual(r.pots, {hd:{free:1e6, usd:30}, studio:{free:1e6, usd:160}, neural:{free:1e6, usd:16}, basic:{free:4e6, usd:4}}); assert.equal(r.rate, .7825); assert.deepEqual(r.missing, []); assert.ok(Date.now() - r.checked < 5000); assert.deepEqual(P.asked.sort(), ['GBP', 'USD']);
  const was = P.skus; P.skus = Object.assign({}, was, {'F977-2280-6F1B':['x', 5e5, 32.5]}); delete P.skus['84AB-48C0-F9C3']; r = await audio('prices'); assert.deepEqual(r.pots.hd, {free:5e5, usd:32.5}); assert.deepEqual(r.missing, ['Studio voices']); assert.equal(r.pots.studio, undefined);
  P.skus = {}; await assert.rejects(audio('prices'), /has changed/); P.skus = was;
  const err = console.error; console.error = () => {};
  P.state = 'down'; await assert.rejects(audio('prices'), /couldn’t be read/); P.state = 'off'; await assert.rejects(audio('prices'), e => /isn’t switched on/.test(e.message) && /cloudbilling/.test(e.details.enable)); P.state = 'ok'; console.error = err;
});

test('the appearance is kept in Firebase, without disturbing the other settings', async () => {
  const was = await call('getSettings', {}); assert.equal(was.look, null);
  await call('saveSettings', {look:'dark'}); assert.deepEqual(await call('getSettings', {}), Object.assign({}, was, {look:'dark'})); await assert.rejects(call('saveSettings', {look:'pink'}), /light, dark/);
});

test('Google’s own figures: cost by way of StuSchedule, characters from the billing export', async () => {
  const GF = require('../functions/lib/google-figures'), at = Date.parse('2027-01-01T10:36:00Z'), G = 'users/u1/stuschedule/';
  let g = await audio('google'); assert.deepEqual(g, {cost:null, characters:{state:'off'}});
  await F.db.doc(G + 'settings').set({billing:{on:1, limit:7.5}}); g = await audio('google'); assert.equal(g.cost.cost, null); assert.equal(g.cost.limit, 7.5); assert.equal(g.cost.on, true);
  await F.db.doc(G + 'billing').set({last:{at:Date.parse('2026-12-31T22:00:00Z'), cost:.12, limit:5, currency:'GBP', since:'2026-12-01T08:00:00Z', action:'none'}});
  const before = JSON.stringify([F.store.get(G + 'billing'), F.store.get(G + 'settings')]);
  g = await audio('google'); assert.deepEqual([g.cost.cost, g.cost.month, g.cost.currency, g.cost.limit, g.cost.off], [.12, '2026-12', 'GBP', 7.5, false], 'the limit as it is now, and the month the figure is for');
  await F.db.doc(G + 'settings').set({}); assert.deepEqual((c => [c.limit, c.on])(await GF.cost(F.db, 'u1')), [5, true], 'the guard’s own defaults');
  await F.db.doc(G + 'settings').set({billing:{on:0, limit:7.5}}); assert.equal((await GF.cost(F.db, 'u1')).on, false); await F.db.doc(G + 'settings').set({billing:{on:1, limit:7.5}});
  assert.equal(JSON.stringify([F.store.get(G + 'billing'), F.store.get(G + 'settings')]), before, 'StuSchedule’s data is only read');
  BQ.state = 'waiting'; assert.deepEqual(await GF.characters(at), {state:'waiting'});
  BQ.state = 'broken'; const err = console.error; console.error = () => {}; assert.deepEqual(await GF.characters(at), {state:'error', message:'Backend error'}); console.error = err;
  BQ.state = 'ok'; assert.deepEqual(await GF.characters(at), {state:'waiting'}, 'a table with nothing in it yet');
  BQ.upto = at - 7200e3; BQ.rows = [['2027-01-01', 'F977-2280-6F1B', 'Count of characters for Chirp3-HD voices', 'count', '77.0', '0.0'], ['2026-12-31', 'F977-2280-6F1B', 'Count of characters for Chirp3-HD voices', 'count', '1.1288E4', '0.2'], ['2026-12-31', 'FEBD-04B6-769B', 'Count of characters for using wavenet voices', 'count', '40.0', '0.0'], ['2026-12-31', 'XXXX', 'Something new', 'count', '1', '0'], ['2026-12-30', 'F977-2280-6F1B', 'Count of characters for Chirp3-HD voices', 'count', '12.0', '0.0']];
  BQ.asked.length = 0; const r = await GF.characters(at);
  assert.equal(r.state, 'ok'); assert.deepEqual(r.months.map(m => [m.month, m.n]), [['2027-01', 77], ['2026-12', 11341]]);
  assert.deepEqual(r.months[1].kinds.map(k => [k.name, k.n]), [['Natural voices (Chirp 3 HD)', 11300], ['Neural voices (Neural2)', 40], ['Something new', 1]]); assert.deepEqual(r.months[1].days, [{day:'2026-12-31', n:11329}, {day:'2026-12-30', n:12}]);
  const q = BQ.asked.filter(a => a.body); assert.ok(q.every(a => a.body.location === 'EU' && a.body.maximumBytesBilled && a.body.queryParameters[1].parameterValue.value === '2026-12-01' && a.body.query.includes('.billing_export.gcp_billing_export_v1_0A1B2C_3D4E5F_A6B7C8`')));
  BQ.asked.length = 0; await GF.characters(at + 60e3); assert.equal(BQ.asked.length, 0, 'not asked again straight away'); await GF.characters(at + 30 * 60e3); assert.ok(BQ.asked.length);
  GF.forget(); BQ.state = 'off';
});

test('the Android app pairs, collects jobs and reports back', async () => {
  let r = await appCall({action:'jobs'}, 'nonsense');
  assert.equal(r.code, 401);
  const {code} = await audio('pair');
  r = await appCall({action:'pair', code:code.toLowerCase(), device:'Pixel 10'});
  assert.equal(r.code, 200); const key = r.body.key;
  assert.equal((await appCall({action:'pair', code})).code, 403, 'a code works once');
  r = await appCall({action:'hello', version:'1.0', device:'Pixel 10', voices:[{name:'en-gb-x-rjs-local', locale:'en-GB', quality:400}, {name:'fr-fr-x-frd-local', locale:'fr-FR'}, {name:'xx-local', locale:'xx-XX'}]}, key);
  const st = await audio('settings');
  assert.equal(st.phoneVoices.length, 2); assert.equal(st.app.device, 'Pixel 10');
  // Quick audio: English pages queue; others are offered an audio book instead
  const en = await books('addPage', Object.assign({bookId:'inbox'}, page('Quick one', '<p>This is an ordinary English page about the weather and the trains.</p><figure><figcaption>A picture of a train at the station</figcaption></figure>')));
  const it = await books('addPage', Object.assign({bookId:'inbox'}, page('Italiano', '<p>Il treno parte dalla stazione alle nove e mezza e arriva prima di pranzo.</p>')));
  assert.equal((await audio('queue', {kind:'quick', pageId:it.pageId})).language, 'Italian');
  await audio('queue', {kind:'quick', pageId:en.pageId}); await audio('queue', {kind:'quick', pageId:en.pageId});
  await books('set', {bookId:B.id, audio:{source:'mixed', voice:null}});
  await audio('queue', {kind:'book', bookId:B.id});
  r = await appCall({action:'jobs'}, key);
  assert.deepEqual(r.body.jobs.map(j => j.kind).sort(), ['book', 'quick'], 'asking twice queues it once');
  const q = r.body.jobs.find(j => j.kind === 'quick');
  const s = (await appCall({action:'script', id:q.id}, key)).body;
  assert.deepEqual(s.files[0].items.map(i => i.text), ['Quick one.', 'This is an ordinary English page about the weather and the trains.'], 'the caption is left out');
  assert.ok(s.files[0].items.every(i => i.engine === 'phone' && i.locale === 'en-GB'));
  const bj = r.body.jobs.find(j => j.kind === 'book');
  const bs = (await appCall({action:'script', id:bj.id}, key)).body;
  const cloud = bs.files[0].items.filter(i => i.engine === 'cloud');
  assert.ok(cloud.length && bs.files[0].items.some(i => i.engine === 'phone'));
  assert.ok((await appCall({action:'speak', id:bj.id, items:cloud}, key)).body.ms > 0);
  // past the stop, the phone is told to ask on the website; a job that's been allowed goes through
  const uk = [...F.store.keys()].find(k => k.includes('/usage/')); F.store.set(uk, {hd:999990});
  r = await appCall({action:'speak', id:bj.id, items:cloud}, key); assert.equal(r.code, 422); assert.match(r.body.error, /on the website/);
  const al = await audio('quote', {bookId:B.id, allow:true}); assert.ok(al.allow); const again = (await audio('queue', {kind:'book', bookId:B.id, allow:al.allow})).job;
  assert.ok((await appCall({action:'speak', id:again.id, items:cloud}, key)).body.ms > 0); await appCall({action:'status', id:again.id, status:'done'}, key); assert.ok(!F.store.has(`${U}/allow/${al.allow}`)); F.store.set(uk, {});
  // the app's own setting is kept, and comes back after it's been disconnected
  assert.deepEqual((await appCall({action:'hello'}, key)).body.settings, {}); assert.deepEqual((await appCall({action:'settings', settings:{auto:false}}, key)).body.settings, {auto:false});
  await appCall({action:'status', id:q.id, status:'done'}, key);
  const h = await books('home');
  assert.ok(h.pages.find(p => p.id === en.pageId).madeAt); assert.equal(h.jobs.find(j => j.id === q.id).status, 'done');
  await audio('unpair');
  assert.equal((await appCall({action:'jobs'}, key)).code, 401);
  const k2 = (await appCall({action:'pair', code:(await audio('pair')).code}, null)).body.key; assert.deepEqual((await appCall({action:'hello'}, k2)).body.settings, {auto:false}); await audio('unpair');
});

test('other people are kept out', async () => {
  await assert.rejects(S.books.run({data:{action:'home'}, auth:{uid:'x', token:{email:'someone@else.com', email_verified:true}}}), /can’t use this/);
  await assert.rejects(S.audio.run({data:{action:'settings'}}), /Sign in/);
});

const BLOCKED = 'https://blocked.example.com/the-lighthouse-keepers';
const refused = async (promise, re, scrape = false) => { let e; try { await promise; } catch(x){ e = x; } assert.ok(e, 'should have failed'); assert.match(e.message, re); assert.equal(!!(e.details && e.details.scrape), scrape, e.message); return e.message; };
const scrapes = () => W.asked.filter(x => !x.name.endsWith('-left')).map(x => x.name);
const keys = async rows => { const r = await call('saveSettings', {scrapers:rows}); W.asked.length = 0; return r; };

test('a page StuSend can’t read is offered to the web scrapers, which are only used when asked', async () => {
  await refused(call('prepare', {url:BLOCKED}), /./, true);
  await refused(books('addPage', {bookId:'inbox', url:BLOCKED}), /./, true);
  await refused(call('send', {url:BLOCKED}), /./, true);
  await refused(call('prepare', {url:'https://empty.example.com/'}), /find an article/, true);
  await refused(call('prepare', {url:'https://gone.example.com/'}), /./);
  await refused(call('prepare', {url:BLOCKED, scrape:true}), /key in Settings/);
  W.reader = true; assert.equal((await call('prepare', {url:BLOCKED})).via, 'reader'); W.reader = false;
  assert.equal(W.asked.length, 0, 'never used without being asked');
  await keys([{provider:'firecrawl', key:'fc-good-0001'}]);
  const a = await call('prepare', {url:BLOCKED, scrape:true});
  assert.deepEqual([a.title, a.author, a.siteName, a.via, a.scraper, a.nextScraper, a.sourceUrl], ['The lighthouse keepers', 'Ann Other', 'The Gazette', 'scraper', 'Firecrawl', null, BLOCKED]);
  assert.ok(a.words > 150 && !/Home News Sport|Cookies/.test(a.html), 'the article, without the menus around it');
  assert.deepEqual(scrapes(), ['firecrawl']); assert.equal(W.asked[0].url, BLOCKED);
  assert.ok((await books('addPage', {bookId:'inbox', url:BLOCKED, scrape:true})).pageId);
  assert.ok((await books('home')).pages.some(p => p.title === 'The lighthouse keepers' && p.sourceUrl === BLOCKED));
  // Firecrawl's own version, when StuSend can't find the article in the page
  const long = Array.from({length:12}, (_, i) => `Sentence ${i} from the version that Firecrawl tidied up for us.`).join('\n\n');
  W.says.firecrawl = () => W.answer(200, {success:true, data:{rawHtml:'<html><body><div>x</div></body></html>', markdown:'# Tidied\n\n' + long + '\n\n<script>alert(1)</script>', metadata:{title:'Tidied', author:['Bea', 'Cy'], url:BLOCKED, statusCode:200}}});
  const m = await call('prepare', {url:BLOCKED, scrape:true}); assert.deepEqual([m.title, m.author, m.siteName], ['Tidied', 'Bea', 'blocked.example.com']); assert.ok(m.words > 100 && !/<script|<h1/.test(m.html));
  W.says = {};
});

test('web scrapers’ keys: checked, kept in order, and never sent back', async () => {
  let r = await keys([{provider:'firecrawl', key:' fc-good-0001 '}, {provider:'scrapingant', key:'antgood0002'}, {provider:'tavily', key:'tvly-wrong-one'}, {provider:'nonsense', key:'whatever123'}, {provider:'scrapedo', key:'short'}, {provider:'scrapedo', key:'wrong-scrapedo-key'}, {provider:'firecrawl', key:'fc-good-0001'}]);
  assert.deepEqual(r.scrapers.map(k => [k.provider, k.end]), [['firecrawl', '0001'], ['scrapingant', '0002']], 'only the ones that work, once each');
  assert.equal(r.problems.length, 3); assert.ok(r.problems.includes('Scrape.do: it didn’t accept the key.')); assert.ok(r.problems.some(p => /Tavily: it didn’t accept the key/.test(p)) && r.problems.some(p => /Scrape\.do: that doesn’t look like a key/.test(p)));
  let st = await call('getSettings', {}); assert.deepEqual(st.scrapers, r.scrapers); assert.ok(!/good/.test(JSON.stringify(st)), 'no keys in what the page gets');
  assert.deepEqual((await call('test', {scrapers:true})).map(x => [x.left, x.plan]), [[1000, 1000], [9990, 10000]]);
  // swapped round, with a bad replacement for one and a new one added
  const [f, a] = r.scrapers;
  r = await keys([a, Object.assign({}, f, {key:'fc-bad-key-99'}), {provider:'firecrawl', key:'fc-good-0003'}, {id:'made-up', provider:'tavily'}]);
  assert.deepEqual(r.scrapers.map(k => k.end), ['0002', '0001', '0003']); assert.equal(r.problems.length, 1); assert.equal(r.scrapers[0].id, a.id);
  assert.ok((await F.db.doc('stusend/secrets/users/u1').get()).data().gmailAppPassword, 'the other secrets stay');
  await call('saveSettings', {kindleEmail:'k@kindle.com', gmailAddress:'me@gmx.com'}); assert.equal((await call('getSettings', {})).scrapers.length, 3, 'and saving the rest leaves them alone');
  // a service that's down doesn't lose the key
  W.says['scraperapi-left'] = () => W.answer(503, 'down'); r = await keys([{provider:'scraperapi', key:'apigood0004'}]); assert.equal(r.scrapers.length, 1); assert.match((await call('test', {scrapers:true}))[0].error, /ScraperAPI: error 503/); W.says = {};
  assert.deepEqual((await keys([])).scrapers, []);
});

test('when one web scraper can’t do it, the next one’s tried', async () => {
  const go = scrape => { W.asked.length = 0; return call('prepare', {url:BLOCKED, scrape:scrape || true}); };
  const {scrapers:K} = await keys([{provider:'firecrawl', key:'fc-good-0001'}, {provider:'firecrawl', key:'fc-good-0002'}, {provider:'scrapingant', key:'antgood0003'}, {provider:'tavily', key:'tvly-good-04'}]);
  let a = await go(); assert.equal(a.scraper, 'Firecrawl'); assert.deepEqual(a.nextScraper, {id:K[2].id, name:'ScrapingAnt'}, 'a different service, not the other key');
  a = await go(K[2].id); assert.equal(a.scraper, 'ScrapingAnt'); assert.deepEqual(scrapes(), ['scrapingant']); assert.equal(a.nextScraper.name, 'Tavily');
  // the first key's run out: the second one for the same service is used
  W.says.firecrawl = key => key.endsWith('1') ? W.answer(402, {success:false, error:'Payment required'}) : null;
  a = await go(); assert.equal(a.scraper, 'Firecrawl'); assert.deepEqual(W.asked.map(x => x.key), ['fc-good-0001', 'fc-good-0002']);
  // the site turned Firecrawl away: no point in asking it again with another key
  W.says.firecrawl = () => W.answer(200, {success:true, data:{rawHtml:'Denied', metadata:{statusCode:403}}});
  a = await go(); assert.equal(a.scraper, 'ScrapingAnt'); assert.deepEqual(scrapes(), ['firecrawl', 'scrapingant']);
  // ScrapingAnt tries harder once it's been spotted
  W.says.scrapingant = (key, x) => x.q.proxy_type === 'residential' ? null : W.answer(423, {detail:'Our browser was detected by target site'});
  a = await go(); assert.equal(a.scraper, 'ScrapingAnt'); assert.deepEqual(scrapes(), ['firecrawl', 'scrapingant', 'scrapingant']);
  // a page with nothing in it counts as a miss
  W.says.scrapingant = () => W.answer(200, '<p>Log in to read on</p>');
  a = await go(); assert.deepEqual([a.scraper, a.title, a.lang, a.nextScraper], ['Tavily', 'I guardiani del faro', 'it', null]); assert.ok(!/<h1/.test(a.html));
  W.says.tavily = () => W.answer(432, {detail:{error:'This request exceeds your plan’s set usage limit.'}});
  const m = await refused(go(), /^None of your web scrapers could get it\. /);
  assert.match(m, /Firecrawl \(…0001\): the site turned it away\. ScrapingAnt: it couldn’t find an article there\. Tavily: its allowance is used up\. Open the page yourself/); assert.ok(!/good/.test(m));
  W.says = {};
  // Scrape.do and ScraperAPI start with the cheapest way of asking
  await keys([{provider:'scrapedo', key:'dogood0005'}, {provider:'scraperapi', key:'apigood0006'}]);
  assert.equal((await go()).scraper, 'Scrape.do'); assert.equal(W.asked[0].q.super, undefined);
  W.says.scrapedo = (key, x) => x.q.render ? null : W.answer(502, {Message:['failed']}); await go(); assert.deepEqual(W.asked.map(x => [x.q.super, x.q.render]), [[undefined, undefined], ['true', undefined], ['true', 'true']]);
  W.says.scrapedo = () => W.answer(401, {}); W.says.scraperapi = () => W.answer(403, 'used up'); assert.match(await refused(go(), /./), /Scrape\.do: its allowance is used up\. ScraperAPI: its allowance is used up/);
  await keys([K[0], {provider:'firecrawl', key:'fc-good-0001'}]);
  for (const [code, re] of [[402, /web scraper couldn’t get it either\. Firecrawl: its allowance is used up/], [429, /busy/], [408, /too long/], [500, /Firecrawl: Something odd/]]){ W.says.firecrawl = () => W.answer(code, {success:false, error:'Something odd'}); await refused(go(), re); }
  W.says = {}; await keys([]);
});

test('what the old bookmarklets left behind is cleared away, but not the Android app’s key', async () => {
  const k = id => `stusend/keys/items/${id}`;
  await F.db.doc(k('bm')).set({uid:'u1', email:'me@example.com'}); await F.db.doc(k('phone')).set({uid:'u1', email:'me@example.com', kind:'app'}); await F.db.doc(k('other')).set({uid:'u2'});
  await F.db.doc('stusend/captures/items/c1').set({at:1}); await F.db.doc('stusend/secrets/users/u1').set({bmKey:'zzz'}, {merge:true}); await F.db.doc(U).set({noBookmarklets:false}, {merge:true});
  await books('home');
  assert.deepEqual([k('bm'), k('phone'), k('other'), 'stusend/captures/items/c1'].map(x => F.store.has(x)), [false, true, true, false]);
  const sec = (await F.db.doc('stusend/secrets/users/u1').get()).data(); assert.equal(sec.bmKey, undefined); assert.ok(sec.gmailAppPassword, 'the other secrets stay');
  assert.equal(S.capture, undefined); assert.equal(S.bookmarkletKey, undefined);
});

test('voices, names and gaps chosen before boxes existed carry over', () => {
  const SP = require('../functions/lib/speech');
  const s = SP.audioSettings({v:2, languages:[{code:'en', locale:'en-GB', speed:1, phone:'phone:en-gb-x-rjs-local', cloud:'cloud:en-GB-Chirp3-HD-Charon'}, {code:'it', locale:'it-IT', speed:.9, phone:null, cloud:'cloud:it-IT-Chirp3-HD-Leda'}], starred:['cloud:it-IT-Chirp3-HD-Puck'], names:[{v:'cloud:it-IT-Chirp3-HD-Puck', name:'Marco'}], limit:5});
  assert.deepEqual(s.languages.map(l => [l.code, l.main, l.phoneF, l.hdF, l.hdM, l.speed]), [['en', 'm', 'phone:en-gb-x-rjs-local', null, 'cloud:en-GB-Chirp3-HD-Charon', 1], ['it', 'f', null, 'cloud:it-IT-Chirp3-HD-Leda', null, .9]]);
  assert.deepEqual(s.notes, [{v:'cloud:it-IT-Chirp3-HD-Puck', note:'Marco'}]); assert.equal(s.names, undefined); assert.equal(s.limit, undefined); assert.equal(s.allowance.stop, 95);
  const html = '<p>Buonasera a tutti. Come state?</p><p>A note for me.</p><p>Fine della lezione.</p>', h = SP.paragraphs(html).map(p => p.h);
  const b = SP.pageBoxes({html, audio:{marks:[{i:0, h:h[0], voice:'cloud:it-IT-Chirp3-HD-Puck', gap:4}, {i:1, h:h[1], skip:true}]}}).boxes;
  assert.deepEqual(b.map(x => [x.t, x.voice || null, x.gap ?? null, !!x.skip]), [['Buonasera a tutti.', 'cloud:it-IT-Chirp3-HD-Puck', null, false], ['Come state?', 'cloud:it-IT-Chirp3-HD-Puck', 4, false], ['A note for me.', null, null, true], ['Fine della lezione.', null, null, false]]);
});

test('the five types of voice: each language has its own defaults of every type', () => {
  const SP = require('../functions/lib/speech');
  // the one cloud default of each sex there used to be goes with the type it belongs to, and nothing starts off hidden any more
  let s = SP.audioSettings({v:3, languages:[{code:'en', locale:'en-GB', speed:1, main:'f', cloudF:'cloud:en-GB-Neural2-C', cloudM:'cloud:en-GB-Chirp3-HD-Puck', phoneF:'phone:x'}], shown:['cloud:en-GB-Studio-B'], hidden:['cloud:en-GB-Chirp3-HD-Leda']});
  const en = s.languages[0]; assert.deepEqual([s.type, en.neuralF, en.neuralM, en.hdF, en.hdM, en.phoneF, 'cloudF' in en, 'shown' in s, s.hidden.length], ['hd', 'cloud:en-GB-Neural2-C', null, null, 'cloud:en-GB-Chirp3-HD-Puck', 'phone:x', false, false, 1]);
  const V = (name, gender) => ({name, gender, locale:name.slice(0, 5), tier:SP.cloudTier(name)});
  const cloudVoices = [V('en-GB-Neural2-A', 'female'), V('en-GB-Neural2-B', 'male'), V('en-GB-Standard-A', 'female'), V('en-GB-Wavenet-F', 'female'), V('en-GB-Wavenet-B', 'male'), V('es-ES-Studio-F', 'male'), V('it-IT-Neural2-E', 'female')];
  const who = (voice, lang, over = {}) => SP.resolve({source:'mixed', levels:[['book', voice]], mark:null, lang, settings:Object.assign({}, s, over), phoneVoices:[], cloudVoices}).voice;
  s = SP.audioSettings({v:4, languages:[{code:'en', locale:'en-GB', main:'m', neuralF:'cloud:en-GB-Neural2-C'}, {code:'it', locale:'it-IT'}, {code:'es', locale:'es-ES'}]});
  assert.equal(who('cloud:@f.neural', 'en'), 'cloud:en-GB-Neural2-C', 'the one chosen in Settings'); assert.equal(who('cloud:@m.neural', 'en'), 'cloud:en-GB-Neural2-B', 'otherwise Google’s first');
  assert.equal(who('cloud:@u.neural', 'en'), 'cloud:en-GB-Neural2-B', 'whichever the language usually uses'); assert.equal(who('cloud:@u.neural', 'it'), 'cloud:it-IT-Neural2-E');
  assert.equal(who('cloud:@f.basic', 'en'), 'cloud:en-GB-Wavenet-F', 'WaveNet before Standard'); assert.equal(who('cloud:@f.studio', 'es'), 'cloud:es-ES-Studio-F', 'the only one there is');
  assert.equal(who('cloud:@m.studio', 'it'), 'cloud:it-IT-Chirp3-HD-Charon', 'no such type in Italian, so a natural one'); assert.equal(who('cloud:@m', 'en'), 'cloud:en-GB-Chirp3-HD-Charon'); assert.equal(who('phone:@u', 'en'), 'phone:');
  // a cloud book with no voice chosen uses the default type; a mixed one uses the phone
  const none = (source, type) => SP.resolve({source, levels:[], mark:null, lang:'en', settings:Object.assign({}, s, {type}), phoneVoices:[], cloudVoices}).voice;
  assert.deepEqual([none('cloud', 'hd'), none('cloud', 'neural'), none('cloud', 'phone'), none('mixed', 'neural')], ['cloud:en-GB-Chirp3-HD-Charon', 'cloud:en-GB-Neural2-B', 'cloud:en-GB-Chirp3-HD-Charon', 'phone:']);
});

test('the default type of voice: what new audio books start with, and which allowance they use', async () => {
  const save = async over => (await audio('saveSettings', {settings:Object.assign((await audio('settings')).settings, over)})).settings, make = (type, title = 'T') => books('create', {title, type});
  const text = '<p>This is an ordinary English sentence about the weather.</p>', fill = async b => { await books('addPage', Object.assign({bookId:b.id}, page('One', text))); return (await audio('count', {bookId:b.id})).total.cloud; };
  let b = await make('audio'); assert.equal(b.audio.source, 'cloud'); assert.deepEqual(Object.keys(await fill(b)), ['hd']);
  await books('set', {bookId:b.id, audio:{voice:'cloud:@u.studio'}}); assert.deepEqual(Object.keys((await audio('count', {bookId:b.id})).total.cloud), ['studio']);
  const p = (await books('open', {bookId:b.id})).pages[0], r = await audio('page', {bookId:b.id, pageId:p.id}); assert.deepEqual([r.bookVoice, r.boxes[0].voice, r.boxes[0].from], ['cloud:@u.studio', 'cloud:en-GB-Studio-B', 'book']);
  await books('set', {bookId:b.id, audio:{voice:'cloud:@u.nonsense'}}); assert.equal((await books('open', {bookId:b.id})).book.audio.voice, null);
  // the choices are kept, each voice only where it belongs
  let s = await save({type:'phone', languages:[{code:'en', locale:'en-GB', main:'m', studioM:'cloud:en-GB-Studio-B', studioF:'cloud:en-GB-Neural2-A', hdF:'cloud:@f', cloudM:'cloud:en-GB-Neural2-D'}]});
  assert.deepEqual([s.type, s.languages[0].studioM, s.languages[0].studioF, s.languages[0].hdF, s.languages[0].neuralM], ['phone', 'cloud:en-GB-Studio-B', null, null, 'cloud:en-GB-Neural2-D']);
  assert.equal((await make('audio')).audio.source, 'phone'); assert.equal((await save({type:'made up'})).type, 'hd');
  // a text book turned into an audio one starts with the default too, unless you'd already chosen
  b = await make('text'); await F.db.doc(`${U}/books/${b.id}`).update({audio:{source:'phone', voice:null, gap:.6, titles:true, split:false}});
  assert.equal((await books('duplicate', {bookId:b.id, type:'audio'})).audio.source, 'cloud');
  assert.equal((await books('set', {bookId:b.id, type:'audio'})).audio.source, 'cloud'); await books('set', {bookId:b.id, audio:{source:'phone'}}); await books('set', {bookId:b.id, type:'text'});
  assert.equal((await books('set', {bookId:b.id, type:'audio'})).audio.source, 'phone');
});

test('Quick audio with one of Google’s voices is made by the website, not the phone', async () => {
  const save = async v => audio('saveSettings', {settings:Object.assign((await audio('settings')).settings, {quickVoice:v})});
  const en = await books('addPage', Object.assign({bookId:'inbox'}, page('Quick two', '<p>This is an ordinary English page about the weather and the trains.</p>'))), it = await books('addPage', Object.assign({bookId:'inbox'}, page('Italiano', '<p>Il treno parte dalla stazione alle nove e mezza e arriva prima di pranzo.</p>')));
  const waiting = async () => (await audio('jobs')).filter(j => j.pageId === en.pageId && j.status === 'queued').length;
  await save(null); const j = (await audio('queue', {kind:'quick', pageId:en.pageId})).job; assert.equal(j.status, 'queued'); assert.equal(await waiting(), 1);
  await save('cloud:@f.hd'); const r = await audio('queue', {kind:'quick', pageId:en.pageId}); assert.deepEqual(r, {here:true, pageId:en.pageId, title:'Quick two'}); assert.equal(await waiting(), 0, 'the phone needn’t make it as well');
  const s = await audio('script', {pageId:en.pageId}); assert.ok(s.files[0].items.length === 2 && s.files[0].items.every(i => i.engine === 'cloud' && i.name === 'en-GB-Chirp3-HD-Kore')); assert.deepEqual(Object.keys(s.total.cloud), ['hd']);
  await audio('made', {pageId:en.pageId}); assert.ok((await books('home')).pages.find(p => p.id === en.pageId).madeAt);
  await save('cloud:en-GB-Studio-B'); assert.equal((await audio('script', {pageId:en.pageId})).files[0].items[0].name, 'en-GB-Studio-B');
  // still English only, unless you say otherwise
  assert.equal((await audio('queue', {kind:'quick', pageId:it.pageId})).language, 'Italian'); assert.equal((await audio('queue', {kind:'quick', pageId:it.pageId, force:true})).here, true); await save(null);
});

test('changes at Google: noticed once, and only when they’re real', async () => {
  const HOUR = 3600e3, key = `${U}/watch/google`, was = P.skus, voices = voicesAre.now, had = models, later = h => { const w = F.store.get(key); w.next = 0; for (const k of Object.keys(w.gone)) w.gone[k] -= h * HOUR; }, look = async (h = 0) => { later(h); return audio('watch'); }, titles = w => w.news.filter(n => !n.closed).map(n => n.title);
  const S0 = (await audio('settings')).settings; await audio('saveSettings', {settings:Object.assign({}, S0, {languages:[{code:'en', locale:'en-GB', studioM:'cloud:en-GB-Studio-B'}, {code:'fr', locale:'fr-FR'}], starred:[]})});
  await F.db.doc('stusend/secrets/users/u1').set({geminiKey:'good-key'}, {merge:true});
  // the first look is only remembered, and Google isn't asked again the same day
  let w = await audio('watch'); assert.deepEqual([w.news, Object.keys(w.ok).sort(), w.err, w.stale], [[], ['gemini', 'prices', 'voices'], {}, false]); assert.ok(w.next > Date.now() + 19 * HOUR);
  let n = P.asked.length; await audio('watch'); assert.equal(P.asked.length, n); await audio('watch', {force:true}); assert.equal(P.asked.length, n + 1); assert.deepEqual(titles(await look()), []);
  // prices and limits
  P.skus = Object.assign({}, was, {'F977-2280-6F1B':['Count of characters for Chirp3-HD voices', 5e5, 32.5], 'A247-37D7-C094':['Count of characters for Chirp Voice Cloning', 0, 70], 'AAAA-BBBB-CCCC':['Count of characters for Chirp 4 HD voices', 1e6, 40]});
  w = await look(); assert.deepEqual(titles(w), ['Natural voices: Google has changed the free limit and the price', 'New on Google’s price list: Chirp 4 HD voices']);
  assert.deepEqual([w.news[0].text, w.news[0].bad, w.news[0].set], ['500,000 free characters a month, was 1,000,000. After that, $32.50 a million, was $30.', true, {hd:{free:5e5, usd:32.5}}]); assert.match(w.news[1].text, /^1,000,000 free a month, then \$40 per million characters\./);
  assert.equal((await audio('settings')).settings.allowance.pots.hd.free, 1e6, 'your own figures are left for you to change'); assert.equal((await look()).news.length, 2, 'said once');
  w = await audio('closeNews', {ids:w.news.map(x => x.id)}); assert.deepEqual([titles(w), w.news.length], [[], 2]);
  P.skus = Object.assign({}, P.skus, {G1:['Cloud TTS API text input token count for Gemini 4 Flash TTS', 0, .5], G2:['Cloud TTS API audio output token count for Gemini 4 Flash ', 0, 18], G3:['Text To Speech On-Device - Per Device', 0, 1e7]});
  w = await look(); assert.deepEqual(w.news.filter(x => !x.closed).map(x => [x.title, x.text]), [['New on Google’s price list: Gemini 4 Flash speech', '$0.50 per million tokens of text and $18 per million tokens of audio. StuSend doesn’t use this at the moment.'], ['New on Google’s price list: Text To Speech On-Device - Per Device', 'StuSend doesn’t use this at the moment.']]); await audio('closeNews', {ids:w.news.map(x => x.id)});
  // voices: new ones, a new type in a language, and a type StuSend doesn't know
  voicesAre.now = [...voices, {name:'en-GB-Chirp3-HD-Puck', ssmlGender:'MALE'}, {name:'fr-FR-Studio-A', ssmlGender:'FEMALE'}, {name:'de-DE-Studio-B', ssmlGender:'MALE'}, {name:'en-GB-Chirp4-HD-Kore', ssmlGender:'FEMALE'}];
  assert.deepEqual(titles(w = await look()), ['New type of voice from Google: Chirp4-HD', 'A new Natural voice in English', 'Google now has Studio voices in French']); await audio('closeNews', {ids:w.news.map(x => x.id)});
  // something missing for a moment isn't news; missing half a day later, it is
  const less = voicesAre.now.filter(v => !/en-GB-(Studio-B|Chirp3-HD-Puck)/.test(v.name)), all = voicesAre.now; voicesAre.now = less; assert.deepEqual(titles(await look()), []); voicesAre.now = all; assert.deepEqual(titles(await look(13)), []); assert.deepEqual(F.store.get(key).gone, {});
  voicesAre.now = less; assert.deepEqual(titles(await look()), []); assert.deepEqual(titles(await look(2)), []); w = await look(13); assert.deepEqual(titles(w), ['Google has withdrawn Natural Puck and Studio B in English']); assert.match(w.news[0].text, /^Studio B is in your defaults or starred voices/); assert.equal(w.news[0].bad, true);
  await audio('closeNews', {ids:[w.news[0].id]}); assert.deepEqual(titles(await look(13)), []);
  // a whole type going is one item, not one for each language
  voicesAre.now = less.filter(v => !/Studio/.test(v.name)); await look(); w = await look(13); assert.deepEqual(titles(w), ['Google has withdrawn its Studio voices']); await audio('closeNews', {ids:[w.news[0].id]});
  // a new language has nothing to compare with yet
  await audio('saveSettings', {settings:Object.assign({}, (await audio('settings')).settings, {languages:[{code:'en', locale:'en-GB'}, {code:'fr', locale:'fr-FR'}, {code:'de', locale:'de-DE'}]})}); assert.deepEqual(titles(await look()), []);
  // Gemini: new Flash models, but not previews or others; and the one that's used disappearing
  models = [...had, 'gemini-3.9-flash', 'gemini-3.9-pro', 'gemini-3.9-flash-preview']; w = await look(); assert.deepEqual(titles(w), ['New Gemini model: Gemini 3.9 flash']); await audio('closeNews', {ids:[w.news[0].id]});
  models = models.filter(m => m !== 'gemini-flash-latest' && m !== 'gemini-3.8-flash'); await look(); w = await look(13); assert.deepEqual(titles(w), ['Google has withdrawn Gemini flash latest']); await audio('closeNews', {ids:[w.news[0].id]});
  // one of the charges vanishing from the list
  P.skus = Object.assign({}, P.skus); delete P.skus['84AB-48C0-F9C3']; assert.deepEqual(titles(await look()), []); w = await look(13); assert.deepEqual(titles(w), ['Studio voices: no longer on Google’s price list']); await audio('closeNews', {ids:[w.news[0].id]});
  // when Google can't be read it says so, tries again sooner, and eventually warns that no news means nothing
  const err = console.error; console.error = () => {}; P.state = 'down'; await F.db.doc('stusend/secrets/users/u1').set({geminiKey:'bad'}, {merge:true}); w = await look(); console.error = err;
  assert.match(w.err.prices, /couldn’t be read/); assert.match(w.err.gemini, /key/); assert.deepEqual([w.stale, w.next < Date.now() + 3 * HOUR, titles(w)], [false, true, []]);
  const rec = F.store.get(key); rec.ok.prices -= 15 * 24 * HOUR; rec.since -= 20 * 24 * HOUR; rec.next = Date.now() + HOUR; assert.equal((await audio('watch')).stale, true); P.state = 'ok'; await F.db.doc('stusend/secrets/users/u1').set({geminiKey:null}, {merge:true});
  w = await look(); assert.deepEqual([w.err, 'gemini' in w.ok, w.stale, titles(w)], [{}, false, false, []]);
  P.skus = was; voicesAre.now = voices; models = had; F.store.delete(key); await audio('saveSettings', {settings:S0});
});
