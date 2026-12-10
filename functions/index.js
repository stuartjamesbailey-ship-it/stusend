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
const {buildEpub, safeName} = require('./lib/epub');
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
    let art = d.prepared ? Object.assign({kind:'html'}, d.prepared) : await prepareFrom(d);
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
  res.redirect(303, `/?capture=${id}${req.body.send === '1' ? '&send=1' : ''}`);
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

exports.stusend = {prepare, send, capture, getSettings, saveSettings, test, history};
