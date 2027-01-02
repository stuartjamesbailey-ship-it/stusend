/* StuSend: everything to do with listening. Audio books and Quick audio become a script (lib/speech.js), which is read by
   Google's classic cloud voices (lib/tts.js), by Gemini (gemini-keys.js and lib/gemini-tts.js), both asked for by the website or the Android app, or by the phone's own voices (the Android app).
   No audio is ever stored: it goes straight back to whoever asked, and only the number of characters used is written down.      */
const crypto = require('crypto');
const X = require('./lib/extract');
const SP = require('./lib/speech');
const TTS = require('./lib/tts');
const AL = require('./lib/allowance');
const PR = require('./lib/prices');
const WA = require('./lib/watch');
const GV = require('./lib/gemini-voices');
const {figures} = require('./lib/google-figures');

const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PAIR_MINUTES = 15, ALLOW_DAYS = 7;

module.exports = ({db, FieldValue, call, onRequest, settingsRef, booksCol, pagesCol, keysCol, keyHash, isAllowed, helpers}) => {
  const jobsCol = uid => db.collection(`stusend/data/users/${uid}/jobs`);
  const usageRef = uid => db.doc(`stusend/data/users/${uid}/usage/${TTS.monthKey()}`);
  const watchRef = uid => db.doc(`stusend/data/users/${uid}/watch/google`);
  const allowCol = uid => db.collection(`stusend/data/users/${uid}/allow`);
  const pairCol = () => db.collection('stusend/pair/items');
  const NOW = () => FieldValue.serverTimestamp();
  const {getBook, fullPages, loadPage, bookOut, bookAudio, ungz, millis, cleanVoice, cleanBoxes, boxesIn, packBoxes, pageRecord, sanitise, gem} = helpers;

  async function state(uid){
    const s = await settingsRef(uid).get(), st = s.exists ? s.data() : {};
    const phoneApp = st.phoneApp || null;
    return {settings:SP.audioSettings(st.audio), phoneApp, phoneVoices:(phoneApp && phoneApp.voices) || []};
  }
  /* Google's list of classic voices, for the types whose defaults come from it. It's kept for 12 hours; books the phone reads don't need it. With the
     classic voices switched off, nothing at all is asked of Google's Text-to-Speech, not even this */
  const cloudList = (source, settings) => source === 'phone' || settings.classic === false ? [] : TTS.listVoices().catch(() => []);
  // this month's count: how each of the four pots stands, what's been spent past them, and what used it
  async function usage(uid, settings){
    settings = settings || (await state(uid)).settings;
    const al = settings.allowance, [s, gemini] = await Promise.all([usageRef(uid).get(), gem.standing(uid, settings)]), u = s.exists ? s.data() : {};
    return {month:TTS.monthKey(), pots:AL.standing(u, al), warn:al.warn, stop:al.stop, used:Object.fromEntries(AL.KEYS.map(k => [k, u[k] || 0])), spent:AL.cost(u, al), samples:u.samples || 0, books:u.books || 0,
      changed:(s.exists && millis(s.updateTime)) || null, recent:u.recent || [], classic:settings.classic, gemini};              // changed: when the count last moved, from the database's own record
  }

  /* ---------- scripts ---------- */
  const asPage = doc => { const x = doc.data(); return {id:doc.id, title:x.title, lang:x.lang, chapterId:x.chapterId || null, audio:x.audio || {}, html:ungz(x.htmlGz), boxes:boxesIn(x)}; };
  async function bookScript(uid, bookId){
    const {snap} = await getBook(uid, bookId), st = await state(uid), b = snap.data();
    const [full, cloudVoices] = await Promise.all([fullPages(uid, snap), cloudList(bookAudio(b.audio).source, st.settings)]), pages = full.map(asPage);
    return {book:b, script:SP.buildScript({title:b.title, audio:bookAudio(b.audio), chapters:b.chapters || []}, pages, st.settings, {phoneVoices:st.phoneVoices, cloudVoices})};
  }
  const revOf = page => SP.hash(page.html + JSON.stringify(page.boxes || (page.audio || {}).marks || ''));
  async function onePage(uid, bookId, pageId){
    const [{snap}, st] = await Promise.all([getBook(uid, bookId), state(uid)]);
    const {pref, data} = await loadPage(uid, snap.id, pageId);
    const b = snap.data(), a = bookAudio(b.audio), page = Object.assign(asPage(await pref.get()), {title:data.title});
    const chapter = (b.chapters || []).find(c => c.id === data.chapterId);
    const r = SP.readPage(page, {source:a.source, bookVoice:a.voice, chapterVoice:chapter && chapter.voice, settings:st.settings, phoneVoices:st.phoneVoices, cloudVoices:await cloudList(a.source, st.settings)});
    return {id:pref.id, rev:revOf(page), title:data.title, voice:page.audio.voice || null, lang:page.audio.lang || null, source:a.source, gap:a.gap, chapterVoice:(chapter && chapter.voice) || null, bookVoice:a.voice || null,
      boxes:r.boxes.map(({text, from_, to_, locale, ...x}) => x)};
  }

  /* ---------- past the stop ----------
     Once a job would take a pot past the stop percentage, StuSend only carries on if the override has been pressed for that job. That leaves a one-job
     allowance: stusend/data/users/{uid}/allow/{id} → {left:{hd:n, …}, at}, which is exactly as many characters as the job needs, and is used up as it's read. */
  const fresh = s => s && s.exists && s.data().at > Date.now() - ALLOW_DAYS * 86400e3;
  async function allowJob(uid, need){
    const ref = await allowCol(uid).add({left:need, at:Date.now()});
    const old = await allowCol(uid).where('at', '<', Date.now() - ALLOW_DAYS * 86400e3).limit(20).get();
    await Promise.all(old.docs.map(x => x.ref.delete()));
    return ref.id;
  }
  const allowDone = (uid, id) => id ? allowCol(uid).doc(String(id)).delete().catch(() => {}) : null;
  // how much of each pot a job needs: from the characters in each voice, or else from the whole book
  async function needs(uid, d){
    if (!d.voices) return (await bookScript(uid, d.bookId)).script.total.cloud;
    const need = {};
    for (const [name, n] of Object.entries(d.voices).slice(0, 500)){ const k = SP.cloudTier(name); if (Number(n) > 0) need[k] = (need[k] || 0) + Math.min(1e9, Math.round(Number(n))); }
    return need;
  }
  function stopped(al, q, left){
    const names = q.pots.filter(p => p.stop).map(p => p.name).join(' and ');
    if (left) return 'That’s more than the one job you allowed. Make it again and StuSend will ask you about the rest.';
    return `That would take ${names} past ${al.stop}% of this month’s free characters, where StuSend is set to stop. Make it again on the website and it will ask whether to allow this one job.`;
  }

  /* ---------- reading aloud ----------
     Classic voices and Gemini's go their own ways, and never through each other's. Most requests are all one or the other; the phone can send a few
     pieces that change partway, and those are read in turn and joined up. */
  async function speak(uid, list, o = {}){
    const items = (Array.isArray(list) ? list : []).slice(0, 60).map(it => Object.assign({}, it, {engine:'cloud', name:String(it.name || ''), text:String(it.text || '').trim()})).filter(it => it.text);
    if (!items.some(it => SP.cloudTier(it.name) === 'gemini')) return classic(uid, list, o);
    const {settings} = await state(uid), got = [];
    for (const run of SP.runsOf(items)){
      if (SP.cloudTier(run[0].name) !== 'gemini'){ got.push(await classic(uid, run, o)); continue; }
      const mine = run.map(it => { const name = SP.nameOf(it.name), speed = Number(it.speed) || 1; if (!/^[\w.-]{2,100}$/.test(name)) throw new X.UserError('StuSend doesn’t know that voice.');
        return {name, text:it.text, speed, gap:Number(it.gap) || 0, model:it.model, style:String(it.style ?? GV.styleOf(o.style || settings.gemini.style, speed)).slice(0, 300)}; });
      const shared = GV.group(mine, o.patient ? {max:2500, most:20} : {}), sets = [...new Set(shared.map(x => x.g))].map(g => shared.filter(x => x.g === g));
      if (sets.length > 1 && !o.patient) throw new X.UserError('That’s more than one Gemini request at a time.');        // each one is kept as it's made, so none is ever paid for twice
      for (const set of sets){ const r = await gem.speak(uid, set, Object.assign({settings}, o)); if (!r.mp3){ if (o.patient) throw new X.UserError(r.message); return r; } got.push(r); }
    }
    if (got.length === 1) return got[0];
    let ms = 0; const starts = got.flatMap(r => { const s = r.starts.map(x => x + ms); ms += r.ms; return s; });
    return {mp3:Buffer.concat(got.map(r => r.mp3)), starts, ms, paid:got.some(r => r.paid)};
  }
  const switchedOff = 'The classic cloud voices are switched off in Settings, under Voice engine, so StuSend hasn’t asked for any.';
  /* ---------- the classic voices, with the allowance checked first ---------- */
  async function classic(uid, list, {allow, sample, title, from} = {}){
    const items = (Array.isArray(list) ? list : []).slice(0, 60).map(it => ({name:String(it.name || ''), text:String(it.text || '').trim(), speed:Number(it.speed) || 1, gap:Number(it.gap) || 0})).filter(it => it.text);
    if (!items.length) throw new X.UserError('There was nothing to read.');
    if (items.reduce((a, it) => a + it.text.length, 0) > 12000 && items.length > 1) throw new X.UserError('That’s too much to read in one go.');
    const add = {};
    for (const it of items){
      const t = SP.cloudTier(it.name);
      if (!AL.POTS[t] || !/^[a-z]{2,3}-[A-Z]{2}-[\w-]+$/.test(it.name)) throw new X.UserError('StuSend doesn’t know that voice.');
      add[t] = (add[t] || 0) + it.text.length;
    }
    from = from || 'website';
    const set = (await state(uid)).settings; if (set.classic === false) throw new X.UserError(switchedOff);
    const al = set.allowance, gref = allow ? allowCol(uid).doc(String(allow)) : null, ref = usageRef(uid), what = sample ? 'samples' : 'books';        // so Settings can say what used it
    const chars = o => Object.values(o).reduce((a, n) => a + n, 0);
    // count it before asking Google, so two devices at once can't slip past the limit between them
    await db.runTransaction(async t => {
      const [s, g] = [await t.get(ref), gref ? await t.get(gref) : null], q = AL.quote(s.exists ? s.data() : {}, add, al), left = fresh(g) ? g.data().left : null;
      if (q.stopped && !(left && Object.keys(add).every(k => (left[k] || 0) >= add[k]))) throw new X.UserError(stopped(al, q, left));
      if (left) t.update(gref, {left:Object.fromEntries(Object.entries(left).map(([k, n]) => [k, Math.max(0, n - (add[k] || 0))]))});
      // and what it was for. A book takes many goes, so ones close together are kept as one line
      const recent = ((s.exists && s.data().recent) || []).slice(), at = Date.now(), last = recent[0], name = String(title || (sample ? 'A voice sample' : 'An audio book')).slice(0, 120);
      if (last && last.title === name && last.from === from && at - last.at < 30 * 60e3) recent[0] = Object.assign({}, last, {n:last.n + chars(add), at}, q.stopped ? {allowed:true} : {});
      else recent.unshift(Object.assign({at, since:at, n:chars(add), title:name, from}, q.stopped ? {allowed:true} : {}));
      t.set(ref, Object.assign(Object.fromEntries([...Object.entries(add), [what, chars(add)]].map(([k, n]) => [k, FieldValue.increment(n)])), {recent:recent.slice(0, 30)}), {merge:true});
    });
    const done = {};
    try { return await TTS.readAloud(items, it => { const t = SP.cloudTier(it.name); done[t] = (done[t] || 0) + it.text.length; }); }
    catch(e){
      // give back whatever Google never read
      const unread = chars(add) - chars(done), back = Object.fromEntries(Object.entries(add).map(([k, n]) => [k, FieldValue.increment(-(n - (done[k] || 0)))]));
      back[what] = FieldValue.increment(-unread);
      await db.runTransaction(async t => {
        const s = await t.get(ref), g = gref ? await t.get(gref) : null, recent = ((s.exists && s.data().recent) || []).slice(), i = recent.findIndex(r => r.from === from && r.n >= unread && r.title === String(title || (sample ? 'A voice sample' : 'An audio book')).slice(0, 120));
        if (i >= 0) recent[i] = Object.assign({}, recent[i], {n:recent[i].n - unread});
        t.set(ref, Object.assign(back, {recent:recent.filter(r => r.n > 0)}), {merge:true});
        if (fresh(g)) t.update(gref, {left:Object.fromEntries(Object.entries(g.data().left).map(([k, n]) => [k, n + (add[k] || 0) - (done[k] || 0)]))});
      }).catch(() => {});
      throw e;
    }
  }

  /* ---------- the queue for the Android app ---------- */
  const jobOut = doc => { const j = doc.data(); return {id:doc.id, kind:j.kind, title:j.title, bookId:j.bookId || null, pageId:j.pageId || null, status:j.status, error:j.error || null, at:millis(j.at), doneAt:millis(j.doneAt)}; };
  async function listJobs(uid){
    const q = await jobsCol(uid).orderBy('at', 'desc').limit(40).get();
    const old = q.docs.filter(d => ['done', 'cancelled'].includes(d.data().status) && millis(d.data().doneAt) < Date.now() - 7 * 86400e3);
    old.forEach(d => d.ref.delete().catch(() => {}));
    return q.docs.filter(d => !old.includes(d)).map(jobOut);
  }
  async function dropJobs(uid, test){
    const q = await jobsCol(uid).where('status', 'in', ['queued', 'making', 'failed']).get();
    await Promise.all(q.docs.filter(d => test(d.data())).map(d => d.ref.delete()));
  }
  async function queue(uid, d){
    let rec;
    if (d.kind === 'quick'){
      const bookId = String(d.bookId || 'inbox'), {pref, data} = await loadPage(uid, bookId, d.pageId), {settings} = await state(uid);
      if (!d.force){
        // Quick audio only reads English; anything else needs an audio book, where the voices can be chosen
        const known = [...new Set(['en', ...settings.languages.map(l => l.code), 'fr', 'it', 'es', 'de', 'pt'])];
        const text = SP.paragraphs(ungz(data.htmlGz)).map(p => p.t).join('\n').slice(0, 6000), lang = text.length < 60 ? 'en' : SP.detect(text, known, 'en');
        if (lang !== 'en') return {notEnglish:true, language:SP.LANGS[lang].name, title:data.title};
      }
      if (quickSource(settings) === 'cloud'){
        // the website makes this one itself, so there's nothing for the phone to do
        await dropJobs(uid, j => j.kind === 'quick' && j.pageId === pref.id);
        return {here:true, pageId:pref.id, title:data.title};
      }
      rec = {kind:'quick', bookId, pageId:pref.id, title:data.title};
    } else {
      const {snap} = await getBook(uid, d.bookId);
      if (!snap.data().pageCount) throw new X.UserError('That book has no pages yet.');
      rec = {kind:'book', bookId:snap.id, title:snap.data().title, allow:d.allow ? String(d.allow) : null};
    }
    await dropJobs(uid, j => j.kind === rec.kind && j.bookId === rec.bookId && (j.pageId || null) === (rec.pageId || null));
    const ref = await jobsCol(uid).add(Object.assign(rec, {status:'queued', at:NOW()}));
    return {ok:true, job:jobOut(await ref.get()), connected:!!(await state(uid)).phoneApp};
  }
  /* Quick audio: one page in English, by whichever type of voice is chosen for it in Settings. Phone voices go through the queue; the others are made by
     the website. A job already in the queue stays with the phone, even if that choice has changed since. */
  const quickSource = settings => settings.quickVoice && SP.typeOf(settings.quickVoice) !== 'phone' ? 'cloud' : 'phone';
  async function quickScript(uid, bookId, pageId, source){
    const st = await state(uid), [{pref, data}, cloudVoices] = await Promise.all([loadPage(uid, bookId, pageId), cloudList(source, st.settings)]);
    const page = {id:pref.id, title:data.title, lang:'en', audio:{}, html:ungz(data.htmlGz)};
    return SP.buildScript({title:data.title, audio:{}}, [page], st.settings, {phoneVoices:st.phoneVoices, cloudVoices, quick:source});
  }
  async function jobScript(uid, id){
    const s = await jobsCol(uid).doc(String(id)).get();
    if (!s.exists) throw new X.UserError('That’s no longer waiting to be made.');
    const j = s.data();
    if (j.kind === 'book') return (await bookScript(uid, j.bookId)).script;
    return quickScript(uid, j.bookId, j.pageId, 'phone');
  }
  async function jobStatus(uid, d){
    const ref = jobsCol(uid).doc(String(d.id)), s = await ref.get();
    if (!s.exists) return {gone:true};
    const j = s.data(), status = ['queued', 'making', 'done', 'failed'].includes(d.status) ? d.status : 'failed';
    await ref.update({status, error:status === 'failed' ? String(d.error || 'Something went wrong').slice(0, 300) : null, ...(status === 'done' ? {doneAt:NOW()} : {})});
    if (status === 'done'){
      await allowDone(uid, j.allow);
      const target = j.kind === 'book' ? booksCol(uid).doc(j.bookId) : pagesCol(uid, j.bookId).doc(j.pageId);
      await target.update(j.kind === 'book' ? {lastMadeAt:NOW()} : {madeAt:NOW()}).catch(() => {});
    }
    return {ok:true};
  }

  /* ---------- has Google changed anything? ----------
     Asked each time StuSend is opened, but Google's only looked at once a day (or when force is set). See lib/watch.js */
  async function watch(uid, force){
    const ref = watchRef(uid), now = Date.now();
    const {w, skip} = await db.runTransaction(async t => {
      const s = await t.get(ref), w = s.exists ? s.data() : null;
      if (w && (now - (w.trying || 0) < 60e3 || (!force && now < (w.next || 0)))) return {w, skip:true};            // trying: another device is in the middle of it
      t.set(ref, {trying:now}, {merge:true}); return {w};
    });
    if (skip) return WA.out(w);
    const [{settings}, k] = await Promise.all([state(uid), gem.keysOf(uid)]), r = await WA.check({was:w, settings, geminiKey:k.free || k.ai, now});
    await ref.set(r);
    return WA.out(r);
  }
  async function closeNews(uid, ids){
    const ref = watchRef(uid), list = (Array.isArray(ids) ? ids : []).map(String);
    return db.runTransaction(async t => { const s = await t.get(ref); if (!s.exists) return WA.out({}); const news = (s.data().news || []).map(n => list.includes(n.id) ? Object.assign({}, n, {closed:true}) : n); t.update(ref, {news}); return WA.out(Object.assign({}, s.data(), {news})); });
  }

  /* ---------- settings ---------- */
  const ref01 = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
  const refs = list => [...new Set((Array.isArray(list) ? list : []).map(cleanVoice).filter(Boolean))].slice(0, 500);
  function cleanSettings(d){
    d = SP.audioSettings(Object.assign({}, d, {v:d.v || 4, languages:Array.isArray(d.languages) ? d.languages : []}));      // a page that's been open since before an update sends them the old way
    const langs = [], seen = new Set();
    for (const l of d.languages){
      const L = l && SP.LANGS[l.code]; if (!L || seen.has(l.code)) continue; seen.add(l.code);
      langs.push({code:l.code, locale:[L.locale, ...L.alt].includes(l.locale) ? l.locale : L.locale, speed:ref01(l.speed, .5, 2, 1), main:l.main === 'm' ? 'm' : 'f',
        ...Object.fromEntries(SP.SLOTS.map(k => { const v = cleanVoice(l[k]); return [k, v && !v.includes('@') && SP.typeOf(v) === k.slice(0, -1) ? v : null]; }))});
    }
    return {v:4, type:SP.TYPES.includes(d.type) ? d.type : 'hd', classic:d.classic, gemini:d.gemini, languages:langs, quickVoice:cleanVoice(d.quickVoice), starred:refs(d.starred), hidden:refs(d.hidden),
      notes:(Array.isArray(d.notes) ? d.notes : []).slice(0, 300).map(n => ({v:cleanVoice(n && n.v), note:String(n && n.note || '').trim().slice(0, 60)})).filter(n => n.v && n.note), allowance:AL.clean(d.allowance),
      pron:(Array.isArray(d.pron) ? d.pron : []).slice(0, 300).map(p => ({from:String(p.from || '').trim().slice(0, 80), to:String(p.to || '').trim().slice(0, 120), lang:SP.LANGS[p.lang] ? p.lang : null})).filter(p => p.from && p.to)};
  }
  const appOut = a => a ? {device:a.device || 'Your phone', version:a.version || null, seenAt:millis(a.seenAt), voices:(a.voices || []).length} : null;

  const audio = call({memory:'1GiB', timeoutSeconds:540}, async (d, user) => {
    const uid = user.uid;
    switch (d.action){
      case 'settings': {
        const st = await state(uid), u = await usage(uid, st.settings);
        return {settings:st.settings, phoneVoices:st.phoneVoices, app:appOut(st.phoneApp), appSettings:await appSettings(uid), usage:u, langs:SP.LANGS};
      }
      case 'saveSettings': {
        const was = (await state(uid)).settings, s = SP.audioSettings(cleanSettings(Object.assign({allowance:was.allowance, classic:was.classic, gemini:was.gemini}, d.settings)));
        await settingsRef(uid).set({audio:s}, {merge:true});
        return {settings:s, usage:await usage(uid, s)};
      }
      case 'voices': return (await state(uid)).settings.classic === false ? [] : TTS.listVoices();
      case 'geminiVoices': return gem.voices(uid);
      case 'geminiKey': {
        const r = await gem.saveKey(uid, d); let {settings:s} = await state(uid);
        if (d.slot === 'paid' && d.remove && (s.gemini.fallback || s.gemini.textFallback)){ s = SP.audioSettings(Object.assign({}, s, {gemini:Object.assign({}, s.gemini, {fallback:false, textFallback:false})})); await settingsRef(uid).set({audio:s}, {merge:true}); }   // a new paid key has to be switched on afresh
        return Object.assign(r, {gemini:s.gemini, usage:await usage(uid)});
      }
      case 'toppedUp': await gem.toppedUp(uid); return usage(uid);
      case 'usage': return usage(uid);
      case 'google': return figures(db, uid);
      case 'prices': return PR.check();
      case 'watch': return watch(uid, !!d.force);
      case 'closeNews': return closeNews(uid, d.ids);
      case 'quote': {
        // what a job would do to the pots. allow: the override's been pressed, so let this one job through
        const need = await needs(uid, d), {settings} = await state(uid), u = await usage(uid, settings), cost = AL.quote(u.used, need, settings.allowance);
        return {cost, usage:u, allow:d.allow && cost.stopped ? await allowJob(uid, need) : null};
      }
      case 'count': {
        // how much there is to read, and what it would cost
        const {script} = await bookScript(uid, d.bookId), {settings} = await state(uid), u = await usage(uid, settings);
        return {total:script.total, pages:script.pages, chapters:script.chapters, files:script.files.length, usage:u, cost:AL.quote(u.used, script.total.cloud, settings.allowance)};
      }
      case 'script': {
        if (d.pageId){ const s = await quickScript(uid, 'inbox', d.pageId, 'cloud'); return {files:s.files, total:s.total}; }
        const {book, script} = await bookScript(uid, d.bookId);
        if (book.audio && book.audio.source !== 'cloud') throw new X.UserError('Books that use phone voices are made by the Android app.');
        return {files:script.files, total:script.total};
      }
      case 'page': return onePage(uid, d.bookId, d.pageId);
      case 'setPage': {
        // the boxes as they now stand: words, voices, gaps and all
        const {snap} = await getBook(uid, d.bookId), {pref, data} = await loadPage(uid, snap.id, d.pageId), page = asPage(await pref.get());
        if (d.rev && d.rev !== revOf(page)) throw new X.UserError('This page has been changed somewhere else since you opened it. Go back to the book and open it again.');
        const upd = {audio:{voice:cleanVoice(d.voice), lang:SP.LANGS[d.lang] ? d.lang : null}};
        const title = String(d.title || '').trim(); if (title) upd.title = title.slice(0, 300);
        if (Array.isArray(d.boxes)){
          const r = SP.saveBoxes(page, cleanBoxes(d.boxes), sanitise);
          if (!r.boxes.length) throw new X.UserError('A page needs at least one sentence. To get rid of it, delete the page from the book.');
          let packed = data.htmlGz;
          if (r.html !== page.html){ const rec = pageRecord(Object.assign({}, data, {html:r.html})); packed = upd.htmlGz = rec.htmlGz; upd.words = rec.words; }
          upd.boxesGz = packBoxes(r.boxes, packed);
        }
        await pref.update(upd);
        if (upd.words != null && upd.words !== data.words) await snap.ref.update({words:FieldValue.increment(upd.words - (data.words || 0)), updatedAt:NOW()});
        return onePage(uid, d.bookId, d.pageId);
      }
      case 'speak': { const r = await speak(uid, d.items, {allow:d.allow, sample:!!d.sample, title:d.title}); return !r.mp3 ? r : {paid:!!r.paid, mp3:r.mp3.toString('base64'), starts:r.starts, ms:r.ms}; }
      case 'made': {
        if (d.pageId){ await pagesCol(uid, 'inbox').doc(String(d.pageId)).update({madeAt:NOW()}).catch(() => {}); await allowDone(uid, d.allow); return {ok:true}; }
        const {ref} = await getBook(uid, d.bookId); await ref.update({lastMadeAt:NOW()}); await allowDone(uid, d.allow); return bookOut(await ref.get());
      }
      case 'queue': return queue(uid, d);
      case 'jobs': return listJobs(uid);
      case 'cancel': { await jobsCol(uid).doc(String(d.id)).delete(); return {ok:true}; }
      case 'pair': {
        // a short-lived code that lets the Android app in; it can only be used once
        const code = Array.from(crypto.randomBytes(8), b => CODE_LETTERS[b % CODE_LETTERS.length]).join('');
        await pairCol().doc(code).set({uid, email:user.email, at:Date.now()});
        const old = await pairCol().where('at', '<', Date.now() - PAIR_MINUTES * 60e3).limit(20).get();
        await Promise.all(old.docs.map(x => x.ref.delete()));
        return {code, minutes:PAIR_MINUTES};
      }
      case 'unpair': {
        const {phoneApp} = await state(uid);
        if (phoneApp && phoneApp.key) await keysCol().doc(phoneApp.key).delete().catch(() => {});
        await settingsRef(uid).set({phoneApp:FieldValue.delete()}, {merge:true});
        return {ok:true};
      }
      default: throw new X.UserError('Unknown audio action.');
    }
  });

  // the Android app's settings: saves any it sends, and gives back what's kept → {auto}
  async function appSettings(uid, given){
    if (given && typeof given.auto === 'boolean') await settingsRef(uid).set({appSettings:{auto:given.auto}}, {merge:true});
    const s = await settingsRef(uid).get(); return (s.exists && s.data().appSettings) || {};
  }

  /* ---------- what the Android app talks to: POST /api/app with its own key ---------- */
  const app = onRequest({memory:'1GiB', timeoutSeconds:180}, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const fail = (code, message, extra) => res.status(code).json(Object.assign({error:message}, extra));
    if (req.method !== 'POST') return fail(405, 'This is for the StuSend Android app.');
    const d = req.body || {};
    try {
      if (d.action === 'pair'){
        const code = String(d.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const ref = pairCol().doc(code || 'none');
        const p = await db.runTransaction(async t => { const s = await t.get(ref); if (!s.exists) return null; t.delete(ref); return s.data(); });
        if (!p || p.at < Date.now() - PAIR_MINUTES * 60e3 || !isAllowed(p.email)) return fail(403, 'That code has run out. Tap Connect in StuSend’s Settings to get a new one.');
        const {phoneApp} = await state(p.uid);
        if (phoneApp && phoneApp.key) await keysCol().doc(phoneApp.key).delete().catch(() => {});
        const key = crypto.randomBytes(32).toString('base64url'), id = keyHash(key), device = String(d.device || 'Your phone').slice(0, 60);
        await keysCol().doc(id).set({uid:p.uid, email:p.email, kind:'app', device, at:NOW()});
        await settingsRef(p.uid).set({phoneApp:{key:id, device, seenAt:NOW()}}, {merge:true});
        return res.json({key, email:p.email});
      }
      const key = (/^Bearer (.+)$/.exec(req.get('authorization') || '') || [])[1];
      const k = key ? await keysCol().doc(keyHash(key)).get() : null;
      if (!k || !k.exists || k.data().kind !== 'app' || !isAllowed(k.data().email)) return fail(401, 'This phone is no longer connected. Tap Connect in StuSend’s Settings.');
      const uid = k.data().uid;
      switch (d.action){
        case 'hello': {
          // the app says which voices the phone has, so they can be chosen on the website
          const voices = (Array.isArray(d.voices) ? d.voices : []).filter(v => v && v.name && SP.LANGS[SP.langOf(v.locale)]).slice(0, 600)
            .map(v => ({name:String(v.name).slice(0, 120), locale:String(v.locale).slice(0, 12), network:!!v.network, quality:Number(v.quality) || 0}));
          const upd = {seenAt:NOW(), version:String(d.version || '').slice(0, 20), device:String(d.device || k.data().device || 'Your phone').slice(0, 60)};
          if (voices.length) upd.voices = voices;
          await settingsRef(uid).set({phoneApp:upd}, {merge:true});
          // its one setting is kept here too, so connecting it again, or a new phone, brings it back
          return res.json({ok:true, jobs:(await listJobs(uid)).filter(j => j.status !== 'done'), settings:await appSettings(uid, d.settings)});
        }
        case 'settings': return res.json({settings:await appSettings(uid, d.settings)});
        case 'jobs': return res.json({jobs:(await listJobs(uid)).filter(j => j.status !== 'done')});
        case 'script': return res.json(await jobScript(uid, d.id));
        case 'speak': {
          const j = await jobsCol(uid).doc(String(d.id)).get();
          const b = j.exists && j.data().kind === 'book' ? await booksCol(uid).doc(j.data().bookId).get() : null;
          const r = await speak(uid, d.items, {patient:true, style:b && b.exists ? bookAudio(b.data().audio).style : null, allow:j.exists ? j.data().allow : null, title:j.exists ? j.data().title : null, from:'phone'});
          return res.json({mp3:r.mp3.toString('base64'), starts:r.starts, ms:r.ms});
        }
        case 'status': return res.json(await jobStatus(uid, d));
        case 'cancel': await jobsCol(uid).doc(String(d.id)).delete(); return res.json({ok:true});
        case 'forget': {
          await k.ref.delete(); const {phoneApp} = await state(uid);
          if (phoneApp && phoneApp.key === k.id) await settingsRef(uid).set({phoneApp:FieldValue.delete()}, {merge:true});
          return res.json({ok:true});
        }
        default: return fail(400, 'Unknown action.');
      }
    } catch(e){
      if (e instanceof X.UserError) return fail(422, e.message);
      console.error(e); return fail(500, `Something went wrong: ${e.message}`);
    }
  });

  return {audio, app, listJobs, dropJobs, usage};
};
