/* StuSend Firebase functions (2nd gen, London region), codebase "stusend" in the shared stutrack-4a248 project.
   Deployed names all start "stusend-"; see the exports at the bottom.
   Data lives in the shared (default) database under stusend/… and is only touched here, through the Admin SDK:
     stusend/data/users/{uid}            settings (Kindle address, Gmail address, defaults)
     stusend/data/users/{uid}/books/*    books and their pages; the special book "inbox" is the Pages tab
     stusend/data/users/{uid}/trash/*    pages deleted in the last week (deleted books are marked with deletedAt)
     stusend/data/users/{uid}/jobs/*     audio waiting for the Android app to make
     stusend/data/users/{uid}/usage/*    characters read by the cloud voices each month
     stusend/data/users/{uid}/history/*  the old History tab; its contents were copied into Pages, and it's no longer written to
     stusend/secrets/users/{uid}         the Gmail app password (never sent back to the browser)
   The web page never reads Firestore directly, so no security rules need changing in the StuTrack repo.   */
const {onCall, onRequest, HttpsError} = require('firebase-functions/v2/https');
const zlib = require('zlib');
const crypto = require('crypto');
const {setGlobalOptions} = require('firebase-functions/v2');
const {defineString} = require('firebase-functions/params');
const {initializeApp} = require('firebase-admin/app');
const {getFirestore, FieldValue} = require('firebase-admin/firestore');

const X = require('./lib/extract');
const {buildEpub, buildBook, safeName} = require('./lib/epub');
const mail = require('./lib/mail');
const gemini = require('./lib/gemini');
const SP = require('./lib/speech');

setGlobalOptions({region:'europe-west2', maxInstances:2});
initializeApp();
const db = getFirestore();

const OWNER_HASH = defineString('OWNER_HASH', {description:'SHA-256 of the one Google account allowed to use StuSend, in lower case'});
const isAllowed = email => crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex') === OWNER_HASH.value().trim().toLowerCase();

const settingsRef = uid => db.doc(`stusend/data/users/${uid}`);
const secretRef = uid => db.doc(`stusend/secrets/users/${uid}`);
const historyCol = uid => db.collection(`stusend/data/users/${uid}/history`);
const trashCol = uid => db.collection(`stusend/data/users/${uid}/trash`);
const captureCol = () => db.collection('stusend/captures/items');
const booksCol = uid => db.collection(`stusend/data/users/${uid}/books`);
const pagesCol = (uid, bookId) => db.collection(`stusend/data/users/${uid}/books/${bookId}/pages`);

const MAX_UPLOAD = 15 * 1024 * 1024;

function who(req){
  const tok = req.auth && req.auth.token;
  const email = ((tok && tok.email) || '').toLowerCase();
  if (!email || !tok.email_verified) throw new HttpsError('unauthenticated', 'Sign in first.');
  if (!isAllowed(email)) throw new HttpsError('permission-denied', 'That account can’t use this.');
  return {uid:req.auth.uid, email};
}

// Wrap a handler: check the user, turn our friendly errors into messages the page can show.
const call = (opts, fn) => onCall(Object.assign({memory:'256MiB', timeoutSeconds:60}, opts), async req => {
  const user = who(req);
  try { return await fn(req.data || {}, user); }
  catch(e){
    if (e instanceof HttpsError) throw e;
    if (e instanceof X.UserError) throw new HttpsError('failed-precondition', e.message, e.enable ? {enable:e.enable} : undefined);
    console.error(e);
    throw new HttpsError('internal', `Something went wrong: ${e.message}`);
  }
});

function decodeUpload(d){
  const name = String(d.fileName || '').trim();
  if (!name || !d.fileData) throw new X.UserError('No file came through.');
  const buf = Buffer.from(String(d.fileData).replace(/^data:[^,]*,/, ''), 'base64');
  if (buf.length > MAX_UPLOAD) throw new X.UserError('That file is over 15 MB.');
  return {name, buf};
}

async function prepareFrom(d){
  if (d.captureId){
    const snap = await captureCol().doc(String(d.captureId)).get();
    if (!snap.exists) throw new X.UserError('That captured page has expired. Tap the bookmarklet on the page again.');
    const c = snap.data();
    const r = X.fromHtml(zlib.gunzipSync(c.html.toUint8Array ? Buffer.from(c.html.toUint8Array()) : c.html).toString('utf8'), c.url);
    return r;
  }
  if (d.url) return X.fromUrl(String(d.url).trim());
  if (d.fileName){ const {name, buf} = decodeUpload(d); const r = await X.fromUpload(name, buf); if (r.kind === 'file') r._buf = buf; return r; }
  if (d.text != null) return X.fromText(String(d.text), d.title);
  throw new X.UserError('Give a link, some text or a file.');
}

// Run an AI command (d.ai = 'tidy' or a command id) on an article, only when the user ticked "Use AI".
async function withAI(uid, art, ai){
  if (!ai) return art;
  if (art.kind === 'file') throw new X.UserError(`AI can't work on ${art.format.toUpperCase()} files. Untick “Use AI” to send it as it is.`);
  const [k, f] = await Promise.all([secretRef(uid).get(), ai === 'tidy' ? null : db.doc(`stusend/data/users/${uid}/features/${String(ai)}`).get()]);
  if (f && !f.exists) throw new X.UserError('That AI command no longer exists.');
  const feature = f ? f.data() : null;
  const r = await gemini.tidy(k.exists ? k.data().geminiKey : null, {html:art.html, title:art.title, feature});
  const html = r.placement === 'end' ? art.html + '<hr>' + r.html : r.placement === 'start' ? r.html + '<hr>' + art.html : r.html;
  return Object.assign({}, art, {html, words:X.countWords(html), ai:{name:feature ? feature.name : 'Tidy', placement:r.placement}});
}

const strip = r => { const o = Object.assign({}, r); delete o._buf; return o; };

/* ---------- prepare: fetch + clean, for the preview ---------- */
const prepare = call({memory:'1GiB', timeoutSeconds:360}, async (d, user) => strip(await withAI(user.uid, await prepareFrom(d), d.ai)));

