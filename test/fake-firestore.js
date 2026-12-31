// A tiny in-memory stand-in for Firestore, with just the parts StuSend uses, so the server code can be tested without Google.
const Module = require('node:module');
class Timestamp { constructor(ms){ this.ms = ms; } toMillis(){ return this.ms; } }
const OP = Symbol('op');
const FieldValue = {serverTimestamp:() => ({[OP]:'now'}), increment:n => ({[OP]:'inc', n}), delete:() => ({[OP]:'del'})};
const times = new Map();                                                   // full path → when it was last written
const store = new Map();                                                   // full path → data
let clock = 0;
const now = () => new Timestamp(Math.max(clock + 1, clock = Math.max(clock + 1, Date.now())));
const plain = v => v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v) && !(v instanceof Timestamp) && !(v instanceof Date) && !v[OP];
const copy = v => Array.isArray(v) ? v.map(copy) : plain(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)])) : v;
function check(v, path){ if (v === undefined) throw new Error(`Firestore: undefined value at ${path}`); if (Array.isArray(v)) v.forEach((x, i) => { if (Array.isArray(x)) throw new Error('Firestore: nested array at ' + path); check(x, path + '.' + i); }); else if (plain(v)) for (const k in v) check(v[k], path + '.' + k); }
function put(into, data, merge){
  for (const [k, v] of Object.entries(data)){
    if (v && v[OP] === 'del') delete into[k];
    else if (v && v[OP] === 'now') into[k] = now();
    else if (v && v[OP] === 'inc') into[k] = (into[k] || 0) + v.n;
    else if (v instanceof Date) into[k] = new Timestamp(v.getTime());
    else if (plain(v)) into[k] = put(merge && plain(into[k]) ? into[k] : {}, v, merge);
    else into[k] = copy(v);
  }
  return into;
}
const snap = (ref, d) => ({id:ref.id, ref, exists:d !== undefined, updateTime:times.has(ref.path) ? new Timestamp(times.get(ref.path)) : undefined, data:() => d === undefined ? undefined : copy(d)});
class Doc {
  constructor(path){ this.path = path; this.id = path.split('/').pop(); if (path.split('/').length % 2) throw new Error('bad doc path ' + path); }
  collection(n){ return new Col(this.path + '/' + n); }
  async get(){ return snap(this, store.get(this.path)); }
  async set(d, o = {}){ check(d, this.path); times.set(this.path, Date.now()); const had = o.merge ? copy(store.get(this.path) || {}) : {}; store.set(this.path, put(had, d, !!o.merge)); }
  async update(d){ check(d, this.path); times.set(this.path, Date.now()); if (!store.has(this.path)) throw new Error('NOT_FOUND: no document to update: ' + this.path); store.set(this.path, put(copy(store.get(this.path)), d, false)); }
  async delete(){ store.delete(this.path); }
}
const val = v => v instanceof Timestamp ? v.ms : v instanceof Date ? v.getTime() : v;
class Query {
  constructor(col, f = []){ this.col = col; this.f = f; }
  where(k, op, v){ return new Query(this.col, [...this.f, q => q.filter(([, d]) => { const x = val(d[k]), y = Array.isArray(v) ? v : val(v); if (x === undefined) return false; return op === '==' ? x === y : op === '<' ? x < y : op === '>' ? x > y : op === 'in' ? y.includes(x) : (() => { throw new Error('op ' + op); })(); })]); }
  orderBy(k, dir = 'asc'){ return new Query(this.col, [...this.f, q => q.filter(([, d]) => d[k] !== undefined).sort((a, b) => (val(a[1][k]) < val(b[1][k]) ? -1 : val(a[1][k]) > val(b[1][k]) ? 1 : 0) * (dir === 'desc' ? -1 : 1))]); }
  count(){ return {get:async () => { const n = (await this.get()).docs.length; return {data:() => ({count:n})}; }}; }
  limit(n){ return new Query(this.col, [...this.f, q => q.slice(0, n)]); }
  select(...ks){ return new Query(this.col, [...this.f, q => q.map(([p, d]) => [p, Object.fromEntries(ks.filter(k => d[k] !== undefined).map(k => [k, d[k]]))])]); }
  async get(){
    const pre = this.col.path + '/', depth = pre.split('/').length;
    let q = [...store].filter(([p]) => p.startsWith(pre) && p.split('/').length === depth);
    for (const f of this.f) q = f(q);
    const docs = q.map(([p, d]) => snap(new Doc(p), d));
    return {docs, empty:!docs.length, size:docs.length};
  }
}
let ids = 0;
class Col extends Query {
  constructor(path){ super(null); this.path = path; this.col = this; if (path.split('/').length % 2 === 0) throw new Error('bad collection path ' + path); }
  doc(id){ return new Doc(this.path + '/' + (id || 'id' + String(++ids).padStart(5, '0'))); }
  async add(d){ const r = this.doc(); await r.set(d); return r; }
}
const db = {
  doc:p => new Doc(p), collection:p => new Col(p),
  batch:() => { const ops = []; return {set:(r, d, o) => ops.push(() => r.set(d, o)), update:(r, d) => ops.push(() => r.update(d)), delete:r => ops.push(() => r.delete()), commit:async () => { for (const o of ops) await o(); }}; },
  runTransaction:async fn => { const ops = []; const r = await fn({get:x => x.get(), set:(x, d, o) => ops.push(() => x.set(d, o)), update:(x, d) => ops.push(() => x.update(d)), delete:x => ops.push(() => x.delete())}); for (const o of ops) await o(); return r; },
  recursiveDelete:async r => { for (const p of [...store.keys()]) if (p === r.path || p.startsWith(r.path + '/')) store.delete(p); }
};
const load = Module._load;
Module._load = function(name, ...rest){
  if (name === 'firebase-admin/app') return {initializeApp(){}};
  if (name === 'firebase-admin/firestore') return {getFirestore:() => db, FieldValue, Timestamp};
  return load.call(this, name, ...rest);
};
module.exports = {store, db, Timestamp, FieldValue};
