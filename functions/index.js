/* StuSend Firebase functions (2nd gen, London region), codebase "stusend" in the shared stutrack-4a248 project.
   Deployed names: stusend-prepare, stusend-send, stusend-getSettings, stusend-saveSettings, stusend-test, stusend-history.
   Data lives in the shared (default) database under stusend/… and is only touched here, through the Admin SDK:
     stusend/data/users/{uid}            settings (Kindle address, Gmail address, defaults)
     stusend/data/users/{uid}/history/*  what was sent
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

setGlobalOptions({region:'europe-west2', maxInstances:2});
initializeApp();
const db = getFirestore();

const OWNER_EMAIL = defineString('OWNER_EMAIL', {description:'Google account email of the StuSend owner'});
const EXTRA_EMAILS = defineString('EXTRA_EMAILS', {default:'', description:'Other Google accounts allowed to use StuSend, comma-separated'});

const settingsRef = uid => db.doc(`stusend/data/users/${uid}`);
const secretRef = uid => db.doc(`stusend/secrets/users/${uid}`);
const historyCol = uid => db.collection(`stusend/data/users/${uid}/history`);
const captureCol = () => db.collection('stusend/captures/items');
const booksCol = uid => db.collection(`stusend/data/users/${uid}/books`);
const pagesCol = (uid, bookId) => db.collection(`stusend/data/users/${uid}/books/${bookId}/pages`);

const MAX_UPLOAD = 15 * 1024 * 1024;

function who(req){
  const tok = req.auth && req.auth.token;
  const email = ((tok && tok.email) || '').toLowerCase();
  if (!email || !tok.email_verified) throw new HttpsError('unauthenticated', 'Sign in first.');
  const allowed = [OWNER_EMAIL.value(), ...EXTRA_EMAILS.value().split(',')].map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(email)) throw new HttpsError('permission-denied', `${email} isn't allowed to use StuSend.`);
  return {uid:req.auth.uid, email};
}

// Wrap a handler: check the user, turn our friendly errors into messages the page can show.
const call = (opts, fn) => onCall(Object.assign({memory:'256MiB', timeoutSeconds:60}, opts), async req => {
  const user = who(req);
  try { return await fn(req.data || {}, user); }
  catch(e){
    if (e instanceof HttpsError) throw e;
    if (e instanceof X.UserError) throw new HttpsError('failed-precondition', e.message);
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
const prepare = call({memory:'1GiB', timeoutSeconds:180}, async (d, user) => strip(await withAI(user.uid, await prepareFrom(d), d.ai)));

/* ---------- send ---------- */
async function loadCreds(uid){
  const [s, k] = await Promise.all([settingsRef(uid).get(), secretRef(uid).get()]);
  const st = s.exists ? s.data() : {};
  return {settings:st, creds:{gmailAddress:st.gmailAddress, gmailAppPassword:k.exists ? k.data().gmailAppPassword : null, smtpHost:st.smtpHost || null, smtpPort:st.smtpPort || null}};
}

// Make the file for an article (or pass a PDF/EPUB through), email it, and log it. Used by the app and the bookmarklets.
async function sendArticle(uid, art, {includeImages, fileData, source} = {}){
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
    // keep what was sent, so it can be reopened from History (files like PDFs are too big to keep)
    const keep = {};
    if (art.kind === 'html'){
      try { const rec = pageRecord(art); Object.assign(keep, {kept:'article', author:rec.author, siteName:rec.siteName, published:rec.published, sourceUrl:rec.sourceUrl, lang:rec.lang, htmlGz:rec.htmlGz}); }
      catch {}
    }
    await historyCol(uid).add(Object.assign({at:FieldValue.serverTimestamp(), words:art.words || null}, item, keep));
    return Object.assign({ok:true, to:settings.kindleEmail}, item);
  } catch(e){
    const msg = e instanceof X.UserError ? e.message : `Something went wrong: ${e.message}`;
    if (!(e instanceof X.UserError)) console.error(e);
    await historyCol(uid).add({at:FieldValue.serverTimestamp(), title:item.title, source:item.source, status:'failed', error:msg}).catch(() => {});
    throw e;
  }
}

