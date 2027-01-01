// A pretend Cloud Billing price list, in the shape the real one had on 1 January 2027. P.skus: {id:[what Google calls it, free, $ per million]}
const P = module.exports = {state:'ok', rate:.7825000000003032, asked:[],
  skus:{'F977-2280-6F1B':['Count of characters for Chirp3-HD voices', 1e6, 30], '84AB-48C0-F9C3':['Count of characters for using Studio voices.', 1e6, 160], 'FEBD-04B6-769B':['Count of characters for using wavenet voices', 1e6, 16],
    '9D01-5995-B545':['Count of characters for using standard voices', 4e6, 4], 'A247-37D7-C094':['Count of characters for Chirp Voice Cloning', 0, 60], 'DCF3-CB17-8262':['Cloud TTS API audio output token count for Gemini 2.5 Pro', 0, 20]},
  answer(url){
    const u = new URL(url), cur = u.searchParams.get('currencyCode'), rate = cur === 'GBP' ? P.rate : 1, money = n => { const v = Math.round(n * rate * 1e9) ; return {currencyCode:cur, units:String(Math.floor(v / 1e9)), nanos:v % 1e9}; }; P.asked.push(cur);
    if (P.state === 'off') return {ok:false, status:403, json:async () => ({error:{code:403, message:'Cloud Billing API has not been used in project test before or it is disabled.', details:[{reason:'SERVICE_DISABLED'}]}})};
    if (P.state === 'down') return {ok:false, status:503, json:async () => ({error:{message:'Unavailable'}})};
    return {ok:true, status:200, json:async () => ({skus:Object.entries(P.skus).map(([skuId, [description, free, usd]]) => ({skuId, description, pricingInfo:[{summary:'', effectiveTime:'2027-01-01T08:00:00Z', currencyConversionRate:rate,
      pricingExpression:{usageUnit:'count', displayQuantity:1000000, baseUnit:'count', baseUnitConversionFactor:1, tieredRates:[...(free ? [{startUsageAmount:0, unitPrice:money(0)}] : []), {startUsageAmount:free, unitPrice:money(usd / 1e6)}]}}]})), nextPageToken:''})};
  }};
