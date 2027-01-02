/* StuSend: read text aloud with Google Cloud Text-to-Speech and return an MP3.
   Every MP3 StuSend makes, here or in the Android app, has the same format (24 kHz, mono, 64 kbps, no shared bit reservoir
   between pieces), so pieces can simply be joined end to end. Each frame is exactly 192 bytes and 24 ms long.            */
const {GoogleAuth} = require('google-auth-library');
const {UserError} = require('./extract');
const {splitText, cloudTier} = require('./speech');

const RATE = 24000, KBPS = 64, FRAME_BYTES = 192, FRAME_MS = 24, FRAME_SAMPLES = 576;
const API = 'https://texttospeech.googleapis.com/v1/';
const ENABLE = 'https://console.cloud.google.com/apis/library/texttospeech.googleapis.com?project=';

// Google counts its months in Pacific time
const monthKey = (d = new Date()) => new Intl.DateTimeFormat('en-CA', {timeZone:'America/Los_Angeles', year:'numeric', month:'2-digit'}).format(d).slice(0, 7);

/* ---------- talking to Google ---------- */
let auth = null;
const deps = {                                                            // swapped out in the tests
  token:async () => { auth = auth || new GoogleAuth({scopes:['https://www.googleapis.com/auth/cloud-platform']}); return auth.getAccessToken(); },
  fetch:(...a) => fetch(...a)
};
/* Only the classic voices, with their monthly free characters, may be asked for here. Google will also take Gemini voices and models at this address, but
   charges for every word of those, with nothing free. So anything that isn't plainly a classic voice is refused before it leaves. Gemini voices have a
   way of their own, in lib/gemini-tts.js, which never comes through here. */
