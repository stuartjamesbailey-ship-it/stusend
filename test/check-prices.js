// What does Google's real price list say today, and does it match what StuSend starts with? Run after each deploy: node test/check-prices.js <access token>
// It's a public list, and free to ask for.
const TTS = require('../functions/lib/tts'), {POTS} = require('../functions/lib/allowance');
TTS.deps.token = async () => process.argv[2];
require('../functions/lib/prices').check().then(r => {
  for (const [k, p] of Object.entries(POTS)){ const x = r.pots[k]; console.log(`${p.name} (${p.note}): ${x ? `${x.free.toLocaleString('en-GB')} free, then $${x.usd} a million` : 'not in the list'}`); if (!x || x.free !== p.free || x.usd !== p.usd) console.log(`::warning::${p.name}: StuSend starts with ${p.free} free and $${p.usd}`); }
  console.log(`£${r.rate} to the dollar`);
}).catch(e => { console.log('::warning::' + e.message); process.exit(1); });
// and the two lists the daily check for changes compares (functions/lib/watch.js). With nothing changed between two looks, it should have nothing to say
const SP = require('../functions/lib/speech'), WA = require('../functions/lib/watch');
(async () => {
  const settings = SP.audioSettings(null), now = Date.now(), first = await WA.check({was:null, settings, now}), again = await WA.check({was:first, settings, now:now + 864e5});
  for (const [id, x] of Object.entries(first.seen.prices || {})) console.log(`${id} ${x.name}: ${x.usd == null ? 'no figures' : `${x.free} free, then $${x.usd}`}`);
  console.log('Types of voice:', JSON.stringify((first.seen.voices || {}).families)); console.log('Voices watched:', Object.entries((first.seen.voices || {}).places || {}).map(([k, p]) => `${k} ${Object.keys(p.names).length}`).join(', '));
  console.log(`Kept in the database: ${Math.round(JSON.stringify(first).length / 1000)} KB`);
  if (again.news.length || Object.keys(again.err).length) console.log('::warning::The check for changes isn’t right: ' + JSON.stringify([again.news, again.err]).slice(0, 600)); else console.log('Nothing changed between two checks, as it should be');
})().catch(e => console.log('::warning::' + e.message));
