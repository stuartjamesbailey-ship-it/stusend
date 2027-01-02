/* StuSend: keeps an eye on Google, so a change to its voices, free limits or prices doesn't go unnoticed.

   Once a day, when StuSend is opened, this compares three of Google's own lists with what they said last time:
     prices   its price list for cloud voices (lib/prices.js): the four charges StuSend uses, and anything new
     voices   its list of voices: new types, and voices that come or go in your languages
     gemini   the Flash and Flash-Lite models your Gemini key can use, for AI commands and for reading aloud. Google doesn't publish their free limits, so those can't be checked
   The first look at anything is only remembered. Something that disappears has to be missing from two checks half a day apart before it counts,
   as Google's lists are occasionally incomplete for a moment.

   What's kept, in stusend/data/users/{uid}/watch/google: {since, next, ok:{part:when}, err:{part:why}, seen:{part:list}, gone:{thing:when}, news:[…]}
   An item of news is {id, at, title, text, bad, set, link, closed}. set: new figures for Settings, {hd:{free, usd}}. link: 'prices' or 'voices'. */
const TTS = require('./tts');
const PR = require('./prices');
const SP = require('./speech');
const {POTS} = require('./allowance');
const {MODELS} = require('./gemini');
const {UserError} = require('./extract');
const GV = require('./gemini-voices');
const HOUR = 3600e3, EVERY = 20 * HOUR, RETRY = 2 * HOUR, TWICE = 12 * HOUR, STALE = 14 * 24 * HOUR, KEEP = 30;
const TYPE = {hd:'Natural', studio:'Studio', neural:'Neural', basic:'WaveNet'}, FAMILY = {'Chirp3-HD':'hd', Studio:'studio', Neural2:'neural', Wavenet:'basic', Standard:'basic'};
const MODEL = /^gemini-(\d[\d.]*-flash(-lite)?(-tts)?|flash(-lite)?-latest)$/, SPEECH = /-tts$/;
const n_ = n => n.toLocaleString('en-GB'), usd = n => '$' + (Number.isInteger(n) ? n_(n) : n.toFixed(2)), and = l => l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l.at(-1)}` : l[0] || '';
/* What Google's own name for a charge means → {what, per}. Its list has all sorts: "Count of characters for Chirp3-HD voices", "Cloud TTS API audio output
   token count for Gemini 3.8 Flash" (each Gemini model has one for text in and one for audio out), and things that aren't charged by the million at all. */
function charge(name){
  const s = String(name || '').trim().replace(/\.$/, ''), t = /^Cloud TTS API (text|audio) (?:input|output) token count for (.+?)(?: TTS)?$/i.exec(s), c = /^Count of characters for (?:using )?(.+)$/i.exec(s);
  return t ? {what:`${t[2]} speech`, per:`million tokens of ${t[1].toLowerCase()}`} : c ? {what:c[1], per:'million characters'} : {what:s || 'something without a name', per:/character/i.test(s) ? 'million characters' : /token/i.test(s) ? 'million tokens' : null};
}

// which of these have really gone? gone remembers when each was first missed
function vanished(things, here, gone, now){
  return things.filter(k => {
    if (here(k)){ delete gone[k]; return false; }
    if (!gone[k]) gone[k] = now;
    if (now - gone[k] < TWICE) return false;
    delete gone[k]; return true;
  });
}

/* Each of these takes what was seen last time and what's there now → {seen, news}. was is null the first time */
function prices(was, now, gone, at){
  const news = [], added = new Map(), seen = Object.assign({}, now), pots = Object.entries(POTS), skuOf = id => pots.find(([, p]) => p.sku === id);
  if (!was) return {seen, news};
  for (const [id, x] of Object.entries(now)){
    const o = was[id], pot = skuOf(id);
    if (!o){ const {what, per} = charge(x.name); added.set(what, [...(added.get(what) || []), x.usd != null && per && `${x.free ? `${n_(x.free)} free a month, then ` : ''}${usd(x.usd)} per ${per}`].filter(Boolean)); }
    else if (pot && x.usd != null && o.usd != null && (o.free !== x.free || o.usd !== x.usd)){
      const free = o.free !== x.free, price = o.usd !== x.usd;
      news.push({title:`${pot[1].name}: Google has changed ${free && price ? 'the free limit and the price' : free ? 'the free limit' : 'the price'}`, bad:x.free < o.free || x.usd > o.usd, set:{[pot[0]]:{free:x.free, usd:x.usd}}, link:'prices',
        text:[free && `${n_(x.free)} free characters a month, was ${n_(o.free)}.`, price && `After that, ${usd(x.usd)} a million, was ${usd(o.usd)}.`].filter(Boolean).join(' ')});
    }
  }
  for (const [what, each] of added) news.push({title:`New on Google’s price list: ${what}`, text:`${each.length ? and(each) + '. ' : ''}StuSend doesn’t use this at the moment.`, link:'prices'});
  const mine = pots.map(([, p]) => p.sku).filter(id => was[id] && was[id].usd != null), lost = vanished(mine.map(id => 'price ' + id), k => { const x = now[k.slice(6)]; return !!x && x.usd != null; }, gone, at).map(k => k.slice(6));
  for (const id of lost) news.push({title:`${skuOf(id)[1].name}: no longer on Google’s price list`, text:'StuSend is still using the old free limit and price. Check Google’s price page before relying on them.', bad:true, link:'prices'});
  for (const id of mine) if (!lost.includes(id) && !(now[id] && now[id].usd != null)) seen[id] = was[id];            // missed once: remembered until it's certain
  return {seen, news};
}

// now: {families:{'Chirp3-HD':how many}, places:{'en-GB':{names:{voice name:label}, language}}}. used: the voices in your settings
function voices(was, now, gone, at, used){
  const news = [], seen = {families:Object.assign({}, now.families), places:{}}, old = was || {families:{}, places:{}};
  const dead = was ? vanished(Object.keys(old.families).filter(f => FAMILY[f]).map(f => 'family ' + f), k => !!now.families[k.slice(7)], gone, at).map(k => k.slice(7)) : [];
  if (was){
    for (const [f, n] of Object.entries(now.families)) if (!old.families[f]) news.push({title:`New type of voice from Google: ${f}`, text:`${n_(n)} voice${n === 1 ? '' : 's'} so far. StuSend doesn’t use this type at the moment.`});
    for (const f of dead) news.push({title:`Google has withdrawn its ${f} voices`, text:`In StuSend those are ${FAMILY[f] === 'basic' ? `${f === 'Wavenet' ? 'WaveNet' : f} voices` : `the ${TYPE[FAMILY[f]]} type`}. Anything set to one needs another voice, or it can’t be read.`, bad:true, link:'voices'});
    for (const f of Object.keys(old.families)) if (FAMILY[f] && !now.families[f] && !dead.includes(f)) seen.families[f] = old.families[f];
  }
  for (const [place, {names, language}] of Object.entries(now.places)){
    const o = (old.places[place] || {}).names; seen.places[place] = {names:Object.assign({}, names), language};
    if (!o) continue;                                                     // a language or accent you've only just chosen
    const fresh = Object.keys(names).filter(x => !(x in o)), type = x => SP.cloudTier(x);
    for (const t of Object.keys(TYPE)){
      const mine = fresh.filter(x => type(x) === t); if (!mine.length) continue;
      const first = !Object.keys(o).some(x => type(x) === t), list = mine.length > 6 ? '' : and(mine.map(x => names[x]));
      news.push({title:first ? `Google now has ${TYPE[t]} voices in ${language}` : `${mine.length > 1 ? 'New' : 'A new'} ${TYPE[t]} voice${mine.length > 1 ? 's' : ''} in ${language}`, text:`${list ? list + '.' : `There are ${mine.length} of them.`} You can listen in Settings.`, link:'voices'});
    }
    const lost = vanished(Object.keys(o).map(x => 'voice ' + x), k => k.slice(6) in names, gone, at).map(k => k.slice(6)), tell = lost.filter(x => !dead.some(f => x.includes(`-${f}-`)));
    for (const x of Object.keys(o)) if (!(x in names) && !lost.includes(x)) seen.places[place].names[x] = o[x];
    if (tell.length){
      const hit = tell.filter(x => used.includes('cloud:' + x)), them = tell.length > 1;
      news.push({title:`Google has withdrawn ${tell.length > 6 ? `${tell.length} voices` : and(tell.map(x => type(x) === 'hd' ? `Natural ${o[x]}` : o[x]))} in ${language}`, bad:!!hit.length, link:'voices',
        text:hit.length ? `${and(hit.map(x => o[x]))} ${hit.length > 1 ? 'are' : 'is'} in your defaults or starred voices, so choose another. Anything set to ${hit.length > 1 ? 'them' : 'it'} can’t be read until you do.` : `If you’ve used ${them ? 'them' : 'it'} in a book, choose another voice there, or that part can’t be read.`});
    }
  }
  return {seen, news};
}

// now: {model name:what Google calls it}
function gemini(was, now, gone, at){
  const news = [], seen = Object.assign({}, now), mine = [...Object.values(MODELS).map(l => l[0]), ...Object.values(GV.MODELS).map(m => m.id)];
  if (!was) return {seen, news};
  const all = Object.keys(now).filter(m => !was[m]), fresh = all.filter(m => !SPEECH.test(m)), voices = all.filter(m => SPEECH.test(m) && Object.keys(was).some(x => SPEECH.test(x)));
  if (voices.length) news.push({title:`New Gemini model${voices.length > 1 ? 's' : ''} for reading aloud: ${and(voices.map(m => now[m]))}`, text:'StuSend keeps using the two it knows, so it would need updating to use this.'});
  if (fresh.length) news.push({title:`New Gemini model${fresh.length > 1 ? 's' : ''}: ${and(fresh.map(m => now[m]))}`, text:'Your AI commands ask for Google’s latest Flash or Flash-Lite, so they move to new ones without you doing anything. The free limits can change when that happens, and Google doesn’t publish those.'});
  const lost = vanished(mine.filter(m => was[m]).map(m => 'model ' + m), k => !!now[k.slice(6)], gone, at).map(k => k.slice(6));
  for (const m of mine) if (was[m] && !now[m] && !lost.includes(m)) seen[m] = was[m];
  const mute = lost.filter(m => SPEECH.test(m)); if (mute.length) news.push({title:`Google has withdrawn ${and(mute.map(m => was[m]))}`, text:'That’s one of the models Gemini’s voices use here. Choose the other one in Settings, under Voice engine.', bad:true});
  if (lost.length > mute.length) news.push({title:`Google has withdrawn ${and(lost.filter(m => !mute.includes(m)).map(m => was[m]))}`, text:'Your AI commands use that. StuSend will try an older model in its place, which may stop working too.', bad:true});
  return {seen, news};
}

/* ---------- asking Google ---------- */
async function voicesNow(settings){
  const {list, families} = await TTS.voiceList(true), places = {};
  for (const l of settings.languages) places[l.locale] = {language:SP.LANGS[l.code].name, names:Object.fromEntries(list.filter(v => v.locale === l.locale).map(v => [v.name, v.label]))};
  return {families, places};
}
async function modelsNow(key){
  const r = await TTS.deps.fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', {method:'GET', headers:{'x-goog-api-key':key}}), j = await r.json().catch(() => ({}));
  if (!r.ok) throw new UserError('Gemini’s list of models couldn’t be read. Your key may have changed.');
  return Object.fromEntries((j.models || []).map(m => [String(m.name || '').replace(/^models\//, ''), m.displayName]).filter(([n]) => MODEL.test(n)).map(([n, d]) => [n, d || n]));
}
const usedVoices = s => [...new Set([...s.languages.flatMap(l => SP.SLOTS.map(k => l[k])), ...s.starred, s.quickVoice].filter(Boolean))];

// one check → what should now be kept
async function check({was, settings, geminiKey, now = Date.now()}){
  const w = Object.assign({since:now, ok:{}, err:{}, seen:{}, gone:{}, news:[]}, was ? JSON.parse(JSON.stringify(was)) : {}), news = [];
  const parts = {
    prices:async () => { const x = await PR.skus(); if (!Object.values(POTS).some(p => x[p.sku] && x[p.sku].usd != null)) throw new UserError('Google’s price list couldn’t be understood.'); return prices(w.seen.prices || null, x, w.gone, now); },
    voices:settings.classic === false ? async () => null : async () => voices(w.seen.voices || null, await voicesNow(settings), w.gone, now, usedVoices(settings)),
    gemini:geminiKey ? async () => gemini(w.seen.gemini || null, await modelsNow(geminiKey), w.gone, now) : null
  };
  await Promise.all(Object.entries(parts).map(async ([k, fn]) => {
    delete w.err[k];
    if (!fn){ delete w.ok[k]; delete w.seen[k]; return; }
    try { const r = await fn(); if (!r) return; w.seen[k] = r.seen; w.ok[k] = now; news.push(...r.news); }
    catch(e){ if (!(e instanceof UserError)) console.error('watch', k, e); w.err[k] = e instanceof UserError ? e.message : 'Google couldn’t be reached.'; }
  }));
  news.sort((a, b) => !!b.bad - !!a.bad);
  w.news = [...news.map((x, i) => Object.assign({id:`${now}-${i}`, at:now, bad:false, set:null, link:null, closed:false}, x)), ...w.news].slice(0, KEEP);
  w.next = now + (Object.keys(w.err).length ? RETRY : EVERY); delete w.trying;
  return w;
}
// what the website is told. stale: prices or voices haven't been readable for a fortnight, so silence can't be taken as no news
const out = w => ({news:w.news || [], since:w.since || null, next:w.next || null, ok:w.ok || {}, err:w.err || {}, stale:['prices', 'voices'].some(k => (w.err || {})[k] && Math.max((w.ok || {})[k] || 0, w.since || 0) < Date.now() - STALE)});

module.exports = {check, out, prices, voices, gemini};
