// A look at Google's real price list for Text-to-Speech, run after each deploy: node test/check-prices.js <access token>
// It's a public list, and free to ask for.
const ask = async u => { const r = await fetch(u, {headers:{Authorization:`Bearer ${process.argv[2]}`}}), j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`${r.status} ${JSON.stringify(j.error || j).slice(0, 600)}`); return j; };
(async () => {
  const B = 'https://cloudbilling.googleapis.com/v1/'; let t = '', all = [];
  do { const j = await ask(`${B}services?pageSize=5000&pageToken=${encodeURIComponent(t)}`); all.push(...(j.services || [])); t = j.nextPageToken || ''; } while (t);
  const mine = all.filter(s => /speech/i.test(s.displayName)); console.log(all.length, 'services;', JSON.stringify(mine));
  for (const s of mine.filter(s => /text-to-speech/i.test(s.displayName))) for (const c of ['USD', 'GBP']){
    const j = await ask(`${B}${s.name}/skus?currencyCode=${c}&pageSize=5000`);
    for (const k of j.skus || []) console.log(c, k.skuId, '|', k.description, '|', JSON.stringify(k.pricingInfo));
  }
  const v = await (await fetch('https://texttospeech.googleapis.com/v1/voices', {headers:{Authorization:`Bearer ${process.argv[2]}`}})).json();
  console.log('Studio:', (v.voices || []).filter(x => /Studio/.test(x.name)).map(x => `${x.name} ${x.ssmlGender}`).join(', '));
  const kinds = {}; for (const x of v.voices || []){ const m = /^[a-z]{2,3}-[A-Z]{2}-(.+)-[^-]+$/.exec(x.name); kinds[m ? m[1] : 'other'] = (kinds[m ? m[1] : 'other'] || 0) + 1; } console.log('Kinds of voice:', JSON.stringify(kinds));
})().catch(e => { console.log('::warning::' + e.message); process.exit(1); });
