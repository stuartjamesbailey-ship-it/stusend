// A pretend BigQuery holding Google's billing export. B.state: 'off', 'waiting' or 'ok'
const B = module.exports = {state:'off', asked:[], rows:[], upto:0,
  answer(url, o){
    const ok = j => ({ok:true, status:200, json:async () => j}), u = url.split('/projects/')[1], body = o && o.body ? JSON.parse(o.body) : null; B.asked.push({u, body});
    if (B.state === 'broken') return {ok:false, status:500, json:async () => ({error:{message:'Backend error'}})};
    if (B.state === 'off') return {ok:false, status:404, json:async () => ({error:{message:'Not found: Dataset'}})};
    if (/\/tables/.test(u)) return ok(B.state === 'waiting' ? {} : {tables:[{tableReference:{tableId:'something_else'}}, {tableReference:{tableId:'gcp_billing_export_v1_0A1B2C_3D4E5F_A6B7C8'}}]});
    if (/\/datasets\//.test(u)) return ok({location:'EU'});
    const table = (fields, rows) => ok({jobComplete:true, schema:{fields:fields.map(name => ({name}))}, rows:rows.length ? rows.map(r => ({f:r.map(v => ({v}))})) : undefined});
    return /upto/.test(body.query) ? table(['upto'], [[B.upto ? String(B.upto) : null]]) : table(['day', 'id', 'sku', 'unit', 'n', 'cost'], B.rows);
  }};