const send = call({memory:'1GiB', timeoutSeconds:300}, async (d, user) => {
  let art;
  try {
    art = d.prepared ? Object.assign({kind:'html'}, d.prepared, {html:X.sanitise(String(d.prepared.html || ''))}) : await withAI(user.uid, await prepareFrom(d), d.ai);
  } catch(e){
    const msg = e instanceof X.UserError ? e.message : `Something went wrong: ${e.message}`;
    await historyCol(user.uid).add({at:FieldValue.serverTimestamp(), title:d.url || d.fileName || 'Pasted text', source:d.url || d.fileName || 'Pasted text', status:'failed', error:msg}).catch(() => {});
    throw e;
  }
  if (d.title) art.title = String(d.title).trim() || art.title;
  if (d.author != null && art.kind === 'html') art.author = String(d.author).trim() || null;
  return sendArticle(user.uid, art, {includeImages:d.includeImages, fileData:d.fileName && art.kind === 'file' && !art._buf ? decodeUpload(d).buf : null, source:d.url || d.fileName});
});

/* ---------- capture: the bookmarklet posts the page you're reading, straight from your browser ----------
   Sites that refuse cloud servers never see StuSend this way. The page is parked (gzipped) under a random id
   for up to an hour, and the app (signed in) picks it up with prepare({captureId}).                       */
// Bookmarklets that go straight to the Kindle, the Inbox or a book carry a personal key, so no sign-in is needed.
// Only a hash of the key is used for lookup: stusend/keys/items/{sha256(key)} → {uid, email}
const keyHash = k => crypto.createHash('sha256').update(String(k)).digest('hex');
const keysCol = () => db.collection('stusend/keys/items');