const CLASSIC = /^[a-z]{2,3}-[A-Z]{2}-(Chirp3-HD|Studio|Neural2|Polyglot|Wavenet|Standard)-\w+$/;
function classicOnly(body){
  const {input, ...rest} = body, v = body.voice || {};
  if (!CLASSIC.test(v.name || '') || /gemini|"model/i.test(JSON.stringify(rest))) throw new UserError('That isn’t one of Google’s classic cloud voices, so StuSend stopped it: it could have been charged for.');
}
async function google(path, body, tries = 3){
  if (body) classicOnly(body);
  for (let n = 1; ; n++){
    const r = await deps.fetch(API + path, {method:body ? 'POST' : 'GET', headers:{Authorization:`Bearer ${await deps.token()}`, 'Content-Type':'application/json'}, body:body ? JSON.stringify(body) : undefined});
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j;
    const e = j.error || {}, msg = e.message || `error ${r.status}`;
    if (r.status === 403 && /disabled|has not been used|SERVICE_DISABLED/i.test(JSON.stringify(e))){
      const err = new UserError('Google’s Text-to-Speech service isn’t switched on yet for your project.');
      err.enable = ENABLE + (process.env.GCLOUD_PROJECT || 'stutrack-4a248'); throw err;
    }
    if ((r.status === 429 || r.status >= 500) && n < tries){ await new Promise(ok => setTimeout(ok, n * 1500)); continue; }
    if (r.status === 429) throw new UserError('Google says that’s too much at once. Wait a minute and try again.');
    throw new UserError(`Google couldn’t read that (${msg}).`);
  }
}

// Google's own recording of a voice, from its documentation: free to listen to, and nothing to do with the allowance
const sampleUrl = name => `https://docs.cloud.google.com/static/text-to-speech/docs/audio/${name}.wav`;

let voiceCache = null;
// → {list:[{name, locale, gender, tier, label}], families:{'Chirp3-HD':how many, …}}. list leaves out the special-purpose ones; tier is the pot a voice uses
// (lib/allowance.js). families counts every type Google has, including any StuSend doesn't know. fresh: ask again, even if it was asked lately
async function voiceList(fresh){
  if (!fresh && voiceCache && Date.now() - voiceCache.at < 12 * 3600e3) return voiceCache;
  const j = await google('voices');
  const list = [], families = {};
  for (const v of j.voices || []){
    const f = /^[a-z]{2,3}-[A-Za-z0-9]{2,4}-(.+)-[^-]+$/.exec(v.name); if (f) families[f[1]] = (families[f[1]] || 0) + 1;
    if (!/^[a-z]{2,3}-[A-Z]{2}-(Chirp3-HD|Studio|Neural2|Wavenet|Standard)-/.test(v.name) || /MultiSpeaker/i.test(v.name)) continue;
    const m = /^([a-z]{2,3}-[A-Z]{2})-(.+?)-([^-]+)$/.exec(v.name), tier = cloudTier(v.name);
    const kind = {'Chirp3-HD':'', Studio:'Studio ', Neural2:'Neural ', Wavenet:'WaveNet ', Standard:'Standard '}[m[2]] ?? '';
    list.push({name:v.name, locale:m[1], gender:({FEMALE:'female', MALE:'male'})[v.ssmlGender] || '', tier, label:kind + m[3]});
  }
  const order = {hd:0, studio:1, neural:2, basic:3};
  list.sort((a, b) => a.locale.localeCompare(b.locale) || order[a.tier] - order[b.tier] || a.label.localeCompare(b.label));
  return voiceCache = {at:Date.now(), list, families};
}
const listVoices = async () => (await voiceList()).list;

// The audio inside a WAV file, as 16-bit samples
function wavSamples(buf){
  let at = 12;
  if (buf.toString('latin1', 0, 4) !== 'RIFF') at = -1;
  while (at >= 0 && at + 8 <= buf.length){
    const id = buf.toString('latin1', at, at + 4), len = buf.readUInt32LE(at + 4);
    if (id === 'data'){ buf = buf.subarray(at + 8, Math.min(buf.length, at + 8 + len)); at = -1; } else at += 8 + len + (len & 1);
  }
  const out = new Int16Array(buf.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2);
  return out;
}

async function synth({name, text, speed}){
  const locale = name.split('-').slice(0, 2).join('-'), out = [];
  for (const bit of splitText(text)){
    const j = await google('text:synthesize', {input:{text:bit}, voice:{languageCode:locale, name},
      audioConfig:{audioEncoding:'LINEAR16', sampleRateHertz:RATE, speakingRate:Math.min(2, Math.max(.5, Number(speed) || 1))}});
    out.push(wavSamples(Buffer.from(j.audioContent || '', 'base64')));
  }
  return out;
}

async function mapLimit(list, n, fn){
  const out = new Array(list.length); let i = 0;
  await Promise.all(Array.from({length:Math.min(n, list.length)}, async () => { while (i < list.length){ const k = i++; out[k] = await fn(list[k], k); } }));
  return out;
}

/* ---------- MP3 ---------- */
let lame = null;
async function encoder(){
  lame = lame || await import('@breezystack/lamejs');
  const e = new lame.Mp3Encoder(1, RATE, KBPS), out = [];
  const step = 1152 * 40;
  return {
    add(pcm){ for (let i = 0; i < pcm.length; i += step){ const b = e.encodeBuffer(pcm.subarray(i, i + step)); if (b.length) out.push(Buffer.from(b)); } },
    end(){ const b = e.flush(); if (b.length) out.push(Buffer.from(b)); return Buffer.concat(out); }
  };
}

/* Read several pieces, with a gap after each, into one MP3.
   items: [{name, text, speed, gap}] → {mp3:Buffer, starts:[ms at which each item begins], ms}  */
async function readAloud(items, onRead){
  const audio = await mapLimit(items, 4, async it => { const r = await synth(it); if (onRead) onRead(it); return r; });
  const enc = await encoder(), starts = [];
  let samples = 0;
  const add = pcm => { samples += pcm.length; enc.add(pcm); };
  items.forEach((it, i) => {
    starts.push(Math.round(samples / RATE * 1000));
    audio[i].forEach(add); audio[i] = null;
    const g = Math.round(Math.min(60, Math.max(0, Number(it.gap) || 0)) * RATE);
    if (g) add(new Int16Array(g));
  });
  const mp3 = enc.end();
  return {mp3, starts, ms:Math.floor(mp3.length / FRAME_BYTES) * FRAME_MS};
}

// Several recordings, with a gap after each, into one MP3 → {mp3, starts, ms}. Used by lib/gemini-tts.js, so what it makes can be joined to the rest
async function join(list){
  const enc = await encoder(), starts = []; let samples = 0;
  for (const {pcm, gap} of list){
    starts.push(Math.round(samples / RATE * 1000)); samples += pcm.length; enc.add(pcm);
    const g = Math.round(Math.min(60, Math.max(0, Number(gap) || 0)) * RATE); if (g){ samples += g; enc.add(new Int16Array(g)); }
  }
  const mp3 = enc.end(); return {mp3, starts, ms:Math.floor(mp3.length / FRAME_BYTES) * FRAME_MS};
}

module.exports = {join, CLASSIC, sampleUrl, monthKey, listVoices, voiceList, readAloud, wavSamples, deps, RATE, FRAME_BYTES, FRAME_MS, FRAME_SAMPLES};
