/* StuSend: when Gemini may be used, and with which key, both for reading aloud (lib/gemini-tts.js) and for AI commands (lib/gemini.js). They do the asking;
   this decides whether to, and never lets it run away.

   There are two keys. The free one comes from a project with no billing, so it can't cost anything: when it runs out it stops. The paid one comes from a
   Prepay project, and is charged from the first word. So:
   - the free key always goes first
   - the paid one is only used once Google has said, by name, that today's free requests have run out, and only if that's been switched on in Settings. Reading aloud
     and AI commands have a switch each
   - from then until midnight Pacific time (8am here, or 7am for a few weeks a year) the free key is left alone. After that it goes first again
   - too many in a minute means a short wait and another go with the same key, a few times at most
   - when the Prepay credit runs out, it stops for good until you say you've topped up
   - anything else that goes wrong with the paid key isn't tried again, as it may have been charged for

   What's kept, in stusend/data/users/{uid}/usage/gemini: {day, n:{model:requests}, sec:{model:seconds}, out:{model:the day it ran out}, limit:{model:what Google said it was},
   where model is flash or lite for reading aloud, and text-flash or text-lite for AI commands, as Google limits each one separately,
   billed:when the free key turned out not to be, paid:{n, sec, usd, since}, stop:{at} once the credit's gone, recent:[…]}. The keys are with the other secrets. */
const X = require('./lib/extract');
const GT = require('./lib/gemini-tts');
const AI = require('./lib/gemini');
const {MODELS, TOKENS_A_SECOND} = require('./lib/gemini-voices');
const LA = 'America/Los_Angeles', SHORT = 50, PHONE_WAIT = 40;                  // the longest pause that counts as a short one, in seconds

/* ---------- Google's day ---------- */
const clock = t => Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone:LA, hourCycle:'h23', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit'}).formatToParts(t).map(p => [p.type, p.value]));
const dayOf = t => { const c = clock(t); return `${c.year}-${c.month}-${c.day}`; };
function resets(t){                                                            // the next midnight there, allowing for the days the clocks change
  const c = clock(t); let at = t - t % 1000 + (86400 - (+c.hour * 3600 + +c.minute * 60 + +c.second)) * 1000;
  const h = +clock(at).hour; return at + (h === 23 ? 1 : h === 1 ? -1 : 0) * 3600e3;
}
const when = (at, now) => { const f = (t, o) => new Intl.DateTimeFormat('en-GB', Object.assign({timeZone:'Europe/London'}, o)).format(t), h = f(at, {hour:'numeric', hour12:true}).replace(/\s/g, '').toLowerCase(); return `${h} ${f(at, {day:'numeric', month:'numeric'}) === f(now, {day:'numeric', month:'numeric'}) ? 'today' : 'tomorrow'}`; };

const emptied = back => `Your Prepay credit has run out, so StuSend has stopped using your paid key. Top it up in AI Studio, then tap “I’ve topped up” in Settings, under Voice engine. Google can be about 10 minutes behind, so you may be slightly overdrawn. There’ll be more free requests at ${back}.`;