async function park(html, url){
  const packed = zlib.gzipSync(Buffer.from(html, 'utf8'), {level:9});
  if (packed.length > 1000000) throw new X.UserError('That page is too big.');
  const id = crypto.randomUUID();
  await captureCol().doc(id).set({html:packed, url, at:Date.now()});
  const old = await captureCol().where('at', '<', Date.now() - 3600e3).limit(20).get();   // tidy away old captures
  await Promise.all(old.docs.map(d => d.ref.delete()));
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

  // straight to Kindle / Inbox / a book
  if (b.key && b.dest){
    res.set('Cache-Control', 'no-store');
    let id = null;
    try {
      const k = await keysCol().doc(keyHash(b.key)).get();
      if (!k.exists) throw new X.UserError('This bookmarklet has been replaced. Make a new one in StuSend’s Settings.');
      const {uid, email} = k.data();
      const allowed = [OWNER_EMAIL.value(), ...EXTRA_EMAILS.value().split(',')].map(x => x.trim().toLowerCase()).filter(Boolean);
      if (!allowed.includes(String(email).toLowerCase())) throw new X.UserError('That account isn’t allowed to use StuSend.');
      const art = X.fromHtml(html, url);
      const dest = String(b.dest);
      if (dest === 'kindle'){
        const r = await sendArticle(uid, art, {});
        return res.send(resultPage({ok:true, title:'Sent to your Kindle', line:`“${esc(r.title)}” should arrive in a few minutes.`}));
      }
      const bookId = dest === 'inbox' ? 'inbox' : dest.startsWith('book:') ? dest.slice(5) : null;
      if (!bookId) throw new X.UserError('This bookmarklet doesn’t say where to send the page.');
      const r = await addPageTo(uid, {bookId}, art, {skipDuplicates:true});
      if (r.duplicate) return res.send(resultPage({ok:true, title:'Already there', line:`“${esc(art.title)}” is already in ${bookId === 'inbox' ? 'your Inbox' : `“${esc(r.bookTitle)}”`}.`}));
      return res.send(resultPage({ok:true, title:bookId === 'inbox' ? 'Saved to your Inbox' : `Added to “${r.book.title}”`,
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

/* ---------- books: collect pages, then send them as one EPUB with a clickable contents page ----------
   stusend/data/users/{uid}/books/{bookId}                {title, pageCount, words, createdAt, updatedAt, lastSentAt}
   stusend/data/users/{uid}/books/{bookId}/pages/{pageId} {order, title, author, siteName, published, sourceUrl, lang, words, htmlGz}  */
const gz = html => zlib.gzipSync(Buffer.from(html, 'utf8'), {level:9});
const ungz = b => zlib.gunzipSync(b && b.toUint8Array ? Buffer.from(b.toUint8Array()) : b).toString('utf8');
const millis = t => t && t.toMillis ? t.toMillis() : t || null;
const bookOut = doc => { const b = doc.data(); return {id:doc.id, title:b.title, inbox:doc.id === 'inbox', pageCount:b.pageCount || 0, words:b.words || 0, updatedAt:millis(b.updatedAt), lastSentAt:millis(b.lastSentAt)}; };
const pageMeta = doc => { const p = doc.data(); return {id:doc.id, title:p.title, author:p.author || null, siteName:p.siteName || null, sourceUrl:p.sourceUrl || null, words:p.words || 0, order:p.order}; };
const defaultBookTitle = () => 'Reading · ' + new Date().toLocaleDateString('en-GB', {day:'numeric', month:'short', timeZone:'Europe/London'});

async function getBook(uid, bookId){
  if (!bookId) throw new X.UserError('Which book?');
  const ref = booksCol(uid).doc(String(bookId));
  let snap = await ref.get();
  // the Inbox is a special book that's made the first time something goes into it
  if (!snap.exists && bookId === 'inbox'){
    await ref.set({title:'Inbox', pageCount:0, words:0, createdAt:FieldValue.serverTimestamp(), updatedAt:FieldValue.serverTimestamp()});
    snap = await ref.get();
  }
  if (!snap.exists) throw new X.UserError('That book no longer exists.');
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
    if (packed.length > 900000) throw new X.UserError('That page is too big to keep in a book. Send it on its own instead.');
  }
  return {title:String(art.title || 'Untitled').trim().slice(0, 300), author:art.author || null, siteName:art.siteName || null,
    published:art.published || null, sourceUrl:art.sourceUrl || null, lang:art.lang || 'en', words:X.countWords(html), htmlGz:packed};
}

// Add an article as a page: to a book (or the Inbox), or to a new book. Used by the app and the bookmarklets.
async function addPageTo(uid, where, art, {force = false, skipDuplicates = false} = {}){
  let ref, bookTitle;
  if (where.bookId){ const g = await getBook(uid, where.bookId); ref = g.ref; bookTitle = g.snap.data().title; }
  else ref = booksCol(uid).doc();
  if (art.kind === 'file') throw new X.UserError(`${art.format.toUpperCase()} files can't go into a book; send them on their own.`);
  if (where.bookId && art.sourceUrl && !force){
    const dup = await pagesCol(uid, ref.id).where('sourceUrl', '==', art.sourceUrl).limit(1).get();
    if (!dup.empty) return {duplicate:true, title:dup.docs[0].data().title, bookTitle};
  }
  const rec = pageRecord(art);
  const pref = pagesCol(uid, ref.id).doc();
  const batch = db.batch();
  if (!where.bookId) batch.set(ref, {title:String(where.newTitle || '').trim() || defaultBookTitle(), pageCount:0, words:0, createdAt:FieldValue.serverTimestamp(), updatedAt:FieldValue.serverTimestamp()});
  batch.set(pref, Object.assign(rec, {order:Date.now(), addedAt:FieldValue.serverTimestamp()}));
  batch.set(ref, {pageCount:FieldValue.increment(1), words:FieldValue.increment(rec.words), updatedAt:FieldValue.serverTimestamp()}, {merge:true});
  await batch.commit();
  return {ok:true, pageId:pref.id, book:bookOut(await ref.get())};
}

async function loadPage(uid, bookId, pageId){
  const pref = pagesCol(uid, bookId).doc(String(pageId));
  const p = await pref.get();
  if (!p.exists) throw new X.UserError('That page no longer exists.');
  const x = p.data();
  return {pref, data:x, art:{kind:'html', title:x.title, author:x.author, siteName:x.siteName, published:x.published, sourceUrl:x.sourceUrl, lang:x.lang, words:x.words, html:ungz(x.htmlGz)}};
}

const books = call({memory:'1GiB', timeoutSeconds:300}, async (d, user) => {
  const uid = user.uid;
  switch (d.action){
    case 'list': {
      const q = await booksCol(uid).orderBy('updatedAt', 'desc').get();
      const all = q.docs.map(bookOut);
      return [...all.filter(b => b.inbox), ...all.filter(b => !b.inbox)];   // Inbox first
    }
    case 'create': {
      const ref = await booksCol(uid).add({title:String(d.title || '').trim() || defaultBookTitle(), pageCount:0, words:0, createdAt:FieldValue.serverTimestamp(), updatedAt:FieldValue.serverTimestamp()});
      return bookOut(await ref.get());
    }
    case 'rename': {
      if (d.bookId === 'inbox') throw new X.UserError('The Inbox keeps its name.');
      const {ref} = await getBook(uid, d.bookId);
      const title = String(d.title || '').trim();
      if (!title) throw new X.UserError('Give the book a name.');
      await ref.update({title:title.slice(0, 200), updatedAt:FieldValue.serverTimestamp()});
      return bookOut(await ref.get());
    }
    case 'delete': {
      const {ref} = await getBook(uid, d.bookId);
      await db.recursiveDelete(ref);
      return {ok:true};
    }
    case 'pages': {
      const {snap} = await getBook(uid, d.bookId);
      const q = await pagesCol(uid, snap.id).orderBy('order').get();
      return {book:bookOut(snap), pages:q.docs.map(pageMeta)};
    }
    case 'getPage': {
      const {snap} = await getBook(uid, d.bookId);
      const p = await pagesCol(uid, snap.id).doc(String(d.pageId)).get();
      if (!p.exists) throw new X.UserError('That page no longer exists.');
      const x = p.data();
      return Object.assign(pageMeta(p), {kind:'html', published:x.published || null, lang:x.lang || 'en', html:ungz(x.htmlGz)});
    }
    case 'addPage': {
      const art = d.prepared ? Object.assign({kind:'html'}, d.prepared) : await withAI(uid, await prepareFrom(d), d.ai);
      if (d.title) art.title = String(d.title).trim() || art.title;
      if (d.author != null) art.author = String(d.author).trim() || null;
      return addPageTo(uid, d.bookId ? {bookId:d.bookId} : {newTitle:d.newTitle}, art, {force:!!d.force});
    }
    case 'sendPage': {
      // send one page on its own (handy from the Inbox)
      const {snap} = await getBook(uid, d.bookId);
      const {art} = await loadPage(uid, snap.id, d.pageId);
      return sendArticle(uid, art, {includeImages:d.includeImages});
    }
    case 'movePage': {
      // move a page to another book (or a new one), e.g. out of the Inbox
      const {ref} = await getBook(uid, d.bookId);
      const {pref, data, art} = await loadPage(uid, ref.id, d.pageId);
      const r = await addPageTo(uid, d.toBookId ? {bookId:d.toBookId} : {newTitle:d.newTitle}, art, {force:true});
      await pref.delete();
      await ref.update({pageCount:FieldValue.increment(-1), words:FieldValue.increment(-(data.words || 0)), updatedAt:FieldValue.serverTimestamp()});
      return r;
    }
    case 'updatePage': {
      const {ref} = await getBook(uid, d.bookId);
      const pref = pagesCol(uid, ref.id).doc(String(d.pageId));
      const p = await pref.get();
      if (!p.exists) throw new X.UserError('That page no longer exists.');
      const old = p.data(), upd = {};
      if (d.title != null){ const t = String(d.title).trim(); if (!t) throw new X.UserError('Give the page a title.'); upd.title = t.slice(0, 300); }
      if (d.author !== undefined) upd.author = String(d.author || '').trim() || null;
      if (d.html != null){ const rec = pageRecord(Object.assign({}, old, {html:d.html})); upd.htmlGz = rec.htmlGz; upd.words = rec.words; }
      await pref.update(upd);
      await ref.update({updatedAt:FieldValue.serverTimestamp(), ...(upd.words != null ? {words:FieldValue.increment(upd.words - (old.words || 0))} : {})});
      return pageMeta(await pref.get());
    }
    case 'deletePage': {
      const {ref} = await getBook(uid, d.bookId);
      const pref = pagesCol(uid, ref.id).doc(String(d.pageId));
      const p = await pref.get();
      if (!p.exists) return {ok:true};
      await pref.delete();
      await ref.update({pageCount:FieldValue.increment(-1), words:FieldValue.increment(-(p.data().words || 0)), updatedAt:FieldValue.serverTimestamp()});
      return {ok:true};
    }
    case 'reorder': {
      const {ref} = await getBook(uid, d.bookId);
      const ids = Array.isArray(d.ids) ? d.ids.map(String) : [];
      const batch = db.batch();
      ids.forEach((id, i) => batch.update(pagesCol(uid, ref.id).doc(id), {order:(i + 1) * 1000}));
      batch.update(ref, {updatedAt:FieldValue.serverTimestamp()});
      await batch.commit();
      return {ok:true};
    }
    case 'send': {
      const {ref, snap} = await getBook(uid, d.bookId);
      const b = snap.data();
      const q = await pagesCol(uid, ref.id).orderBy('order').get();
      if (q.empty) throw new X.UserError('That book has no pages yet.');
      const {settings, creds} = await loadCreds(uid);
      const includeImages = d.includeImages != null ? !!d.includeImages : settings.defaultImages !== false;
      const pages = q.docs.map(doc => { const x = doc.data(); return {title:x.title, author:x.author, siteName:x.siteName, published:x.published, sourceUrl:x.sourceUrl, lang:x.lang, words:x.words, html:ungz(x.htmlGz)}; });
      try {
        const r = await buildBook({title:b.title, author:'StuSend', contents:true, includeImages, pages});
        await mail.sendToKindle(creds, {to:settings.kindleEmail, subject:b.title, filename:safeName(b.title, 'epub'), buffer:r.buffer, contentType:'application/epub+zip'});
        await ref.update({lastSentAt:FieldValue.serverTimestamp()});
        const item = {title:b.title, source:`Book · ${pages.length} page${pages.length > 1 ? 's' : ''}`, format:'epub', bytes:r.buffer.length, images:r.images, imagesFailed:r.imagesFailed, status:'sent'};
        const href = await historyCol(uid).add(Object.assign({at:FieldValue.serverTimestamp(), words:b.words || null, kept:'book', pageCount:pages.length}, item));
        // keep a copy of the pages as sent, so the book can be rebuilt from History
        let batch = db.batch(), n = 0;
        for (const [i, doc] of q.docs.entries()){
          const x = doc.data();
          batch.set(href.collection('pages').doc(), {order:i, title:x.title, author:x.author || null, siteName:x.siteName || null, published:x.published || null, sourceUrl:x.sourceUrl || null, lang:x.lang || 'en', words:x.words || 0, htmlGz:x.htmlGz});
          if (++n % 400 === 0){ await batch.commit(); batch = db.batch(); }
        }
        await batch.commit();
        return Object.assign({ok:true, to:settings.kindleEmail, pages:pages.length}, item);
      } catch(e){
        const msg = e instanceof X.UserError ? e.message : `Something went wrong: ${e.message}`;
        await historyCol(uid).add({at:FieldValue.serverTimestamp(), title:b.title, source:'Book', status:'failed', error:msg}).catch(() => {});
        throw e;
      }
    }
    default: throw new X.UserError('Unknown book action.');
  }
});

/* ---------- tidy with Gemini: only when the user asks, from the preview ---------- */
const featuresCol = uid => db.collection(`stusend/data/users/${uid}/features`);
const tidy = call({memory:'512MiB', timeoutSeconds:120}, async (d, user) => {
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
  const out = doc => { const f = doc.data(); return {id:doc.id, name:f.name, description:f.description || '', prompt:f.prompt, placement:f.placement || 'end'}; };
  if (d.action === 'list'){ const q = await col.orderBy('createdAt').get(); return q.docs.map(out); }
  if (d.action === 'save'){
    const name = String(d.name || '').trim().slice(0, 60), prompt = String(d.prompt || '').trim().slice(0, 4000);
    if (!name) throw new X.UserError('Give the command a name.');
    if (prompt.length < 10) throw new X.UserError('Tell Gemini what to do.');
    const placement = ['replace', 'end', 'start'].includes(d.placement) ? d.placement : 'end';
    const rec = {name, description:String(d.description || '').trim().slice(0, 140), prompt, placement, updatedAt:FieldValue.serverTimestamp()};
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
  await historyCol(user.uid).add({at:FieldValue.serverTimestamp(), title:'StuSend test', source:'Settings', format:'epub', bytes:r.buffer.length, status:'sent'});
  return {ok:true, message:`Test book sent to ${settings.kindleEmail}. It usually arrives within a few minutes.`};
});

/* ---------- history ---------- */
const history = call({timeoutSeconds:120}, async (d, user) => {
  const col = historyCol(user.uid);
  const action = d.action || 'list';
  if (action === 'list'){
    const q = await col.orderBy('at', 'desc').limit(60).get();
    return q.docs.map(doc => { const x = doc.data(); delete x.htmlGz; return Object.assign({id:doc.id}, x, {at:x.at ? x.at.toMillis() : null}); });
  }
  const ref = col.doc(String(d.id || ''));
  if (action === 'delete'){ await db.recursiveDelete(ref); return {ok:true}; }                 // the entry and anything kept with it
  if (action === 'clear'){ await db.recursiveDelete(col); return {ok:true}; }
  const snap = await ref.get();
  if (!snap.exists) throw new X.UserError('That history entry no longer exists.');
  const h = snap.data();
  if (action === 'get'){
    if (h.kept !== 'article' || !h.htmlGz) throw new X.UserError('StuSend didn’t keep a copy of that one.');
    const html = ungz(h.htmlGz);
    return {kind:'html', title:h.title, author:h.author || null, siteName:h.siteName || null, published:h.published || null, lang:h.lang || 'en', sourceUrl:h.sourceUrl || null, html, words:X.countWords(html)};
  }
  if (action === 'rebook'){
    if (h.kept !== 'book') throw new X.UserError('StuSend didn’t keep a copy of that book.');
    const pages = await ref.collection('pages').orderBy('order').get();
    if (pages.empty) throw new X.UserError('That book’s pages weren’t kept.');
    const bref = booksCol(user.uid).doc();
    let batch = db.batch(), n = 0, words = 0;
    batch.set(bref, {title:h.title, pageCount:pages.size, words:0, createdAt:FieldValue.serverTimestamp(), updatedAt:FieldValue.serverTimestamp()});
    for (const [i, p] of pages.docs.entries()){
      const x = p.data(); words += x.words || 0;
      batch.set(pagesCol(user.uid, bref.id).doc(), Object.assign({}, x, {order:(i + 1) * 1000, addedAt:FieldValue.serverTimestamp()}));
      if (++n % 400 === 0){ await batch.commit(); batch = db.batch(); }
    }
    batch.update(bref, {words});
    await batch.commit();
    return bookOut(await bref.get());
  }
  throw new X.UserError('Unknown history action.');
});

exports.stusend = {prepare, send, capture, books, bookmarkletKey, tidy, features, getSettings, saveSettings, test, history};
