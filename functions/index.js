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

const strip = r => { const o = Object.assign({}, r); delete o._buf; return o; };

/* ---------- prepare: fetch + clean, for the preview ---------- */
const prepare = call({memory:'1GiB', timeoutSeconds:90}, async d => strip(await prepareFrom(d)));

/* ---------- send ---------- */
async function loadCreds(uid){
  const [s, k] = await Promise.all([settingsRef(uid).get(), secretRef(uid).get()]);
  const st = s.exists ? s.data() : {};
  return {settings:st, creds:{gmailAddress:st.gmailAddress, gmailAppPassword:k.exists ? k.data().gmailAppPassword : null, smtpHost:st.smtpHost || null, smtpPort:st.smtpPort || null}};
}

const send = call({memory:'1GiB', timeoutSeconds:180}, async (d, user) => {
  const {settings, creds} = await loadCreds(user.uid);
  const includeImages = d.includeImages != null ? !!d.includeImages : settings.defaultImages !== false;
  let item;   // what we'll put in the history
  try {
    // 1. work out what to send: an already-prepared article from the preview, or a fresh link/text/file
    let art = d.prepared ? Object.assign({kind:'html'}, d.prepared, {html:X.sanitise(String(d.prepared.html || ''))}) : await prepareFrom(d);
    if (d.title) art.title = String(d.title).trim() || art.title;
    if (d.author != null && art.kind === 'html') art.author = String(d.author).trim() || null;
    item = {title:art.title || 'Untitled', source:art.sourceUrl || d.url || d.fileName || 'Pasted text', format:art.kind === 'file' ? art.format : 'epub'};

    // 2. make the file
    let buffer, filename, contentType, extra = {};
    if (art.kind === 'file'){
      buffer = art._buf;
      if (!buffer && d.fileName) buffer = decodeUpload(d).buf;
      if (!buffer) throw new X.UserError('The file went missing; try again.');
      filename = safeName(art.title, art.format);
      contentType = art.format === 'pdf' ? 'application/pdf' : 'application/epub+zip';
    } else {
      if (!art.html || !art.html.trim()) throw new X.UserError('There was nothing to send.');
      const r = await buildEpub(Object.assign({}, art, {includeImages}));
      buffer = r.buffer; filename = safeName(art.title, 'epub'); contentType = 'application/epub+zip';
      extra = {images:r.images, imagesFailed:r.imagesFailed, chapters:r.chapters};
    }

    // 3. email it
    await mail.sendToKindle(creds, {to:settings.kindleEmail, subject:art.title, filename, buffer, contentType});
    Object.assign(item, extra, {bytes:buffer.length, status:'sent'});
    await historyCol(user.uid).add(Object.assign({at:FieldValue.serverTimestamp(), words:art.words || null}, item));
    return Object.assign({ok:true, to:settings.kindleEmail}, item);
  } catch(e){
    const msg = e instanceof X.UserError ? e.message : `Something went wrong: ${e.message}`;
    if (!(e instanceof X.UserError)) console.error(e);
    await historyCol(user.uid).add({at:FieldValue.serverTimestamp(), title:(item && item.title) || d.url || d.fileName || 'Pasted text',
      source:(item && item.source) || d.url || d.fileName || 'Pasted text', status:'failed', error:msg}).catch(() => {});
    throw e;
  }
});

/* ---------- capture: the bookmarklet posts the page you're reading, straight from your browser ----------
   Sites that refuse cloud servers never see StuSend this way. The page is parked (gzipped) under a random id
   for up to an hour, and the app (signed in) picks it up with prepare({captureId}).                       */