/* ---------- send ---------- */
async function loadCreds(uid){
  const [s, k] = await Promise.all([settingsRef(uid).get(), secretRef(uid).get()]);
  const st = s.exists ? s.data() : {};
  return {settings:st, creds:{gmailAddress:st.gmailAddress, gmailAppPassword:k.exists ? k.data().gmailAppPassword : null, smtpHost:st.smtpHost || null, smtpPort:st.smtpPort || null}};
}

/* Note what happened to something that was sent: on its page if it has one, otherwise by adding it to Pages, marked as sent.
   PDFs and EPUBs are too big to keep, so only their name goes in the list. */
async function recordSend(uid, art, {pref, item, error}){
  const upd = error ? {sendError:error} : {sentAt:FieldValue.serverTimestamp(), sendError:null, sentBytes:item.bytes || null};
  if (pref) return pref.update(upd);
  const col = pagesCol(uid, 'inbox');
  const isFile = art.kind === 'file';
  if (isFile && error) return;
  let rec;
  try { rec = isFile ? null : pageRecord(art); } catch {}
  if (!rec) rec = {title:String(art.title || 'Untitled').slice(0, 300), stub:true, format:item.format, sourceUrl:art.sourceUrl || null, words:0};
  if (art.sourceUrl){
    const was = await col.where('sourceUrl', '==', art.sourceUrl).limit(1).get();
    if (!was.empty) return was.docs[0].ref.update(Object.assign(rec, upd));
  }
  await addPageDoc(uid, 'inbox', Object.assign(rec, upd));
}

// Make the file for an article (or pass a PDF/EPUB through), email it, and note it. Used by the app and the bookmarklets.
async function sendArticle(uid, art, {includeImages, fileData, source, pref} = {}){
  const {settings, creds} = await loadCreds(uid);
  const pics = includeImages != null ? !!includeImages : settings.defaultImages !== false;
  const item = {title:art.title || 'Untitled', source:art.sourceUrl || source || 'Pasted text', format:art.kind === 'file' ? art.format : 'epub'};
  try {
    let buffer, filename, contentType, extra = {};
    if (art.kind === 'file'){
      buffer = art._buf || fileData;
      if (!buffer) throw new X.UserError('The file went missing; try again.');
      filename = safeName(art.title, art.format);
      contentType = art.format === 'pdf' ? 'application/pdf' : 'application/epub+zip';
    } else {
      if (!art.html || !art.html.trim()) throw new X.UserError('There was nothing to send.');
      const r = await buildEpub(Object.assign({}, art, {includeImages:pics}));
      buffer = r.buffer; filename = safeName(art.title, 'epub'); contentType = 'application/epub+zip';
      extra = {images:r.images, imagesFailed:r.imagesFailed, chapters:r.chapters};
    }
    await mail.sendToKindle(creds, {to:settings.kindleEmail, subject:art.title, filename, buffer, contentType});
    Object.assign(item, extra, {bytes:buffer.length, status:'sent'});
    await recordSend(uid, art, {pref, item});
    return Object.assign({ok:true, to:settings.kindleEmail}, item);
  } catch(e){
    const msg = e instanceof X.UserError ? e.message : `Something went wrong: ${e.message}`;
    if (!(e instanceof X.UserError)) console.error(e);
    await recordSend(uid, art, {pref, item, error:msg}).catch(err => console.error(err));
    throw e;
  }
}

const send = call({memory:'1GiB', timeoutSeconds:540}, async (d, user) => {
  const art = d.prepared ? Object.assign({kind:'html'}, d.prepared, {html:X.sanitise(String(d.prepared.html || ''))}) : await withAI(user.uid, await prepareFrom(d), d.ai);
  if (d.title) art.title = String(d.title).trim() || art.title;
  if (d.author != null && art.kind === 'html') art.author = String(d.author).trim() || null;
  return sendArticle(user.uid, art, {includeImages:d.includeImages, fileData:d.fileName && art.kind === 'file' && !art._buf ? decodeUpload(d).buf : null, source:d.url || d.fileName});
});

/* ---------- capture: the bookmarklet posts the page you're reading, straight from your browser ----------
   Sites that refuse cloud servers never see StuSend this way. The page is parked (gzipped) under a random id
   for up to an hour, and the app (signed in) picks it up with prepare({captureId}).                       */
// Bookmarklets that go straight to the Kindle, to Pages or to a book carry a personal key, so no sign-in is needed.
// Only a hash of the key is used for lookup: stusend/keys/items/{sha256(key)} → {uid, email}
const keyHash = k => crypto.createHash('sha256').update(String(k)).digest('hex');
const keysCol = () => db.collection('stusend/keys/items');

const MAX_PARKED = 40;
async function park(html, url){
  const packed = zlib.gzipSync(Buffer.from(html, 'utf8'), {level:9});
  if (packed.length > 1000000) throw new X.UserError('That page is too big.');
  // anyone could post here, as the bookmarklet runs before you've signed in, so it only ever holds a few pages, for an hour
  const old = await captureCol().where('at', '<', Date.now() - 3600e3).limit(50).get();
  await Promise.all(old.docs.map(d => d.ref.delete()));
  if ((await captureCol().count().get()).data().count >= MAX_PARKED) throw new X.UserError('Too many pages are waiting to be opened in StuSend. Try again in an hour, or paste the link instead.');
  const id = crypto.randomUUID();
  await captureCol().doc(id).set({html:packed, url, at:Date.now()});
  return id;
}

// the little page shown in the bookmarklet's tab
const resultPage = ({ok, title, line, link}) => `<!DOCTYPE html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${ok ? '✓ ' : ''}StuSend</title><link rel="icon" href="/icon.svg">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4efe4;color:#1f2a2e;font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.c{background:#fffdf8;border:1px solid #e3dccb;border-radius:16px;padding:26px 28px;max-width:420px;margin:20px;text-align:center}
.i{width:48px;height:48px;border-radius:50%;display:grid;place-items:center;margin:0 auto 12px;font-size:24px;font-weight:700;background:${ok ? '#e1efe0;color:#2f6b3a' : '#f8e1dc;color:#9b2a1f'}}
h1{font:600 20px/1.3 Georgia,serif;margin:0 0 6px}p{margin:0 0 14px;color:#6b6a63}a{display:inline-block;color:#fff;background:#1f2a2e;border-radius:10px;padding:9px 15px;text-decoration:none;font-weight:600}
small{display:block;margin-top:12px;color:#9a978d}</style></head>
<body><div class="c"><div class="i">${ok ? '✓' : '!'}</div><h1>${esc(title)}</h1><p>${line}</p>${link ? `<a href="${link.href}">${esc(link.text)}</a>` : ''}
${ok ? '<small>This tab will close itself.</small><script>setTimeout(function(){window.close()},2500)</script>' : ''}</div></body></html>`;
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;'}[c]));

