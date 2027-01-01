// What does Google's real price list say today, and does it match what StuSend starts with? Run after each deploy: node test/check-prices.js <access token>
// It's a public list, and free to ask for.
const TTS = require('../functions/lib/tts'), {POTS} = require('../functions/lib/allowance');
TTS.deps.token = async () => process.argv[2];
require('../functions/lib/prices').check().then(r => {
  for (const [k, p] of Object.entries(POTS)){ const x = r.pots[k]; console.log(`${p.name} (${p.note}): ${x ? `${x.free.toLocaleString('en-GB')} free, then $${x.usd} a million` : 'not in the list'}`); if (!x || x.free !== p.free || x.usd !== p.usd) console.log(`::warning::${p.name}: StuSend starts with ${p.free} free and $${p.usd}`); }
  console.log(`£${r.rate} to the dollar`);
}).catch(e => { console.log('::warning::' + e.message); process.exit(1); });