module.exports = ({db, secretRef, FieldValue}) => {
  const ref = uid => db.doc(`stusend/data/users/${uid}/usage/gemini`);
  const keysOf = async uid => { const k = await secretRef(uid).get(), x = k.exists ? k.data() : {}; return {free:x.geminiFreeKey || null, paid:x.geminiPaidKey || null, checked:x.geminiFreeChecked || null, ai:x.geminiKey || null, aiChecked:x.geminiAiChecked || null}; };
  const fresh = (g, now) => { const day = dayOf(now); return g.day === day ? g : Object.assign({}, g, {day, n:{}, sec:{}}); };
  // every change goes through here, so two devices at once can't lose each other's
  const change = (uid, fn) => db.runTransaction(async t => { const s = await t.get(ref(uid)), g = Object.assign({n:{}, sec:{}, out:{}, limit:{}, recent:[]}, fresh(s.exists ? s.data() : {}, GT.deps.now())); fn(g); t.set(ref(uid), g); return g; });
  const plus = (o, k, n) => { o[k] = (o[k] || 0) + n; };

  // how things stand, for the website
  async function standing(uid, settings){
    const [s, k] = await Promise.all([ref(uid).get(), keysOf(uid)]), now = GT.deps.now(), g = fresh(s.exists ? s.data() : {}, now), m = settings.gemini.model, paid = g.paid || {};
    return {model:m, hasFree:!!k.free, hasPaid:!!k.paid, hasAi:!!k.ai, checked:k.checked, billed:!!g.billed, fallback:settings.gemini.fallback && !!k.paid, used:(g.n || {})[m] || 0, seconds:Math.round((g.sec || {})[m] || 0),
      limit:(g.limit || {})[m] ?? null, out:(g.out || {})[m] === g.day, resets:resets(now), when:when(resets(now), now), stopped:!!g.stop, paid:{n:paid.n || 0, seconds:Math.round(paid.sec || 0), pounds:(paid.usd || 0) * settings.allowance.rate, since:paid.since || null},
      models:MODELS, recent:g.recent || [],
      // AI commands: they use the free key above if there is one, or else the one saved just for them
      text:{key:k.free ? 'free' : k.ai ? 'ai' : null, hasAi:!!k.ai, checked:k.free ? k.checked : k.aiChecked, fallback:settings.gemini.textFallback && !!k.paid, prices:AI.PRICES, out:Object.fromEntries(['lite', 'flash'].map(t => [t, (g.out || {})['text-' + t] === g.day]))}};
  }

  /* One request's worth. patient: it can wait out a short pause itself; otherwise it says how long, and whoever asked comes back.
     → {pcm…, paid} | {wait:seconds} | {stop:why, message}. stop isn't a fault: it's a limit doing its job */
  async function one(uid, items, {settings, sample, patient, title, from}){
    const {free, paid} = await keysOf(uid), G = settings.gemini, model = MODELS[items[0].model] ? items[0].model : G.model, M = MODELS[model], ms = patient ? 85000 : 240000;
    if (!free) return {stop:'nokey', message:'Gemini needs your free API key. Add it in Settings, under Voice engine.'};
    const s = await ref(uid).get(), now = GT.deps.now(), g = fresh(s.exists ? s.data() : {}, now), today = dayOf(now), back = when(resets(now), now);
    if (g.billed) return {stop:'billed', message:'Google says your free Gemini key belongs to a project with billing switched on, so StuSend has stopped using it. Replace it in Settings, under Voice engine.'};
    const keep = async (r, isPaid) => { const sec = r.tokens.out / TOKENS_A_SECOND; await change(uid, x => {
      if (isPaid){ const p = x.paid = Object.assign({n:0, sec:0, usd:0, since:now}, x.paid); p.n++; p.sec += sec; p.usd += r.tokens.in / 1e6 * M.in + r.tokens.out / 1e6 * M.out; }
      else { plus(x.n, model, 1); plus(x.sec, model, sec); }
      const name = String(title || (sample ? 'A voice sample' : 'An audio book')).slice(0, 120), at = now, last = x.recent[0];
      if (last && last.title === name && !!last.paid === !!isPaid && at - last.at < 30 * 60e3) x.recent[0] = Object.assign({}, last, {n:last.n + 1, sec:last.sec + sec, at}); else x.recent = [{at, title:name, n:1, sec, paid:!!isPaid, from:from || 'website'}, ...x.recent].slice(0, 20);
    }); };
    const odd = r => r.why === 'empty' ? `Gemini sent back no sound${r.message ? ` (${r.message})` : ''}.` : r.why === 'cut' ? 'Gemini stopped part of the way through, so that piece wasn’t kept.' : r.why === 'key' ? 'Gemini didn’t accept that key. Check it in Settings, under Voice engine.' :
      r.why === 'model' ? `Gemini doesn’t have ${M.name} for your key, or doesn’t know one of the voices. Try the other model, or another voice.` : r.why === 'busy' ? `Gemini isn’t answering just now${r.message ? ` (${r.message})` : ''}.` : `Gemini couldn’t read that${r.message ? ` (${r.message})` : ''}.`;

    let out = (g.out || {})[model] === today;                                 // it ran out earlier today, so there's no point asking
    for (let go = 1; !out; go++){
      const began = Date.now(), r = await GT.read(free, model, items, ms);
      if (r.why === 'ok'){ await keep(r, false); return Object.assign(r, {paid:false}); }
      if (r.tokens) await keep(r, false);                                     // it still counts as one of today's
      if (r.free === false){                                                  // a limit, but not a Free tier one: this key isn't what it's meant to be
        await change(uid, x => { x.billed = now; }); return {stop:'billed', message:'Google says your free Gemini key isn’t on the Free tier, so it may be charging. StuSend has stopped using it. Replace it in Settings, under Voice engine.'};
      }
      if (r.why === 'daily'){ await change(uid, x => { x.out[model] = today; if (r.limit) x.limit[model] = r.limit; }); out = true; break; }
      if (r.why === 'none') return {stop:'none', message:`Google gives your free project no requests at all for ${M.name}. Try the other Gemini model in Settings, under Voice engine.`};
      if (r.why === 'prepay') return {stop:'billed', message:'Google says your free key’s project is out of Prepay credit, and a free project shouldn’t have any. Check which project it belongs to in AI Studio.'};
      if (r.why === 'minute' && r.wait <= SHORT * 1.5){
        const wait = Math.max(5, (r.wait || 20) + 1); if (!patient) return {wait};
        if (go < 3 && wait <= PHONE_WAIT){ await GT.deps.sleep(wait * 1000); continue; }
        throw new X.UserError('Gemini’s free key only allows a few requests a minute. Wait a minute and make it again: what’s been read already is kept.');
      }
      if (r.why === 'minute' || r.why === 'unclear'){                          // not a daily limit as far as Google has said, so the paid key stays out of it
        if (go < 2){ if (!patient) return {wait:20, unclear:true}; await GT.deps.sleep(15000); continue; }
        throw new X.UserError('Gemini says that’s too much for now, without saying why. Try again in a few minutes. Your paid key hasn’t been used.');
      }
      if (r.why === 'busy' && go < 2 && Date.now() - began < 30000){ await GT.deps.sleep(3000); continue; }
      throw new X.UserError(odd(r));
    }

    // today's free requests have gone
    const calm = `That’s all of today’s free Gemini requests. There’ll be more at ${back}.`;
    if (sample || !G.fallback || !paid) return {stop:'daily', at:resets(now), message:calm};
    const gone = emptied(back);
    if (g.stop) return {stop:'prepay', at:resets(now), message:gone};
    for (let go = 1; ; go++){
      const r = await GT.read(paid, model, items, ms);
      if (r.why === 'ok'){ await keep(r, true); return Object.assign(r, {paid:true}); }
      if (r.tokens) await keep(r, true);
      if (r.why === 'prepay'){ await change(uid, x => { x.stop = {at:now}; }); return {stop:'prepay', at:resets(now), message:gone}; }
      if (r.why === 'minute' && r.wait <= SHORT * 1.5){                         // turned away before it did anything, so not charged for
        const wait = Math.max(5, (r.wait || 20) + 1); if (!patient) return {wait};
        if (go < 3 && wait <= PHONE_WAIT){ await GT.deps.sleep(wait * 1000); continue; }
      }
      if (['daily', 'none', 'minute', 'unclear'].includes(r.why)) return {stop:'paidlimit', at:resets(now), message:`Your paid Gemini key has reached one of Google’s limits too, so StuSend has stopped. There’ll be more free requests at ${back}.`};
      throw new X.UserError(`${odd(r)} That was with your paid key, so StuSend hasn’t tried again by itself, in case it’s charged twice.`);
    }
  }
  // the same, as an MP3 → {mp3, starts, ms, paid} | {wait} | {stop, message}
  async function speak(uid, items, opts){
    const r = await one(uid, items, opts);
    return r.pcm ? Object.assign(await GT.toMp3(r.pcm, items), {paid:r.paid}) : r;
  }

  /* ---------- AI commands ----------
     The same rules, for lib/gemini.js. args: {html, title, feature}. settings.gemini.textFallback is the switch → what tidy gives, with paid and pounds if it cost anything */
  const BILLED = 'That Gemini key’s project has billing switched on, so it would charge from the first word. StuSend hasn’t used it. Add a free key in Settings, under Voice engine, and your AI commands will use that.';
  async function text(uid, settings, args){
    const k = await keysOf(uid), kind = args.feature && args.feature.model === 'flash' ? 'flash' : 'lite', slot = 'text-' + kind, key = k.free || k.ai, now = GT.deps.now(), today = dayOf(now), back = when(resets(now), now);
    if (!key) throw new X.UserError('Add your free Gemini key in Settings first, under Voice engine.');
    if (!k.free && k.aiChecked !== 'free'){                                    // saved before StuSend checked these, or Google didn't give a clear answer last time
      const t = k.aiChecked === 'billed' ? 'billed' : await GT.tier(key); if (t !== 'bad' && t !== k.aiChecked) await secretRef(uid).set({geminiAiChecked:t}, {merge:true});
      if (t === 'billed') throw new X.UserError(BILLED);
    }
    const s = await ref(uid).get(), g = fresh(s.exists ? s.data() : {}, now);
    if (k.free && g.billed) throw new X.UserError('Google says your free Gemini key belongs to a project with billing switched on, so StuSend has stopped using it. Replace it in Settings, under Voice engine.');
    let none = (g.out || {})[slot] === today && Object.assign(new X.UserError(AI.ranOut(kind, (g.limit || {})[slot], back)), {why:'daily'});
    if (!none){
      try { return Object.assign(await AI.tidy(key, args, () => change(uid, x => plus(x.n, slot, 1))), {paid:false}); }
      catch(e){
        if (e.free === false || e.why === 'prepay'){ if (k.free) await change(uid, x => { x.billed = now; }); else await secretRef(uid).set({geminiAiChecked:'billed'}, {merge:true}); throw new X.UserError(BILLED); }
        if (e.why !== 'daily') throw e;                                         // anything short of Google naming a daily limit goes no further, and never to the paid key
        await change(uid, x => { x.out[slot] = today; if (e.limit) x.limit[slot] = e.limit; }); none = e; none.message = AI.ranOut(kind, e.limit, back);
      }
    }
    if (!settings.gemini.textFallback || !k.paid) throw none;
    if (g.stop) throw new X.UserError(emptied(back));
    const P = AI.PRICES[kind], rate = settings.allowance.rate, name = `${args.feature ? args.feature.name || 'AI command' : 'Tidy'}: ${args.title || 'Untitled'}`.slice(0, 120); let pounds = 0;
    const spent = async u => { const usd = u.in / 1e6 * P.in + u.out / 1e6 * P.out; pounds = usd * rate; await change(uid, x => { const p = x.paid = Object.assign({n:0, sec:0, usd:0, since:now}, x.paid); p.n++; p.usd += usd; x.recent = [{at:now, title:name, n:1, sec:0, paid:true, text:true, from:'website'}, ...x.recent].slice(0, 20); }); };
    try { return Object.assign(await AI.tidy(k.paid, args, spent, true), {paid:true, pounds}); }
    catch(e){
      if (e.why === 'prepay'){ await change(uid, x => { x.stop = {at:now}; }); throw new X.UserError(emptied(back)); }
      if (['daily', 'none', 'minute', 'unclear'].includes(e.why)) throw new X.UserError(`Your paid Gemini key has reached one of Google’s limits too, so StuSend has stopped. The page hasn’t been changed. There’ll be more free requests at ${back}.`);
      if (!(e instanceof X.UserError)) throw e;
      throw new X.UserError(`${e.message} That was with your paid key, so StuSend hasn’t tried again by itself, in case it’s charged twice.`);
    }
  }
  // a key just for AI commands. It's checked like the others → what it turned out to be
  async function saveAiKey(uid, key){
    if (!/^[\w.-]{20,}$/.test(key)) throw new X.UserError('That doesn’t look like a Gemini API key. Copy it with the copy button next to it in AI Studio, so none of it is cut off.');
    const t = key === (await keysOf(uid)).paid ? 'billed' : await GT.tier(key);
    if (t === 'bad') throw new X.UserError('Gemini didn’t accept that key. Check it in AI Studio and copy it again.');
    if (t === 'billed') throw new X.UserError('That key’s project has billing switched on, so it would charge from the first word. StuSend hasn’t saved it. Use a key from a project without billing. A paid one goes in Settings, under Voice engine.');
    await secretRef(uid).set({geminiKey:key, geminiAiChecked:t}, {merge:true}); await change(uid, x => { for (const m of ['text-lite', 'text-flash']){ delete x.out[m]; delete x.limit[m]; } }); return t;
  }

  /* ---------- the keys ----------
     slot: 'free' or 'paid'. useAi: the key already saved for AI commands. Each is checked to be what it's meant to be before it's kept */
  async function saveKey(uid, {slot, key, useAi, remove}){
    if (!['free', 'paid'].includes(slot)) throw new X.UserError('Which key?');
    const field = slot === 'free' ? 'geminiFreeKey' : 'geminiPaidKey', now = GT.deps.now();
    if (remove){ await secretRef(uid).set({[field]:FieldValue.delete(), ...(slot === 'free' ? {geminiFreeChecked:FieldValue.delete()} : {})}, {merge:true}); if (slot === 'free') await change(uid, x => { x.out = {}; x.limit = {}; }); return {ok:true}; }
    const k = await keysOf(uid); key = useAi && slot === 'free' ? k.ai : String(key || '').trim();
    if (!/^[\w.-]{20,}$/.test(key || '')) throw new X.UserError('That doesn’t look like a Gemini API key. Copy it with the copy button next to it in AI Studio, so none of it is cut off.');
    if (key === (slot === 'free' ? k.paid : k.free)) throw new X.UserError(`That’s the key you’ve already saved as your ${slot === 'free' ? 'paid' : 'free'} one. They need to come from two different projects.`);
    const t = await GT.tier(key);
    if (t === 'bad') throw new X.UserError('Gemini didn’t accept that key. Check it in AI Studio and copy it again.');
    if (slot === 'free' && t === 'billed') throw new X.UserError('That key’s project has billing switched on, so it would charge from the first word. StuSend hasn’t saved it. Make a new project in AI Studio, leave billing off, and use a key from that.');
    if (slot === 'paid' && t === 'free') throw new X.UserError('That key’s project is on the Free tier, so it can’t be the paid one. StuSend hasn’t saved it. Set up Prepay for the project in AI Studio first.');
    await secretRef(uid).set({[field]:key, ...(slot === 'free' ? {geminiFreeChecked:t} : {})}, {merge:true});
    await change(uid, x => { if (slot === 'free'){ delete x.billed; x.out = {}; x.limit = {}; x.n = {}; x.sec = {}; } else { delete x.stop; x.paid = {n:0, sec:0, usd:0, since:now}; } });
    return {ok:true, checked:t};
  }
  // the credit's been topped up: the paid key may be used again, and its count starts again
  const toppedUp = uid => change(uid, x => { delete x.stop; x.paid = {n:0, sec:0, usd:0, since:GT.deps.now()}; });

  return {speak, text, saveAiKey, standing, saveKey, toppedUp, keysOf, voices:async uid => GT.voices((await keysOf(uid)).free)};
};
Object.assign(module.exports, {dayOf, resets, when});
