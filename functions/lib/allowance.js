/* StuSend: Google's free monthly allowances for its cloud voices, what it charges after them, and where StuSend warns and stops.

   There are four separate allowances ("pots"), one for each of Google's billing codes (SKUs). WaveNet and Standard voices share one, and so do
   Neural2 and Polyglot; that's how Google bills them, whatever the names in its price list say. Each belongs to the whole billing account and
   starts again each month. The limits and prices below are only to begin with: Settings keeps its own, typed in or fetched by lib/prices.js. */
const POTS = {
  hd:{name:'Natural voices', note:'Chirp 3 HD', sku:'F977-2280-6F1B', free:1e6, usd:30},
  studio:{name:'Studio voices', note:'Older premium voices', sku:'84AB-48C0-F9C3', free:1e6, usd:160},
  neural:{name:'Neural voices', note:'Neural2', sku:'FEBD-04B6-769B', free:1e6, usd:16},
  basic:{name:'WaveNet voices', note:'WaveNet and Standard', sku:'9D01-5995-B545', free:4e6, usd:4}
};
const KEYS = Object.keys(POTS);

/* ---------- settings: {pots:{hd:{free, usd}, …}, rate, warn, stop, checked} ----------
   free: characters a month. usd: dollars per million after that, as on Google's page. rate: pounds to the dollar.
   warn and stop: percentages of each pot. checked: when the figures last came from Google. A gap left empty goes back to the usual. */
const within = (v, lo, hi, dflt) => { const n = v == null || v === '' ? NaN : Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
function clean(saved){
  const s = saved || {}, p = s.pots || {};
  return {pots:Object.fromEntries(KEYS.map(k => { const x = p[k] || {}; return [k, {free:Math.round(within(x.free, 0, 1e9, POTS[k].free)), usd:within(x.usd, 0, 1e4, POTS[k].usd)}]; })),
    rate:within(s.rate, .01, 100, .78), warn:within(s.warn, 1, 100, 80), stop:within(s.stop, 0, 100, 95), checked:Number(s.checked) || null};
}

/* ---------- sums ---------- */
const past = (k, used, al) => Math.max(0, used - al.pots[k].free);
const percent = (used, free) => free ? used / free * 100 : used ? 100 : 0;
const cost = (usage, al) => KEYS.reduce((a, k) => a + past(k, usage[k] || 0, al) / 1e6 * al.pots[k].usd * al.rate, 0);        // in pounds, roughly
const limit = (k, al) => al.pots[k].free * al.stop / 100;
// how each pot stands this month → {hd:{name, note, free, usd, used, pc, state:null|'warn'|'stop'}, …}
const standing = (usage, al) => Object.fromEntries(KEYS.map(k => {
  const used = usage[k] || 0, {free, usd} = al.pots[k], pc = percent(used, free);
  return [k, {name:POTS[k].name, note:POTS[k].note, free, usd, used, pc, state:!used ? null : pc >= al.stop ? 'stop' : pc >= al.warn ? 'warn' : null}];
}));
/* What would reading this many more characters (add: {hd:n, …}) do?
   → {pots:[{key, name, add, after, free, pc, over, stop}], stopped, over, extra, month}: over is how many would be charged for, extra the cost in pounds */
function quote(usage, add, al){
  const pots = KEYS.filter(k => add[k] > 0).map(k => {
    const was = usage[k] || 0, after = was + add[k], {free} = al.pots[k];
    return {key:k, name:POTS[k].name, add:add[k], after, free, pc:percent(after, free), over:past(k, after, al) - past(k, was, al), stop:after > limit(k, al)};
  });
  const month = cost(Object.assign({}, usage, Object.fromEntries(pots.map(p => [p.key, p.after]))), al);
  return {pots, stopped:pots.some(p => p.stop), over:pots.reduce((a, p) => a + p.over, 0), extra:month - cost(usage, al), month};
}

module.exports = {POTS, KEYS, clean, cost, standing, quote};