const capture = onRequest({memory:'256MiB', timeoutSeconds:30}, async (req, res) => {
  if (req.method !== 'POST') return res.status(405).send('Use the StuSend bookmarklet.');
  const html = String((req.body && req.body.html) || '');
  const url = String((req.body && req.body.url) || '');
  if (!html || !/^https?:\/\//.test(url)) return res.status(400).send('Nothing to capture.');
  if (html.length > 15 * 1024 * 1024) return res.status(413).send('That page is too big.');
  const gz = zlib.gzipSync(Buffer.from(html, 'utf8'), {level:9});
  if (gz.length > 1000000) return res.status(413).send('That page is too big.');
  const id = crypto.randomUUID();
  await captureCol().doc(id).set({html:gz, url, at:Date.now()});
  // tidy away old captures
  const old = await captureCol().where('at', '<', Date.now() - 3600e3).limit(20).get();
  await Promise.all(old.docs.map(d => d.ref.delete()));
  const then = ['1', 'book'].includes(req.body.send) ? `&send=${req.body.send}` : '';
  res.redirect(303, `/?capture=${id}${then}`);
});

/* ---------- books: collect pages, then send them as one EPUB with a clickable contents page ----------
   stusend/data/users/{uid}/books/{bookId}                {title, pageCount, words, createdAt, updatedAt, lastSentAt}
   stusend/data/users/{uid}/books/{bookId}/pages/{pageId} {order, title, author, siteName, published, sourceUrl, lang, words, htmlGz}  */
const gz = html => zlib.gzipSync(Buffer.from(html, 'utf8'), {level:9});
const ungz = b => zlib.gunzipSync(b && b.toUint8Array ? Buffer.from(b.toUint8Array()) : b).toString('utf8');
const millis = t => t && t.toMillis ? t.toMillis() : t || null;
const bookOut = doc => { const b = doc.data(); return {id:doc.id, title:b.title, pageCount:b.pageCount || 0, words:b.words || 0, updatedAt:millis(b.updatedAt), lastSentAt:millis(b.lastSentAt)}; };
const pageMeta = doc => { const p = doc.data(); return {id:doc.id, title:p.title, author:p.author || null, siteName:p.siteName || null, sourceUrl:p.sourceUrl || null, words:p.words || 0, order:p.order}; };
const defaultBookTitle = () => 'Reading · ' + new Date().toLocaleDateString('en-GB', {day:'numeric', month:'short', timeZone:'Europe/London'});

async function getBook(uid, bookId){
  if (!bookId) throw new X.UserError('Which book?');
  const ref = booksCol(uid).doc(String(bookId));
  const snap = await ref.get();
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

const books = call({memory:'1GiB', timeoutSeconds:300}, async (d, user) => {
  const uid = user.uid;
  switch (d.action){
    case 'list': {
      const q = await booksCol(uid).orderBy('updatedAt', 'desc').get();
      return q.docs.map(bookOut);
    }
    case 'create': {
      const ref = await booksCol(uid).add({title:String(d.title || '').trim() || defaultBookTitle(), pageCount:0, words:0, createdAt:FieldValue.serverTimestamp(), updatedAt:FieldValue.serverTimestamp()});
      return bookOut(await ref.get());
    }
    case 'rename': {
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
      // to an existing book, or a new one
      let ref;
      if (d.bookId) ref = (await getBook(uid, d.bookId)).ref;
      else ref = booksCol(uid).doc();
      const art = d.prepared ? Object.assign({kind:'html'}, d.prepared) : await prepareFrom(d);
      if (art.kind === 'file') throw new X.UserError(`${art.format.toUpperCase()} files can't go into a book; send them on their own.`);
      if (d.title) art.title = String(d.title).trim() || art.title;
      if (d.author != null) art.author = String(d.author).trim() || null;
      if (d.bookId && art.sourceUrl && !d.force){
        const dup = await pagesCol(uid, ref.id).where('sourceUrl', '==', art.sourceUrl).limit(1).get();
        if (!dup.empty) return {duplicate:true, title:dup.docs[0].data().title};
      }
      const rec = pageRecord(art);
      const pref = pagesCol(uid, ref.id).doc();
      const batch = db.batch();
      if (!d.bookId) batch.set(ref, {title:String(d.newTitle || '').trim() || defaultBookTitle(), pageCount:0, words:0, createdAt:FieldValue.serverTimestamp(), updatedAt:FieldValue.serverTimestamp()});
      batch.set(pref, Object.assign(rec, {order:Date.now(), addedAt:FieldValue.serverTimestamp()}));
      batch.set(ref, {pageCount:FieldValue.increment(1), words:FieldValue.increment(rec.words), updatedAt:FieldValue.serverTimestamp()}, {merge:true});
      await batch.commit();
      return {ok:true, pageId:pref.id, book:bookOut(await ref.get())};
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
        await historyCol(uid).add(Object.assign({at:FieldValue.serverTimestamp(), words:b.words || null}, item));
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

/* ---------- settings ---------- */
const getSettings = call({}, async (d, user) => {
  const [s, k] = await Promise.all([settingsRef(user.uid).get(), secretRef(user.uid).get()]);
  const st = s.exists ? s.data() : {};
  return {kindleEmail:st.kindleEmail || '', gmailAddress:st.gmailAddress || '', defaultImages:st.defaultImages !== false, smtpHost:st.smtpHost || '', smtpPort:st.smtpPort || '',
    hasPassword:k.exists && !!k.data().gmailAppPassword, you:user.email};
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
    await secretRef(user.uid).set({gmailAppPassword:pw, updatedAt:FieldValue.serverTimestamp()});
  }
  if (d.clearPassword) await secretRef(user.uid).delete();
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
const history = call({}, async (d, user) => {
  const q = await historyCol(user.uid).orderBy('at', 'desc').limit(40).get();
  return q.docs.map(doc => { const x = doc.data(); return Object.assign({id:doc.id}, x, {at:x.at ? x.at.toMillis() : null}); });
});

exports.stusend = {prepare, send, capture, books, getSettings, saveSettings, test, history};
