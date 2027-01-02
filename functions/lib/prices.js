/* StuSend: Google's own price list, for the "Check Google's figures" button in Settings. It's the Cloud Billing Catalog: public, free to ask for,
   and the same for everyone. Each pot's entry says how many characters a month are free and the price of each one after that. */
const TTS = require('./tts');
const {POTS} = require('./allowance');
const {UserError} = require('./extract');
const LIST = 'https://cloudbilling.googleapis.com/v1/services/02DA-B362-D983/skus';           // Cloud Text-to-Speech API
const ENABLE = 'https://console.cloud.google.com/apis/library/cloudbilling.googleapis.com?project=';
const round = (n, to) => Math.round(n * to) / to;

async function list(currency){
  const all = []; let page = '';
  do {
    const r = await TTS.deps.fetch(`${LIST}?currencyCode=${currency}&pageSize=5000${page && '&pageToken=' + encodeURIComponent(page)}`, {method:'GET', headers:{Authorization:`Bearer ${await TTS.deps.token()}`}});
    const j = await r.json().catch(() => ({}));
    if (!r.ok){
      const e = new UserError('Google’s price list couldn’t be read just now. You can fill in the figures yourself from its price page.');
      console.error('price list', r.status, JSON.stringify(j).slice(0, 400));
      if (r.status === 403 && /SERVICE_DISABLED|has not been used|disabled/i.test(JSON.stringify(j))){ e.message = 'Google’s billing service isn’t switched on for your project, so StuSend can’t read its price list.'; e.enable = ENABLE + (process.env.GCLOUD_PROJECT || 'stutrack-4a248'); }
      throw e;
    }
    all.push(...(j.skus || [])); page = j.nextPageToken || '';
  } while (page);
  return all;
}
// one entry → {free, usd}, or null if it doesn't look the way it should
function read(sku, now){
  const dated = (sku && sku.pricingInfo) || [], info = dated.filter(i => !i.effectiveTime || Date.parse(i.effectiveTime) <= now).at(-1) || dated.at(-1), e = info && info.pricingExpression;
  if (!e || e.usageUnit !== 'count') return null;
  const tiers = (e.tieredRates || []).map(t => ({from:Number(t.startUsageAmount) || 0, each:Number((t.unitPrice || {}).units || 0) + Number((t.unitPrice || {}).nanos || 0) / 1e9})).sort((a, b) => a.from - b.from);
  const paid = tiers.find(t => t.each > 0);
  return paid ? {free:paid.from, usd:round(paid.each * 1e6, 1e4)} : null;
}
// → {pots:{hd:{free, usd}, …}, rate, checked, missing:[names Google's list has nothing for]}
async function check(now = Date.now()){
  const [usd, gbp] = await Promise.all([list('USD'), list('GBP').catch(() => [])]), pots = {}, missing = [];
  for (const [k, p] of Object.entries(POTS)){ const x = read(usd.find(s => s.skuId === p.sku), now); if (x) pots[k] = x; else missing.push(p.name); }
  if (!Object.keys(pots).length) throw new UserError('Google’s price list has changed and StuSend can’t make sense of it. You can fill in the figures yourself from its price page.');
  const sku = gbp.find(s => s.skuId === POTS.hd.sku), rate = sku && Number(((sku.pricingInfo || []).at(-1) || {}).currencyConversionRate);
  return {pots, rate:rate > 0 ? round(rate, 1e4) : null, checked:now, missing};
}
// everything on the list, for lib/watch.js → {id:{name, free, usd}}, with no figures if they don't look the way they should
async function skus(now = Date.now()){ return Object.fromEntries((await list('USD')).map(s => [s.skuId, Object.assign({name:s.description || '', free:null, usd:null}, read(s, now))])); }
module.exports = {check, read, skus};
