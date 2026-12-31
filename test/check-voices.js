// A quick check of the real cloud voices, run after each deploy: node test/check-voices.js <access token>
const TTS = require('../functions/lib/tts');
TTS.deps.token = async () => process.argv[2];
(async () => {
  const v = await TTS.listVoices(), n = {};
  for (const x of v) n[x.tier] = (n[x.tier] || 0) + 1;
  console.log('Voices:', JSON.stringify(n), '| British:', v.filter(x => x.locale === 'en-GB' && x.tier === 'hd').map(x => x.label).join(' '));
  for (const name of ['en-GB-Chirp3-HD-Kore', 'fr-FR-Chirp3-HD-Kore', 'it-IT-Chirp3-HD-Kore']){
    const say = {en:'Hello, Stuart.', fr:'Bonjour.', it:'Buongiorno.'}[name.slice(0, 2)];
    const a = await TTS.readAloud([{name, text:say, speed:1, gap:0}]), b = await TTS.readAloud([{name, text:say, speed:.7, gap:0}]);
    console.log(name, `${a.ms} ms; at 0.7 speed ${b.ms} ms; ${a.mp3.length % TTS.FRAME_BYTES === 0 ? 'joins cleanly' : 'ODD LENGTH'}`);
  }
})().catch(e => { console.log('::warning::' + e.message); process.exit(1); });