const capture = onRequest({memory:'1GiB', timeoutSeconds:180}, async (req, res) => {
  if (req.method !== 'POST') return res.status(405).send('Use the StuSend bookmarklet.');
  const b = req.body || {};
  const html = String(b.html || ''), url = String(b.url || '');
  if (!html || !/^https?:\/\//.test(url)) return res.status(400).send('Nothing to capture.');
  if (html.length > 15 * 1024 * 1024) return res.status(413).send('That page is too big.');

  // straight to Kindle / Pages / a book
  if (b.key && b.dest){
    res.set('Cache-Control', 'no-store');
    let id = null;
    try {
      const k = await keysCol().doc(keyHash(b.key)).get();
      if (!k.exists) throw new X.UserError('This bookmarklet has been replaced. Make a new one in StuSend’s Settings.');
      const {uid, email, kind} = k.data();
      if (kind === 'app') throw new X.UserError('That key is for the Android app.');
      if (!isAllowed(email)) throw new X.UserError('That account isn’t allowed to use StuSend.');
      const art = X.fromHtml(html, url);
      const dest = String(b.dest);
      if (dest === 'kindle'){
        const r = await sendArticle(uid, art, {});
        return res.send(resultPage({ok:true, title:'Sent to your Kindle', line:`“${esc(r.title)}” should arrive in a few minutes.`}));
      }
      const bookId = dest === 'inbox' ? 'inbox' : dest.startsWith('book:') ? dest.slice(5) : null;
      if (!bookId) throw new X.UserError('This bookmarklet doesn’t say where to send the page.');
      const r = await addPageTo(uid, {bookId}, art, {skipDuplicates:true});
      if (r.duplicate) return res.send(resultPage({ok:true, title:'Already there', line:`“${esc(art.title)}” is already in ${bookId === 'inbox' ? 'your Pages' : `“${esc(r.bookTitle)}”`}.`}));
      return res.send(resultPage({ok:true, title:bookId === 'inbox' ? 'Saved to your Pages' : `Added to “${r.book.title}”`,
        line:`“${esc(art.title)}”${bookId === 'inbox' ? '' : ` · ${r.book.pageCount} page${r.book.pageCount === 1 ? '' : 's'} so far`}`}));
    } catch(e){
      if (!(e instanceof X.UserError)) console.error(e);
      try { id = await park(html, url); } catch {}
      return res.status(200).send(resultPage({ok:false, title:'That didn’t work', line:esc(e instanceof X.UserError ? e.message : `Something went wrong: ${e.message}`),
        link:id ? {href:`/?capture=${id}`, text:'Open it in StuSend instead'} : null}));
    }
  }

  // otherwise park it and open the app
  try {
    const id = await park(html, url);
    if (b.send === 'choose') return res.redirect(303, `/?capture=${id}&choose=1`);   // the "asks where" bookmarklet
    const then = ['1', 'book'].includes(b.send) ? `&send=${b.send}` : '';
    res.redirect(303, `/?capture=${id}${then}`);
  } catch(e){ res.status(413).send(e.message); }
});

/* ---------- pages and books ----------
   stusend/data/users/{uid}/books/{bookId}                {title, type:'text'|'audio', chapters:[{id, title, voice}], contents, includeImages, audio:{source, voice, gap, titles, split},
                                                           pageCount, words, createdAt, updatedAt, lastSentAt, lastMadeAt, transcriptAt, deletedAt}
   stusend/data/users/{uid}/books/{bookId}/pages/{pageId} {order, chapterId, title, author, siteName, published, sourceUrl, lang, words, htmlGz, audio:{voice, lang, marks}, sentAt, sendError, madeAt}
   The Pages tab is the special book "inbox": pages wait there until they go into a book, if they ever do.  */
const NOW = () => FieldValue.serverTimestamp();
const WEEK = 7 * 86400e3;
const gz = html => zlib.gzipSync(Buffer.from(html, 'utf8'), {level:9});
const ungz = b => zlib.gunzipSync(b && b.toUint8Array ? Buffer.from(b.toUint8Array()) : b).toString('utf8');
const millis = t => t && t.toMillis ? t.toMillis() : t || null;
const bookOut = doc => {
  const b = doc.data();
  return {id:doc.id, title:b.title, inbox:doc.id === 'inbox', type:b.type || 'text', chapters:b.chapters || [], contents:b.contents !== false, includeImages:b.includeImages != null ? b.includeImages : null,
    audio:bookAudio(b.audio), pageCount:b.pageCount || 0, words:b.words || 0, updatedAt:millis(b.updatedAt), lastSentAt:millis(b.lastSentAt), lastMadeAt:millis(b.lastMadeAt), transcriptAt:millis(b.transcriptAt)};
};
const bookAudio = a => Object.assign({source:'phone', voice:null, gap:.6, titles:true, split:false}, a || {});
const PAGE_FIELDS = ['title', 'author', 'siteName', 'sourceUrl', 'words', 'order', 'chapterId', 'lang', 'sentAt', 'sendError', 'madeAt', 'addedAt', 'stub', 'format', 'audio'];   // everything but the page itself
const pageMeta = doc => {
  const p = doc.data();
  return {id:doc.id, title:p.title, author:p.author || null, siteName:p.siteName || null, sourceUrl:p.sourceUrl || null, words:p.words || 0, order:p.order, chapterId:p.chapterId || null, lang:p.lang || null,
    sentAt:millis(p.sentAt), sendError:p.sendError || null, madeAt:millis(p.madeAt), addedAt:millis(p.addedAt) || p.order || null, stub:!!p.stub, format:p.format || null, voice:(p.audio && p.audio.voice) || null};
};
const defaultBookTitle = () => 'Reading · ' + new Date().toLocaleDateString('en-GB', {day:'numeric', month:'short', timeZone:'Europe/London'});
const bookType = t => t === 'audio' ? 'audio' : 'text';

async function getBook(uid, bookId, {deleted = false} = {}){
  if (!bookId) throw new X.UserError('Which book?');
  const ref = booksCol(uid).doc(String(bookId));
  let snap = await ref.get();
  // Pages is a special book that's made the first time something goes into it
  if (!snap.exists && bookId === 'inbox'){
    await ref.set({title:'Pages', pageCount:0, words:0, createdAt:NOW(), updatedAt:NOW()});
    snap = await ref.get();
  }
  if (!snap.exists || (snap.data().deletedAt && !deleted)) throw new X.UserError('That book no longer exists.');
  return {ref, snap};
}

function pageRecord(art){
  const html = X.sanitise(String(art.html || ''));
  if (!html.trim()) throw new X.UserError('That page is empty.');
  let packed = gz(html);
  if (packed.length > 900000){
    // usually pictures pasted into a Word file; keep the words
    const lighter = html.replace(/<img[^>]+src="data:[^"]*"[^>]*>/g, '');
    packed = gz(lighter);
    if (packed.length > 900000) throw new X.UserError('That page is too big to keep. Send it on its own instead.');
  }
  return {title:String(art.title || 'Untitled').trim().slice(0, 300), author:art.author || null, siteName:art.siteName || null,
    published:art.published || null, sourceUrl:art.sourceUrl || null, lang:art.lang || 'en', words:X.countWords(html), htmlGz:packed};
}

// Put a page document into a book and keep the book's totals right.
async function addPageDoc(uid, bookId, rec, {id, order} = {}){
  const {ref} = await getBook(uid, bookId);
  const pref = id ? pagesCol(uid, ref.id).doc(id) : pagesCol(uid, ref.id).doc();
  const batch = db.batch();
  batch.set(pref, Object.assign({}, rec, {order:order != null ? order : Date.now(), addedAt:rec.addedAt || NOW()}));
  batch.update(ref, {pageCount:FieldValue.increment(1), words:FieldValue.increment(rec.words || 0), updatedAt:NOW()});
  await batch.commit();
  return pref;
}
async function takePageOut(uid, bookId, pref, data){
  await pref.delete();
  await booksCol(uid).doc(bookId).update({pageCount:FieldValue.increment(-1), words:FieldValue.increment(-(data.words || 0)), updatedAt:NOW()});
}
async function newBook(uid, {title, type, audio} = {}){
  return booksCol(uid).add({title:String(title || '').trim().slice(0, 200) || defaultBookTitle(), type:bookType(type), chapters:[], audio:bookAudio(audio), pageCount:0, words:0, createdAt:NOW(), updatedAt:NOW()});
}

// Add an article as a page: to a book (or to Pages), or to a new book. Used by the app and the bookmarklets.
async function addPageTo(uid, where, art, {force = false, skipDuplicates = false} = {}){
  if (art.kind === 'file') throw new X.UserError(`${art.format.toUpperCase()} files can't be kept as pages; send them straight to your Kindle.`);
  const rec = pageRecord(art);
  let ref, bookTitle;
  if (where.bookId){ const g = await getBook(uid, where.bookId); ref = g.ref; bookTitle = g.snap.data().title; }
  if (ref && art.sourceUrl && !force){
    const dup = await pagesCol(uid, ref.id).where('sourceUrl', '==', art.sourceUrl).limit(1).get();
    if (!dup.empty) return {duplicate:true, title:dup.docs[0].data().title, pageId:dup.docs[0].id, bookTitle};
  }
  if (!ref) ref = await newBook(uid, {title:where.newTitle, type:where.newType});
  const pref = await addPageDoc(uid, ref.id, rec);
  return {ok:true, pageId:pref.id, book:bookOut(await ref.get())};
}

const boxesIn = x => { try { return x.boxesGz ? JSON.parse(ungz(x.boxesGz)) : null; } catch { return null; } };
const packBoxes = (boxes, html) => { const z = gz(JSON.stringify(boxes)); if (z.length + (html ? html.length : 0) > 1000000) throw new X.UserError('That page is too big to edit sentence by sentence. Split it into smaller pages.'); return z; };
const asArt = x => ({kind:'html', title:x.title, author:x.author, siteName:x.siteName, published:x.published, sourceUrl:x.sourceUrl, lang:x.lang, words:x.words, html:ungz(x.htmlGz)});
async function loadPage(uid, bookId, pageId){
  const pref = pagesCol(uid, bookId).doc(String(pageId));
  const p = await pref.get();
  if (!p.exists) throw new X.UserError('That page no longer exists.');
  const x = p.data();
  if (x.stub) throw new X.UserError(`StuSend doesn’t keep ${String(x.format || 'big').toUpperCase()} files, only the fact that it was sent.`);
  return {pref, data:x, art:asArt(x)};
}

// A book's pages in reading order: any that aren't in a chapter come first, then chapter by chapter.
const chapterIndex = book => { const m = new Map((book.chapters || []).map((c, i) => [c.id, i])); return id => id && m.has(id) ? m.get(id) : -1; };
function inOrder(book, docs, of = d => d){ const ci = chapterIndex(book); return [...docs].sort((a, b) => ci(of(a).chapterId) - ci(of(b).chapterId) || of(a).order - of(b).order); }
async function fullPages(uid, snap){
  const q = await pagesCol(uid, snap.id).orderBy('order').get();
  return inOrder(snap.data(), q.docs, d => d.data()).filter(d => !d.data().stub);
}

/* Moving from the old layout: everything History had kept becomes a page marked as sent (or a book again, if the book had been deleted).
   It happens once, copies rather than moves, and leaves the old History alone. */
async function bringHistory(uid){
  const s = await settingsRef(uid).get(), was = s.exists ? s.data().historyMoved : null;
  if (was === true || (typeof was === 'number' && was > Date.now() - 10 * 60e3)) return;   // done, or another tab is doing it now
  await settingsRef(uid).set({historyMoved:Date.now()}, {merge:true});
  await getBook(uid, 'inbox');
  const q = await historyCol(uid).orderBy('at', 'desc').select('status', 'kept', 'title', 'sourceUrl').limit(400).get();
  const have = await pagesCol(uid, 'inbox').select('sourceUrl', 'title').get();
  const seen = new Set(have.docs.flatMap(d => [d.data().sourceUrl, d.data().title].filter(Boolean)));
  const bookTitles = new Set((await booksCol(uid).select('title').get()).docs.map(d => d.data().title));
  for (const doc of q.docs){
    const m = doc.data();
    if (m.status !== 'sent') continue;
    if (m.kept === 'article' && !seen.has(m.sourceUrl || m.title)){
      seen.add(m.sourceUrl || m.title);
      const h = (await doc.ref.get()).data(), at = h.at || NOW();
      if (!h.htmlGz) continue;
      await addPageDoc(uid, 'inbox', {title:h.title, author:h.author || null, siteName:h.siteName || null, published:h.published || null, sourceUrl:h.sourceUrl || null, lang:h.lang || 'en',
        words:h.words || 0, htmlGz:h.htmlGz, sentAt:at, sentBytes:h.bytes || null, addedAt:at}, {order:millis(at) || Date.now()});
    } else if (m.kept === 'book' && !bookTitles.has(m.title)){
      bookTitles.add(m.title);
      const at = (await doc.ref.get()).data().at || NOW(), pages = await doc.ref.collection('pages').orderBy('order').get();
      if (pages.empty) continue;
      const bref = await newBook(uid, {title:m.title});
      let n = 0; for (const p of pages.docs) await addPageDoc(uid, bref.id, p.data(), {order:++n * 1000});
      await bref.update({lastSentAt:at, updatedAt:at});
    }
  }
  await booksCol(uid).doc('inbox').update({title:'Pages'});
  await settingsRef(uid).set({historyMoved:true}, {merge:true});
}

// Deleted things can be restored for a week; after that they go for good, the next time StuSend is opened.
async function emptyOldTrash(uid){
  const cut = new Date(Date.now() - WEEK);
  const [pages, books] = await Promise.all([trashCol(uid).where('deletedAt', '<', cut).limit(50).get(), booksCol(uid).where('deletedAt', '<', cut).limit(10).get()]);
  for (const d of pages.docs) await d.ref.delete();
  for (const d of books.docs) await db.recursiveDelete(d.ref);
}
async function trashPage(uid, bookId, pref, data){
  await trashCol(uid).doc(pref.id).set(Object.assign({}, data, {deletedAt:NOW(), fromBook:bookId}));
  await takePageOut(uid, bookId, pref, data);
}

const cleanId = s => String(s || '').replace(/[^\w-]/g, '').slice(0, 24);
const cleanVoice = v => v && /^(phone|cloud):(@[mf]|[\w#.\- ()]{0,120})$/.test(String(v)) ? String(v) : null;
const cleanChapters = list => (Array.isArray(list) ? list : []).slice(0, 200).map(c => ({id:cleanId(c.id), title:String(c.title || '').trim().slice(0, 200) || 'Chapter', voice:cleanVoice(c.voice)})).filter(c => c.id);

const cleanBoxes = list => (Array.isArray(list) ? list : []).slice(0, 20000).map(b => {
  const o = {id:String(b && b.id || '').replace(/[^\w-]/g, '').slice(0, 24) || crypto.randomUUID().slice(0, 8), t:String(b && b.t || '').slice(0, 20000)};
  if (cleanVoice(b.voice)) o.voice = cleanVoice(b.voice);
  if (SP.LANGS[b.lang]) o.lang = b.lang;
  if (b.skip != null) o.skip = !!b.skip;
  if (b.gap != null && b.gap !== '') o.gap = Math.min(60, Math.max(0, Number(b.gap) || 0));
  return o;
});
// an audio book's options: only the ones given, and only values that make sense
function cleanAudio(a, n){
  if (!n) return a;
  if (['phone', 'cloud', 'mixed'].includes(n.source)) a.source = n.source;
  if (n.voice !== undefined) a.voice = cleanVoice(n.voice);
  if (n.gap != null) a.gap = Math.min(30, Math.max(0, Number(n.gap) || 0));
  if (n.titles != null) a.titles = !!n.titles;
  if (n.split != null) a.split = !!n.split;
  return a;
}

async function listBooks(uid){
  const q = await booksCol(uid).orderBy('updatedAt', 'desc').get();
  return q.docs.filter(d => d.id !== 'inbox' && !d.data().deletedAt).map(bookOut);
}
async function listPages(uid, bookId){ const q = await pagesCol(uid, bookId).select(...PAGE_FIELDS).get(); return q.docs.map(pageMeta); }

/* ---------- listening: see audio.js ---------- */
const audio = require('./audio')({db, FieldValue, call, onRequest, settingsRef, booksCol, pagesCol, keysCol, keyHash, isAllowed,
  helpers:{getBook, fullPages, loadPage, bookOut, bookAudio, ungz, millis, cleanVoice, cleanBoxes, boxesIn, packBoxes, pageRecord, sanitise:X.sanitise}});

const books = call({memory:'1GiB', timeoutSeconds:540}, async (d, user) => {
  const uid = user.uid;
  switch (d.action){
    case 'home': {
      // everything the Pages and Books tabs show
      await bringHistory(uid).catch(e => console.error('history', e));
      const [list, pages, jobs] = await Promise.all([listBooks(uid), listPages(uid, 'inbox'), audio.listJobs(uid), emptyOldTrash(uid).catch(e => console.error('trash', e))]);
      pages.sort((a, b) => Math.max(b.addedAt || 0, b.sentAt || 0) - Math.max(a.addedAt || 0, a.sentAt || 0));
      return {books:list, pages, jobs};
    }
    case 'list': return listBooks(uid);
    case 'create': return bookOut(await (await newBook(uid, d)).get());
    case 'rename': {
      const {ref} = await getBook(uid, d.bookId);
      const title = String(d.title || '').trim();
      if (!title || ref.id === 'inbox') throw new X.UserError('Give the book a name.');
      await ref.update({title:title.slice(0, 200), updatedAt:NOW()});
      return bookOut(await ref.get());
    }
    case 'set': {
      // the book's own options
      const {ref, snap} = await getBook(uid, d.bookId);
      const upd = {updatedAt:NOW()};
      if (d.type) upd.type = bookType(d.type);
      if (d.contents != null) upd.contents = !!d.contents;
      if (d.includeImages != null) upd.includeImages = !!d.includeImages;
      if (d.audio) upd.audio = cleanAudio(bookAudio(snap.data().audio), d.audio);
      await ref.update(upd);
      return bookOut(await ref.get());
    }
    case 'duplicate': {
      // a copy of the whole book, as it is or turned into the other type
      const {snap} = await getBook(uid, d.bookId);
      const b = snap.data(), type = bookType(d.type || b.type);
      const ref = booksCol(uid).doc();
      const pages = await pagesCol(uid, snap.id).get();
      const keep = Object.fromEntries(['chapters', 'contents', 'includeImages', 'audio'].filter(k => b[k] != null).map(k => [k, b[k]]));
      const title = String(d.title || '').trim() || (type !== bookType(b.type) ? `${b.title} (${type})` : `${b.title} (copy)`);
      let batch = db.batch(), n = 0;
      batch.set(ref, Object.assign(keep, {title:title.slice(0, 200), type, pageCount:b.pageCount || 0, words:b.words || 0, createdAt:NOW(), updatedAt:NOW()}));
      for (const p of pages.docs){
        const x = Object.assign({}, p.data(), {sentAt:null, sendError:null, madeAt:null});
        batch.set(pagesCol(uid, ref.id).doc(), x);
        if (++n % 20 === 0){ await batch.commit(); batch = db.batch(); }       // pages can be big, so go in small lots
      }
      await batch.commit();
      return bookOut(await ref.get());
    }
    case 'delete': {
      const {ref} = await getBook(uid, d.bookId);
      if (ref.id === 'inbox') throw new X.UserError('Pages can’t be deleted.');
      await ref.update({deletedAt:NOW()});
      await audio.dropJobs(uid, j => j.bookId === ref.id);
      return {ok:true};
    }
    case 'pages': case 'open': {
      const {snap} = await getBook(uid, d.bookId);
      return {book:bookOut(snap), pages:inOrder(snap.data(), await listPages(uid, snap.id))};
    }
    case 'getPage': {
      const {snap} = await getBook(uid, d.bookId);
      const {pref, art} = await loadPage(uid, snap.id, d.pageId);
      return Object.assign(pageMeta(await pref.get()), art);
    }
    case 'addPage': {
      const art = d.prepared ? Object.assign({kind:'html'}, d.prepared) : await withAI(uid, await prepareFrom(d), d.ai);
      if (d.title) art.title = String(d.title).trim() || art.title;
      if (d.author != null) art.author = String(d.author).trim() || null;
      return addPageTo(uid, d.bookId ? {bookId:d.bookId} : {newTitle:d.newTitle, newType:d.newType}, art, {force:!!d.force});
    }
    case 'sendPage': {
      // send one saved page on its own
      const {snap} = await getBook(uid, d.bookId);
      const {pref, art} = await loadPage(uid, snap.id, d.pageId);
      return sendArticle(uid, art, {includeImages:d.includeImages, pref});
    }
    case 'movePages': {
      // out of one book (or Pages) and into another, a new one, or back to Pages; everything about the page goes with it
      const {ref} = await getBook(uid, d.bookId);
      const to = d.toBookId ? (await getBook(uid, d.toBookId)).ref : await newBook(uid, {title:d.newTitle, type:d.newType, audio:d.newAudio});
      let order = Date.now();
      for (const id of (Array.isArray(d.pageIds) ? d.pageIds : [d.pageId]).map(String)){
        const {pref, data} = await loadPage(uid, ref.id, id);
        if (to.id === ref.id) continue;
        await addPageDoc(uid, to.id, Object.assign({}, data, {chapterId:cleanId(d.chapterId) || null, addedAt:to.id === 'inbox' ? NOW() : data.addedAt || NOW()}), {id, order:order++});
        await takePageOut(uid, ref.id, pref, data);
        await audio.dropJobs(uid, j => j.kind === 'quick' && j.pageId === id);
      }
      return {ok:true, book:bookOut(await to.get())};
    }
    case 'updatePage': {
      const {ref} = await getBook(uid, d.bookId);
      const pref = pagesCol(uid, ref.id).doc(String(d.pageId));
      const p = await pref.get();
      if (!p.exists) throw new X.UserError('That page no longer exists.');
      const old = p.data(), upd = {};
      if (d.title != null){ const t = String(d.title).trim(); if (!t) throw new X.UserError('Give the page a title.'); upd.title = t.slice(0, 300); }
      if (d.author !== undefined) upd.author = String(d.author || '').trim() || null;
      if (d.html != null){
        const rec = pageRecord(Object.assign({}, old, {html:d.html})); upd.htmlGz = rec.htmlGz; upd.words = rec.words;
        // voices and gaps stay with their sentences
        const html = ungz(rec.htmlGz), now = SP.reBox(Array.isArray(d.boxes) ? {html, boxes:cleanBoxes(d.boxes)} : {html:ungz(old.htmlGz), boxes:boxesIn(old), audio:old.audio}, html);
        upd.boxesGz = now ? packBoxes(now, rec.htmlGz) : FieldValue.delete();
        if (old.audio) upd.audio = {voice:old.audio.voice || null, lang:old.audio.lang || null};
      }
      await pref.update(upd);
      await ref.update({updatedAt:NOW(), ...(upd.words != null ? {words:FieldValue.increment(upd.words - (old.words || 0))} : {})});
      return pageMeta(await pref.get());
    }
    case 'deletePage': {
      const {ref} = await getBook(uid, d.bookId);
      for (const id of (Array.isArray(d.pageIds) ? d.pageIds : [d.pageId]).map(String)){
        const pref = pagesCol(uid, ref.id).doc(id), p = await pref.get();
        if (p.exists) await trashPage(uid, ref.id, pref, p.data());
        await audio.dropJobs(uid, j => j.kind === 'quick' && j.pageId === id);
      }
      return {ok:true};
    }
    case 'trash': {
      const [pages, gone] = await Promise.all([trashCol(uid).select('title', 'deletedAt', 'fromBook', 'words').get(), booksCol(uid).where('deletedAt', '>', new Date(0)).get()]);
      return [...pages.docs.map(x => { const p = x.data(); return {kind:'page', id:x.id, title:p.title, deletedAt:millis(p.deletedAt)}; }),
        ...gone.docs.map(x => { const b = x.data(); return {kind:'book', id:x.id, title:b.title, pageCount:b.pageCount || 0, deletedAt:millis(b.deletedAt)}; })].sort((a, b) => b.deletedAt - a.deletedAt);
    }
    case 'restore': {
      if (d.kind === 'book'){
        const {ref} = await getBook(uid, d.id, {deleted:true});
        await ref.update({deletedAt:FieldValue.delete(), updatedAt:NOW()});
        return {ok:true, where:'Books'};
      }
      const t = trashCol(uid).doc(String(d.id)), s = await t.get();
      if (!s.exists) throw new X.UserError('That page has already gone.');
      const x = s.data(), from = x.fromBook; delete x.deletedAt; delete x.fromBook;
      // back into its book if that's still there, otherwise into Pages
      const home = from && from !== 'inbox' ? await booksCol(uid).doc(from).get() : null;
      const to = home && home.exists && !home.data().deletedAt ? home : null;
      await addPageDoc(uid, to ? to.id : 'inbox', Object.assign(x, to ? {} : {chapterId:null}), {id:s.id, order:x.order});
      await t.delete();
      return {ok:true, where:to ? `“${to.data().title}”` : 'Pages'};
    }
    case 'exportPage': {
      // everything about one page, for a file you can keep; the website puts the file together
      const {snap} = await getBook(uid, d.bookId), {data:x, art} = await loadPage(uid, snap.id, d.pageId), a = x.audio || {}, boxes = boxesIn(x);
      return {title:art.title, author:art.author || null, siteName:art.siteName || null, published:art.published || null, sourceUrl:art.sourceUrl || null, lang:art.lang || 'en', html:art.html, chapterId:x.chapterId || null,
        addedAt:millis(x.addedAt), sentAt:millis(x.sentAt), ...(a.voice || a.lang ? {audio:{voice:a.voice || null, lang:a.lang || null}} : {}), ...(boxes ? {boxes} : {})};
    }
    case 'importBook': {
      const b = d.book || {}, ref = await newBook(uid, {title:b.title, type:b.type, audio:cleanAudio(bookAudio(), b.audio)});
      await ref.update({chapters:cleanChapters(b.chapters), contents:b.contents !== false, includeImages:b.includeImages != null ? !!b.includeImages : null});
      return bookOut(await ref.get());
    }
    case 'importPage': {
      const {ref} = await getBook(uid, d.bookId), p = d.page || {}, rec = pageRecord(p), when = n => Number(n) > 0 ? new Date(Number(n)) : null;
      const boxes = Array.isArray(p.boxes) ? SP.reBox({html:ungz(rec.htmlGz), boxes:cleanBoxes(p.boxes)}, ungz(rec.htmlGz)) : null;
      if (boxes) rec.boxesGz = packBoxes(boxes, rec.htmlGz);
      if (p.audio) rec.audio = {voice:cleanVoice(p.audio.voice), lang:SP.LANGS[p.audio.lang] ? p.audio.lang : null};
      const pref = await addPageDoc(uid, ref.id, Object.assign(rec, {chapterId:ref.id === 'inbox' ? null : cleanId(p.chapterId) || null, sentAt:when(p.sentAt)}, when(p.addedAt) ? {addedAt:when(p.addedAt)} : {}), {order:Number(d.order) || Date.now()});
      return {ok:true, pageId:pref.id};
    }
    case 'arrange': {
      // chapters and the order of everything, in one go
      const {ref} = await getBook(uid, d.bookId);
      const chapters = cleanChapters(d.chapters), ids = new Set(chapters.map(c => c.id));
      const have = new Set((await pagesCol(uid, ref.id).select().get()).docs.map(x => x.id));
      const batch = db.batch();
      (Array.isArray(d.pages) ? d.pages : []).filter(p => have.has(String(p.id))).forEach((p, i) => batch.update(pagesCol(uid, ref.id).doc(String(p.id)), {order:(i + 1) * 1000, chapterId:ids.has(p.chapterId) ? p.chapterId : null}));
      batch.update(ref, {chapters, updatedAt:NOW()});
      await batch.commit();
      return bookOut(await ref.get());
    }
    case 'send': {
      const {ref, snap} = await getBook(uid, d.bookId);
      const b = snap.data(), docs = await fullPages(uid, snap);
      if (!docs.length) throw new X.UserError('That book has no pages yet.');
      const {settings, creds} = await loadCreds(uid);
      const pics = d.includeImages != null ? !!d.includeImages : b.includeImages != null ? b.includeImages : settings.defaultImages !== false;
      const names = new Map((b.chapters || []).map(c => [c.id, c.title]));
      let pages = docs.map(doc => { const x = doc.data(); return Object.assign(asArt(x), {chapter:names.get(x.chapterId) || null, chapterId:x.chapterId, audio:x.audio, boxes:boxesIn(x)}); });
      let title = b.title, lang, contents = b.contents !== false;
      if (d.transcript){                                                         // an audio book's words, to follow while listening
        const t = SP.transcript(b, pages, SP.audioSettings(settings.audio));
        pages = t.pages; lang = t.lang; title = `${b.title} (transcript)`; contents = pages.length > 1;
      }
      const r = await buildBook({title, author:'StuSend', lang, contents, includeImages:pics, pages});
      await mail.sendToKindle(creds, {to:settings.kindleEmail, subject:title, filename:safeName(title, 'epub'), buffer:r.buffer, contentType:'application/epub+zip'});
      await ref.update({[d.transcript ? 'transcriptAt' : 'lastSentAt']:NOW()});
      return {ok:true, to:settings.kindleEmail, title, pages:pages.length, bytes:r.buffer.length, images:r.images, imagesFailed:r.imagesFailed};
    }
    default: throw new X.UserError('Unknown book action.');
  }
});

/* ---------- tidy with Gemini: only when the user asks, from the preview ---------- */
const featuresCol = uid => db.collection(`stusend/data/users/${uid}/features`);
const tidy = call({memory:'512MiB', timeoutSeconds:300}, async (d, user) => {
  const k = await secretRef(user.uid).get();
  let feature = null;
  if (d.featureId){
    const f = await featuresCol(user.uid).doc(String(d.featureId)).get();
    if (!f.exists) throw new X.UserError('That AI command no longer exists.');
    feature = f.data();
  }
  return gemini.tidy(k.exists ? k.data().geminiKey : null, {html:d.html, title:d.title, feature});
});

/* ---------- your own AI features: a name, a line saying what it does, instructions for Gemini, and where the answer goes ---------- */
const features = call({}, async (d, user) => {
  const col = featuresCol(user.uid);
  const out = doc => { const f = doc.data(); return {id:doc.id, name:f.name, description:f.description || '', prompt:f.prompt, placement:f.placement || 'end', model:f.model || 'lite'}; };
  if (d.action === 'list'){ const q = await col.orderBy('createdAt').get(); return q.docs.map(out); }
  if (d.action === 'save'){
    const name = String(d.name || '').trim().slice(0, 60), prompt = String(d.prompt || '').trim().slice(0, 4000);
    if (!name) throw new X.UserError('Give the command a name.');
    if (prompt.length < 10) throw new X.UserError('Tell Gemini what to do.');
    const placement = ['replace', 'end', 'start'].includes(d.placement) ? d.placement : 'end';
    const rec = {name, description:String(d.description || '').trim().slice(0, 140), prompt, placement, model:d.model === 'flash' ? 'flash' : 'lite', updatedAt:FieldValue.serverTimestamp()};
    const ref = d.id ? col.doc(String(d.id)) : col.doc();
    if (!d.id) rec.createdAt = FieldValue.serverTimestamp();
    await ref.set(rec, {merge:true});
    return out(await ref.get());
  }
  if (d.action === 'delete'){ await col.doc(String(d.id)).delete(); return {ok:true}; }
  throw new X.UserError('Unknown action.');
});

/* ---------- personal key for bookmarklets that work without opening the app ---------- */
const bookmarkletKey = call({}, async (d, user) => {
  const sref = secretRef(user.uid);
  const s = await sref.get();
  let key = s.exists ? s.data().bmKey : null;
  if (key && !d.regenerate) return {key};
  if (key) await keysCol().doc(keyHash(key)).delete().catch(() => {});
  key = crypto.randomBytes(24).toString('base64url');
  await keysCol().doc(keyHash(key)).set({uid:user.uid, email:user.email, at:FieldValue.serverTimestamp()});
  await sref.set({bmKey:key}, {merge:true});
  return {key, regenerated:!!d.regenerate};
});

/* ---------- settings ---------- */
const getSettings = call({}, async (d, user) => {
  const [s, k] = await Promise.all([settingsRef(user.uid).get(), secretRef(user.uid).get()]);
  const st = s.exists ? s.data() : {};
  return {kindleEmail:st.kindleEmail || '', gmailAddress:st.gmailAddress || '', defaultImages:st.defaultImages !== false, smtpHost:st.smtpHost || '', smtpPort:st.smtpPort || '',
    hasPassword:k.exists && !!k.data().gmailAppPassword, hasGeminiKey:k.exists && !!k.data().geminiKey, you:user.email};
});

const isEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const saveSettings = call({}, async (d, user) => {
  const kindleEmail = String(d.kindleEmail || '').trim().toLowerCase();
  const gmailAddress = String(d.gmailAddress || '').trim().toLowerCase();
  if (kindleEmail && !isEmail(kindleEmail)) throw new X.UserError("The Kindle address doesn't look like an email address.");
  if (gmailAddress && !isEmail(gmailAddress)) throw new X.UserError("The sending address doesn't look like an email address.");
  const smtpHost = String(d.smtpHost || '').trim().toLowerCase().replace(/^smtps?:\/\//, '');
  const smtpPort = smtpHost ? (parseInt(d.smtpPort, 10) || 587) : null;
  if (smtpHost && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(smtpHost)) throw new X.UserError("The SMTP server should look like mail.example.com.");
  const isGmail = /@(gmail|googlemail)\.com$/.test(gmailAddress);
  await settingsRef(user.uid).set({kindleEmail, gmailAddress, smtpHost:smtpHost || null, smtpPort, defaultImages:d.defaultImages !== false, updatedAt:FieldValue.serverTimestamp()}, {merge:true});
  if (d.gmailAppPassword){
    // Google shows app passwords in groups of four with spaces; other providers' passwords may contain real spaces
    const pw = isGmail ? String(d.gmailAppPassword).replace(/\s+/g, '') : String(d.gmailAppPassword);
    if (isGmail && pw.length < 12) throw new X.UserError("That app password looks too short. It's 16 letters, shown in four groups.");
    await secretRef(user.uid).set({gmailAppPassword:pw, updatedAt:FieldValue.serverTimestamp()}, {merge:true});
  }
  if (d.geminiKey){
    const gk = String(d.geminiKey).trim();
    // older keys start "AIza", newer ones "AQ." — accept any long run of letters, digits, dots, dashes and underscores
    if (!/^[\w.-]{20,}$/.test(gk)) throw new X.UserError("That doesn't look like a Gemini API key. Copy it with the copy button next to it in AI Studio, so none of it is cut off.");
    await secretRef(user.uid).set({geminiKey:gk}, {merge:true});
  }
  if (d.clearGeminiKey) await secretRef(user.uid).set({geminiKey:FieldValue.delete()}, {merge:true});
  if (d.clearPassword) await secretRef(user.uid).set({gmailAppPassword:FieldValue.delete()}, {merge:true});
  return {ok:true};
});

/* ---------- test: check the Gmail login, optionally send a one-page book to the Kindle ---------- */
const test = call({memory:'512MiB'}, async (d, user) => {
  const {settings, creds} = await loadCreds(user.uid);
  const s = await mail.verify(creds);
  if (!d.toKindle) return {ok:true, message:`${s.host} accepted the login.`};
  const now = new Date().toLocaleString('en-GB', {timeZone:'Europe/London', dateStyle:'medium', timeStyle:'short'});
  const r = await buildEpub({title:'StuSend test', author:'StuSend', html:`<p>If you can read this on your Kindle, StuSend is set up properly.</p><p>Sent ${now}.</p>`});
  await mail.sendToKindle(creds, {to:settings.kindleEmail, subject:'StuSend test', filename:'StuSend test.epub', buffer:r.buffer, contentType:'application/epub+zip'});
  return {ok:true, message:`Test book sent to ${settings.kindleEmail}. It usually arrives within a few minutes.`};
});

exports.stusend = {prepare, send, capture, books, audio:audio.audio, app:audio.app, bookmarkletKey, tidy, features, getSettings, saveSettings, test};
