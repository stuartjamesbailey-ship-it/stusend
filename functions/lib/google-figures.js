/* Google's own figures, for Settings → Allowance and spending. Read-only, and looked up when that part of Settings is opened.

   Cost: a Cloud Billing budget posts the month's spend on the whole project several times a day to StuSchedule, whose spending guard keeps
   the last figure in users/{uid}/stuschedule/billing and its limit in …/settings. StuSend only ever reads those two.

   Characters: Google has no live count that an app can read. Its billing export, once switched on (billing-setup.sh), puts each day's use in
   BigQuery, by kind of voice. It runs hours behind, sometimes more than a day. */
const TTS = require('./tts');
const {POTS} = require('./allowance');
const P = process.env.GCLOUD_PROJECT || 'stutrack-4a248', DATASET = 'billing_export', BQ = `https://bigquery.googleapis.com/bigquery/v2/projects/${P}`;
const TZ = 'America/Los_Angeles', KEEP = 20 * 60e3;                          // Google's days and months are Pacific time

const num = v => { const n = Number(v); return v == null || v === '' || !isFinite(n) ? null : n; };

/* ---------- cost ---------- */
async function cost(db, uid){
  const [b, s] = await Promise.all(['billing', 'settings'].map(d => db.doc(`users/${uid}/stuschedule/${d}`).get()));
  const g = (b.exists && b.data()) || {}, l = g.last, st = (s.exists && s.data().billing) || {}, limit = num(st.limit);
  if (!l && !s.exists) return null;                                          // StuSchedule isn't there, or hasn't been set up
  return {cost:l ? num(l.cost) : null, currency:(l && l.currency) || 'GBP', at:(l && num(l.at)) || null, month:l ? TTS.monthKey(new Date(l.since || l.at)) : null,
    limit:limit > 0 ? limit : 5, on:![false, 0, '0'].includes(st.on), off:!!(l && ['disconnected', 'already-off'].includes(l.action))};   // the same defaults as the guard's own
}

/* ---------- characters ---------- */
class Off extends Error {}
async function bq(path, body){
  const r = await TTS.deps.fetch(BQ + path, {method:body ? 'POST' : 'GET', headers:{Authorization:`Bearer ${await TTS.deps.token()}`, 'Content-Type':'application/json'}, body:body ? JSON.stringify(body) : undefined});
  const j = await r.json().catch(() => ({}));
  if (r.ok) return j;
  const m = (j.error && j.error.message) || `error ${r.status}`;
  if (r.status === 404 || r.status === 403) throw new Off(m);                // nothing set up yet, or not allowed to look
  throw new Error(m);
}
const sql = table => ({
  use:`SELECT FORMAT_DATE('%Y-%m-%d', DATE(usage_start_time, '${TZ}')) AS day, sku.id AS id, sku.description AS sku, usage.unit AS unit, SUM(usage.amount) AS n,
  SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS cost
FROM \`${table}\`
WHERE project.id = @project AND service.description LIKE '%Text-to-Speech%' AND usage_start_time >= TIMESTAMP(@from, '${TZ}')
GROUP BY day, id, sku, unit ORDER BY day DESC, n DESC`,
  upto:`SELECT UNIX_MILLIS(MAX(usage_end_time)) AS upto FROM \`${table}\` WHERE project.id = @project AND usage_start_time >= TIMESTAMP(@from, '${TZ}')`
});
async function query(q, from, location){
  const p = (name, value) => ({name, parameterType:{type:'STRING'}, parameterValue:{value}});
  const r = await bq('/queries', {query:q, useLegacySql:false, location, timeoutMs:25000, maxResults:2000, maximumBytesBilled:String(2e9), parameterMode:'NAMED', queryParameters:[p('project', P), p('from', from)]});
  if (!r.jobComplete) throw new Error('Google took too long to answer.');
  const f = r.schema.fields.map(x => x.name); return (r.rows || []).map(row => Object.fromEntries(row.f.map((c, i) => [f[i], c.v])));
}
let kept = null;
async function characters(now = Date.now()){
  if (kept && now - kept.at < KEEP) return kept.r;
  let r;
  try {
    const set = await bq(`/datasets/${DATASET}`), t = ((await bq(`/datasets/${DATASET}/tables?maxResults=200`)).tables || []).map(x => x.tableReference.tableId).filter(x => /^gcp_billing_export_v1_\w+$/.test(x));
    if (!t.length) return {state:'waiting'};
    const month = TTS.monthKey(new Date(now)), [y, m] = month.split('-').map(Number), before = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    const q = sql(`${P}.${DATASET}.${t[0]}`), [rows, [u]] = await Promise.all([query(q.use, `${before}-01`, set.location), query(q.upto, `${before}-01`, set.location)]), upto = num(u && u.upto);
    if (!upto) return {state:'waiting'};
    r = {state:'ok', upto, months:[month, before].map(k => {
      const mine = rows.filter(x => x.day.startsWith(k)), kinds = new Map(), days = new Map();
      for (const x of mine){
        // by pot where it's one of the four, as Google's own names for them are misleading ("wavenet" is Neural2)
        const n = num(x.n) || 0, pot = Object.values(POTS).find(p => p.sku === x.id), name = pot ? `${pot.name} (${pot.note})` : x.sku, c = kinds.get(name) || {name, unit:x.unit, n:0, cost:0}; c.n += n; c.cost += num(x.cost) || 0; kinds.set(name, c); days.set(x.day, (days.get(x.day) || 0) + n);
      }
      return {month:k, n:mine.reduce((a, x) => a + (num(x.n) || 0), 0), cost:Math.max(0, mine.reduce((a, x) => a + (num(x.cost) || 0), 0)), kinds:[...kinds.values()].sort((a, b) => b.n - a.n), days:[...days].map(([day, n]) => ({day, n}))};
    })};
  } catch(e){
    if (e instanceof Off) return {state:'off'};
    console.error('billing export', e); return {state:'error', message:String(e.message).slice(0, 200)};
  }
  kept = {at:now, r}; return r;
}

const figures = async (db, uid) => { const [c, n] = await Promise.all([cost(db, uid).catch(e => { console.error('spending', e); return null; }), characters()]); return {cost:c, characters:n}; };
module.exports = {figures, cost, characters, sql, forget:() => { kept = null; }, DATASET};
