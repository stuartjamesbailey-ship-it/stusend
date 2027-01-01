// A quick check of the real cloud voices, run after each deploy: node test/check-voices.js <access token> [voices to try]
// Lists are free. Given some voices, it also has each say a few words, which uses a little of the allowance, so that's only done when asked for.
const TTS = require('../functions/lib/tts'), SP = require('../functions/lib/speech');
TTS.deps.token = async () => process.argv[2];
(async () => {
  const v = await TTS.listVoices(), n = {};
  for (const x of v) n[x.tier] = (n[x.tier] || 0) + 1;
  console.log('Voices:', JSON.stringify(n), '| British:', v.filter(x => x.locale === 'en-GB' && x.tier === 'hd').map(x => x.label).join(' '));
  // the default voice of each type, until one's chosen in Settings; where Google has none, a natural one stands in
  const settings = SP.audioSettings({v:4, languages:['en', 'fr', 'es', 'it'].map(code => ({code, locale:SP.LANGS[code].locale}))});
  for (const {code} of settings.languages) console.log(`Defaults in ${code}:`, ['hd', 'neural', 'basic', 'studio'].map(t => `${t} ${['f', 'm'].map(w => SP.nameOf(SP.resolve({source:'cloud', levels:[['book', `cloud:@${w}.${t}`]], lang:code, settings, cloudVoices:v}).voice).slice(6)).join(' / ')}`).join(' | '));
  for (const name of (process.argv[3] || '').split(/[ ,]+/).filter(Boolean)){
    const say = {en:'Hello, Stuart.', fr:'Bonjour.', it:'Buongiorno.', es:'Buenos días.'}[name.slice(0, 2)];
    const a = await TTS.readAloud([{name, text:say, speed:1, gap:0}]), b = await TTS.readAloud([{name, text:say, speed:.7, gap:0}]);
    console.log(name, `${a.ms} ms; at 0.7 speed ${b.ms} ms; ${a.mp3.length % TTS.FRAME_BYTES === 0 ? 'joins cleanly' : 'ODD LENGTH'}`);
  }
  // the ▶ buttons play Google's own recordings from its documentation; are they all still there?
  const mine = v.filter(x => /^(en-GB|en-US|en-AU|en-IN|fr-FR|fr-CA|es-ES|es-US|it-IT)$/.test(x.locale)), gone = {}; let ok = 0, head = null;
  for (let i = 0; i < mine.length; i += 12) await Promise.all(mine.slice(i, i + 12).map(async x => {
    const r = await fetch(TTS.sampleUrl(x.name), {method:'HEAD'}).catch(() => ({status:0, headers:new Map()}));
    if (r.status === 200){ ok++; head = head || ['content-type', 'content-length', 'cross-origin-resource-policy', 'access-control-allow-origin'].map(h => `${h}: ${r.headers.get(h)}`).join(', '); }
    else { const k = `${x.locale} ${x.tier}`; (gone[k] = gone[k] || []).push(x.label); }
  }));
  console.log(`Google's samples: ${ok} of ${mine.length} |`, head, '| missing', Object.entries(gone).map(([k, l]) => `${k}: ${l.length > 6 ? l.length : l.join(' ')}`).join('; ') || 'none');
})().catch(e => { console.log('::warning::' + e.message); process.exit(1); });
