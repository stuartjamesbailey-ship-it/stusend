// The server code from end to end, with a pretend database, mail server and Google.
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');
process.env.OWNER_HASH = require('crypto').createHash('sha256').update('me@example.com').digest('hex'); process.env.GCLOUD_PROJECT = 'test';
const F = require('./fake-firestore');
const mail = require('../functions/lib/mail');
const sent = [];
let mailFails = null;
mail.sendToKindle = async (creds, m) => { if (mailFails){ const X = require('../functions/lib/extract'); throw new X.UserError(mailFails); } sent.push(m); };
const TTS = require('../functions/lib/tts');
const wav = sec => { const n = 24000 * sec | 0, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.write('data', 36); b.writeUInt32LE(n * 2, 40); return b; };
const asked = []; let googleFails = false;
TTS.deps.token = async () => 'token';
TTS.deps.fetch = async (url, o) => {
  if (googleFails) return {ok:false, status:400, json:async () => ({error:{message:'nope'}})};
  if (url.endsWith('/voices')) return {ok:true, json:async () => ({voices:[{name:'en-GB-Chirp3-HD-Kore', ssmlGender:'FEMALE'}, {name:'en-GB-Studio-B', ssmlGender:'MALE'}, {name:'fr-FR-Wavenet-A', ssmlGender:'FEMALE'}]})};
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

test('voices pass down, languages are spotted, and choices survive an edit', async () => {
  await books('set', {bookId:B.id, audio:{source:'cloud', voice:'cloud:en-GB-Chirp3-HD-Kore'}});
  let p = await audio('page', {bookId:B.id, pageId:ids[1]});
  assert.deepEqual(p.paras.map(x => [x.lang, x.voice, x.from]), [['fr', 'cloud:fr-FR-Chirp3-HD-Kore', 'default'], ['en', 'cloud:en-GB-Chirp3-HD-Kore', 'book']]);
  await books('arrange', {bookId:B.id, chapters:[{id:'c1', title:'Getting there', voice:'cloud:en-GB-Chirp3-HD-Puck'}, {id:'c2', title:'After'}], pages:[{id:ids[1], chapterId:'c1'}, {id:ids[0], chapterId:'c1'}, {id:ids[2], chapterId:'c2'}]});
  p = await audio('page', {bookId:B.id, pageId:ids[1]});
  assert.equal(p.paras[1].from, 'chapter');
  p = await audio('setPage', {bookId:B.id, pageId:ids[1], voice:null, marks:[{i:0, h:p.paras[0].h, voice:'cloud:fr-FR-Chirp3-HD-Puck', gap:4}, {i:1, h:p.paras[1].h, skip:true}]});
  assert.equal(p.paras[0].from, 'paragraph'); assert.equal(p.paras[0].gap, 4); assert.ok(p.paras[1].skip && p.paras[1].chars === 0);
  await books('updatePage', {bookId:B.id, pageId:ids[1], html:'<p>A brand new opening line for this page.</p><p>Le train part de la gare à dix heures et demie.</p><p>The train leaves at half past nine.</p>'});
  p = await audio('page', {bookId:B.id, pageId:ids[1]});
  assert.equal(p.paras[1].voice, 'cloud:fr-FR-Chirp3-HD-Puck'); assert.equal(p.paras[1].gap, 4); assert.ok(p.paras[2].skip); assert.ok(!p.paras[0].skip);
  // switching the book to phone voices ignores the cloud choices without losing them
  await books('set', {bookId:B.id, audio:{source:'phone'}});
  p = await audio('page', {bookId:B.id, pageId:ids[1]});
  assert.ok(p.paras.every(x => x.voice.startsWith('phone:')));
  await books('set', {bookId:B.id, audio:{source:'mixed'}});
  p = await audio('page', {bookId:B.id, pageId:ids[1]});
  assert.equal(p.paras[1].voice, 'cloud:fr-FR-Chirp3-HD-Puck'); assert.equal(p.paras[0].from, 'chapter');
  await books('set', {bookId:B.id, audio:{source:'cloud'}});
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

test('a cloud book is read, joined and counted; the limit holds', async () => {
  const s = await audio('script', {bookId:B.id});
  assert.equal(s.files.length, 1);
  assert.deepEqual(s.files[0].marks.map(m => m.title), ['Getting there: Two', 'Getting there: One', 'After: Three']);
  assert.equal(s.files[0].items[0].text, 'Getting there.');
  const c = await audio('count', {bookId:B.id});
  assert.equal(c.total.cloudChars, s.files[0].items.reduce((a, i) => a + i.text.length, 0)); assert.equal(c.cost.extra, 0);
  const r = await audio('speak', {items:s.files[0].items});
  const mp3 = Buffer.from(r.mp3, 'base64');
  assert.equal(mp3.length % 192, 0); assert.equal(r.starts.length, s.files[0].items.length);
  assert.equal(r.ms, mp3.length / 192 * 24);
  let u = await audio('usage');
  assert.equal(u.used.hd, c.total.cloudChars); assert.equal(u.books, c.total.cloudChars); assert.equal(u.samples, 0);
  await audio('speak', {sample:true, items:[{name:'en-GB-Chirp3-HD-Kore', text:'Hello there.'}]});
  const u2 = await audio('usage'); assert.equal(u2.samples, 12); assert.equal(u2.used.hd, u.used.hd + 12); u = u2;
  googleFails = true;
  await assert.rejects(audio('speak', {items:s.files[0].items}), /nope/);
  googleFails = false;
  assert.deepEqual((await audio('usage')), u, 'nothing is counted when Google refuses');
  const key = [...F.store.keys()].find(k => k.includes('/usage/'));
  F.store.get(key).hd = 1e6 - 10;
  await assert.rejects(audio('speak', {items:s.files[0].items}), /never to spend/);
  await audio('saveSettings', {settings:{languages:[{code:'en'}, {code:'fr', speed:.9}, {code:'it'}, {code:'es'}], limit:5, pron:[{from:'Trip', to:'Tripp'}]}});
  await assert.rejects(audio('speak', {items:s.files[0].items}), /would cost money/);
  assert.ok((await audio('speak', {items:s.files[0].items, paidOk:true})).ms > 0);
  const c2 = await audio('count', {bookId:B.id});
  assert.ok(c2.cost.extra > 0 && c2.cost.over === c2.total.cloudChars);
  F.store.get(key).hd = 1e6 + 7e6;
  await assert.rejects(audio('speak', {items:s.files[0].items, paidOk:true}), /spending limit of £5.00/);
  F.store.get(key).hd = 0;
  assert.equal((await audio('voices')).length, 2, 'Studio voices are left out');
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
  await appCall({action:'status', id:q.id, status:'done'}, key);
  const h = await books('home');
  assert.ok(h.pages.find(p => p.id === en.pageId).madeAt); assert.equal(h.jobs.find(j => j.id === q.id).status, 'done');
  await audio('unpair');
  assert.equal((await appCall({action:'jobs'}, key)).code, 401);
});

test('other people are kept out', async () => {
  await assert.rejects(S.books.run({data:{action:'home'}, auth:{uid:'x', token:{email:'someone@else.com', email_verified:true}}}), /can’t use this/);
  await assert.rejects(S.audio.run({data:{action:'settings'}}), /Sign in/);
});

test('the bookmarklet’s drop-off only holds so much', async () => {
  const post = () => new Promise(ok => { let code = 200; const res = {set(){ return res; }, status(c){ code = c; return res; }, send(t){ ok([code, t]); return res; }, redirect(c, to){ ok([c, to]); }, on(){}, getHeader(){}, setHeader(){}};
    S.capture({method:'POST', body:{url:'https://example.com/a', html:'<p>Hello there</p>', send:'choose'}, get(){}, headers:{}, on(){}}, res); });
  let last; for (let i = 0; i < 45; i++) last = await post();
  assert.equal(last[0], 413); assert.match(last[1], /Too many pages/);
  assert.ok([...F.store.keys()].filter(k => k.startsWith('stusend/captures/items/')).length <= 40);
});
