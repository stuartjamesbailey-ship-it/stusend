// Runs the whole of StuSend on this computer, with a pretend database, mail server and Google, for trying out changes:
//   node test/local.js        then open http://localhost:5050
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
process.env.OWNER_HASH = require('crypto').createHash('sha256').update('me@example.com').digest('hex'); process.env.GCLOUD_PROJECT = 'test';
const F = require('./fake-firestore');
require('./fake-web');   // https://blocked.example.com turns StuSend away; any web scraper key with “good” in it works
require('../functions/lib/mail').sendToKindle = async () => {};
const TTS = require('../functions/lib/tts');
const wav = (sec, f) => { const n = 24000 * sec | 0, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.write('data', 36); b.writeUInt32LE(n * 2, 40); for (let i = 0; i < n; i++) b.writeInt16LE(Math.sin(i / 24000 * 6.283 * f) * 5000 * Math.abs(Math.sin(i / 2600)) | 0, 44 + i * 2); return b; };
const STARS = ['Aoede', 'Charon', 'Fenrir', 'Kore', 'Leda', 'Orus', 'Puck', 'Zephyr'];
global.asked = [];
TTS.deps.token = async () => 't';
const BQ = require('./fake-bigquery'), PL = require('./fake-prices');
TTS.deps.fetch = async (url, o) => {
  if (url.startsWith('https://bigquery.googleapis.com/')) return BQ.answer(url, o);
  if (url.startsWith('https://cloudbilling.googleapis.com/')) return PL.answer(url);
  if (url.endsWith('/voices')){
    if (process.env.NO_API) return {ok:false, status:403, json:async () => ({error:{message:'Cloud Text-to-Speech API has not been used in project before or it is disabled.', details:[{reason:'SERVICE_DISABLED'}]}})};
    return {ok:true, json:async () => ({voices:['en-GB', 'en-US', 'fr-FR', 'it-IT', 'es-ES'].flatMap(l => [...STARS.map((s, i) => ({name:`${l}-Chirp3-HD-${s}`, ssmlGender:i % 2 ? 'MALE' : 'FEMALE'})), ...['Wavenet-A', 'Wavenet-B', 'Standard-A', 'Standard-B', 'Neural2-A', 'Neural2-B', 'Neural2-C', ...(l === 'it-IT' ? [] : ['Studio-C', 'Studio-B'])].map(n => ({name:`${l}-${n}`, ssmlGender:n.endsWith('B') ? 'MALE' : 'FEMALE'}))]).concat((global.extraVoices || []).map(name => ({name, ssmlGender:'FEMALE'})))})};    // as at Google, there's no Italian studio voice
  }
  const b = JSON.parse(o.body); global.asked.push(b); await new Promise(ok => setTimeout(ok, Number(process.env.SLOW) || 60));
  return {ok:true, json:async () => ({audioContent:wav(b.input.text.length / 15, 140 + b.voice.name.length * 4).toString('base64')})};
};
// Gemini: free keys have "free" in them and paid ones "billed". /fake/gemini?daily=2 sets how many free requests a day, ?says=minute (once), daily or depleted
const GM = require('./fake-gemini'), GT = require('../functions/lib/gemini-tts'); GT.deps.fetch = async (...a) => { await new Promise(ok => setTimeout(ok, Number(process.env.SLOW) || 60)); return GM.fetch(...a); }; let once = 0;
const {stusend:S} = require('../functions/index.js');
const auth = {uid:'u1', token:{email:'me@example.com', email_verified:true}};
const run = (fn, data) => S[fn].run({data, auth});
const FAKE = {
  'firebase-app.js':'export const initializeApp = () => ({});',
  'firebase-auth.js':'export class GoogleAuthProvider {}; const a = {currentUser:{email:"me@example.com"}}; export const getAuth = () => a; export const onAuthStateChanged = (x, f) => setTimeout(() => f(a.currentUser), 10); export const signOut = () => {}; export const signInWithPopup = async () => {}; export const signInWithRedirect = async () => {};',
  'firebase-functions.js':`export const getFunctions = () => ({}); export const httpsCallable = (f, name) => async data => { const r = await fetch('/fn/' + name, {method:'POST', body:JSON.stringify(data)}); const j = await r.json(); if (j.error){ const e = new Error(j.error); e.details = j.details; throw e; } return {data:j.data}; };`
};
const types = {'.html':'text/html', '.js':'text/javascript', '.svg':'image/svg+xml', '.png':'image/png', '.webmanifest':'application/manifest+json'};
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let body = ''; req.on('data', c => body += c).on('end', async () => {
    if (u.pathname.startsWith('/fn/')){
      try { const data = await run(u.pathname.slice(4).replace('stusend-', ''), JSON.parse(body)); res.end(JSON.stringify({data})); }
      catch(e){ res.end(JSON.stringify({error:e.message, details:e.details})); }
      return;
    }
    if (u.pathname === '/api/app'){
      req.body = JSON.parse(body || '{}'); req.get = h => req.headers[h.toLowerCase()];
      res.set = (k, v) => { res.setHeader(k, v); return res; }; res.status = c => { res.statusCode = c; return res; }; res.json = j => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(j)); return res; };
      return S.app(req, res);
    }
    if (u.pathname === '/fake/google'){                                       // what Google's own figures say: off, waiting or ok
      const k = TTS.monthKey(), was = TTS.monthKey(new Date(Date.parse(k + '-01T12:00:00Z') - 5 * 86400e3)); BQ.state = u.search.slice(1); BQ.upto = Date.now() - 5 * 3600e3; require('../functions/lib/google-figures').forget();
      const C = ['F977-2280-6F1B', 'Count of characters for Chirp3-HD voices', 'count'], N = ['9D01-5995-B545', 'Count of characters for using standard voices', 'count'];
      BQ.rows = [[k + '-01', ...C, '77', '0'], [was + '-28', ...C, '11288', '0'], [was + '-28', ...N, '40', '0'], [was + '-27', ...C, '12', '0']];
      await F.db.doc('users/u1/stuschedule/settings').set({billing:{on:1, limit:5}}); await F.db.doc('users/u1/stuschedule/billing').set({last:{at:Date.now() - 11 * 3600e3, cost:.12, limit:5, currency:'GBP', since:was + '-01T08:00:00Z', action:'none'}}); return res.end();
    }
    if (u.pathname === '/fake/spend'){ await F.db.doc(`stusend/data/users/u1/usage/${TTS.monthKey()}`).set(Object.fromEntries([...u.searchParams].map(([k, v]) => [k, Number(v)]))); return res.end(); }   // pretend this much has been used: /fake/spend?hd=900000&basic=5
    if (u.pathname === '/fake/news'){                                         // Google changes a price and brings out some voices, and it's time to look again: /fake/news, then open the page
      const ref = F.db.doc('stusend/data/users/u1/watch/google'), s = await ref.get(); if (s.exists) await ref.update({next:0});
      PL.skus = Object.assign({}, PL.skus, {'F977-2280-6F1B':['Count of characters for Chirp3-HD voices', 5e5, 32.5], 'AAAA-BBBB-CCCC':['Count of characters for Chirp 4 HD voices', 1e6, 40]}); global.extraVoices = ['it-IT-Studio-A', 'en-GB-Chirp4-HD-Kore', 'en-GB-Neural2-D', 'en-GB-Neural2-F']; return res.end();
    }
    if (u.pathname === '/fake/gemini'){ const q = u.searchParams; if (q.get('daily')) GM.daily = Number(q.get('daily')); const w = q.get('says'); once = 1; GM.says = !w ? null : ({free}) => w === 'minute' ? once-- > 0 && GM.quota('Minute', true, 3, 2) : w === 'daily' ? free && GM.quota('Day', true, 10, 27) : w === 'depleted' ? (free ? GM.quota('Day', true, 10, 27) : GM.depleted) : null; return res.end(JSON.stringify(GM.asked.map(a => [/free/.test(a.key) ? 'free' : 'paid', a.model, a.body]))); }
    if (u.pathname === '/fake/asked') return res.end(JSON.stringify(global.asked));
    if (u.pathname === '/fake/prices'){ PL.state = u.search.slice(1); return res.end(); }                        // Google's price list: ok, off or down
    if (u.pathname.startsWith('/fake/')){ res.setHeader('Content-Type', 'text/javascript'); return res.end(FAKE[u.pathname.slice(6)] || ''); }
    // a newer version of the Android app, for trying its own update button (android/try.sh)
    if (u.pathname === '/release') return res.end(JSON.stringify({tag_name:'audio-v2', assets:[{name:'StuSend-Audio.apk', size:fs.statSync(process.env.NEW_APK).size, browser_download_url:`http://${req.headers.host}/release.apk`}]}));
    if (u.pathname === '/release.apk') return fs.createReadStream(process.env.NEW_APK).pipe(res);
    const f = path.join(__dirname, '../public', u.pathname === '/' ? 'index.html' : u.pathname);
    if (!fs.existsSync(f)){ res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', types[path.extname(f)] || 'application/octet-stream');
    let d = fs.readFileSync(f); if (f.endsWith('index.html')) d = d.toString().replace(/https:\/\/www\.gstatic\.com\/firebasejs\/[\d.]+\//, '/fake/');
    res.end(d);
  });
});
async function seed(){
  const add = (title, html, extra) => run('books', {action:'addPage', bookId:'inbox', prepared:Object.assign({title, html, lang:'en'}, extra)});
  await run('saveSettings', {kindleEmail:'me@kindle.com', gmailAddress:'me@gmx.com', gmailAppPassword:'x'});
  const p = (n, t) => Array.from({length:n}, (_, i) => `<p>${t} Paragraph ${i + 1} goes on for a little while so that there is something to read.</p>`).join('');
  await add('How the night train came back', p(9, 'Sleeper trains are returning across Europe after decades of decline.'), {siteName:'Example News', sourceUrl:'https://example.com/night-train'});
  await add('Les marchés de Noël de Strasbourg', p(4, 'Les marchés ouvrent fin novembre et durent jusqu’à la veille de Noël dans toute la ville.'), {siteName:'Exemple', lang:'fr', sourceUrl:'https://example.com/noel'});
  await add('Presenter notes', '<h2>Opening</h2><ul><li>Welcome everyone</li><li>Fire exits</li></ul><p>Then hand over to the first speaker.</p>');
  const b = await run('books', {action:'create', title:'A week in Puglia', type:'audio'});
  const ids = [];
  for (const [t, h] of [['Trains from Bari airport', '<p>The airport train leaves twice an hour and takes about fifteen minutes to reach the centre.</p><figure><figcaption>The platform at Bari Centrale</figcaption></figure><p>Buy your ticket before you board.</p>'], ['Lecce in a day', p(6, 'Start early in the old town, before the heat.')],
    ['At the table', '<h2>Ordering</h2><p>Vorrei un tavolo per due, per favore.</p><p>I would like a table for two, please.</p><p>Il conto, per favore.</p><p>The bill, please.</p>']]) ids.push((await add(t, h)).pageId);
  await run('books', {action:'movePages', bookId:'inbox', pageIds:ids, toBookId:b.id});
  await run('books', {action:'arrange', bookId:b.id, chapters:[{id:'c1', title:'Getting around'}, {id:'c2', title:'Useful Italian'}], pages:[{id:ids[0], chapterId:'c1'}, {id:ids[1], chapterId:'c1'}, {id:ids[2], chapterId:'c2'}]});
  await run('books', {action:'set', bookId:b.id, audio:{source:'cloud'}});
  const t = await run('books', {action:'create', title:'Reading · 28 Dec', type:'text'});
  const x = await add('A long read about maps', p(12, 'Old maps say as much about their makers as about the land.')); await run('books', {action:'movePages', bookId:'inbox', pageIds:[x.pageId], toBookId:t.id});
}
seed().then(() => server.listen(Number(process.env.PORT) || 5050, () => console.log('http://localhost:' + (process.env.PORT || 5050))));
