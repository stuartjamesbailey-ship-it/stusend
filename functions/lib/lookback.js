/* Finds pages that existed at some point in the last hour and are now nowhere: not in Pages, not in a book, not among deleted pages.
   Firestore can be read as it was at any moment in the last hour. Nothing personal is returned, only where each page was and when. */
const {Timestamp} = require('firebase-admin/firestore');

module.exports = async function lookBack(db, uid, minutes, putBack){
  const books = db.collection(`stusend/data/users/${uid}/books`), trash = db.collection(`stusend/data/users/${uid}/trash`);
  const pagesOf = id => books.doc(id).collection('pages');
  const look = async get => {
    const at = new Map(), b = await get(books.select('type', 'deletedAt', 'createdAt'));
    for (const d of b.docs){
      const place = d.id === 'inbox' ? 'Pages' : `${d.data().deletedAt ? 'deleted ' : ''}${d.data().type || 'text'} book`;
      for (const p of (await get(pagesOf(d.id).select('words', 'sentAt'))).docs) at.set(p.id, {place, path:p.ref.path, words:p.data().words, sent:!!p.data().sentAt});
    }
    for (const p of (await get(trash.select('words', 'sentAt', 'fromBook'))).docs) at.set(p.id, {place:'deleted pages', path:p.ref.path, words:p.data().words, sent:!!p.data().sentAt});
    return at;
  };
  const now = await look(q => q.get()), seen = [];
  for (const m of minutes){
    const readTime = Timestamp.fromMillis(Date.now() - m * 60e3);
    try { seen.push({m, readTime, at:await db.runTransaction(t => look(q => t.get(q)), {readOnly:true, readTime})}); } catch(e){ seen.push({m, error:e.message.slice(0, 160)}); }
  }
  const good = seen.filter(s => s.at), ids = new Set(good.flatMap(s => [...s.at.keys()])), moved = [], lost = [];
  let n = 0;
  for (const id of ids){
    const path = good.map(s => (s.at.get(id) || {}).place || 'nowhere'), end = (now.get(id) || {}).place || 'nowhere';
    if (new Set([...path, end]).size === 1) continue;
    const last = good.slice().reverse().find(s => s.at.has(id)), w = last.at.get(id);
    moved.push({page:++n, words:w.words, sent:w.sent, was:good.map((s, i) => `${s.m} min ago: ${path[i]}`), now:end});
    if (end !== 'nowhere') continue;
    lost.push(n);
    if (putBack){
      const old = await db.runTransaction(t => t.get(db.doc(w.path)), {readOnly:true, readTime:last.readTime}), data = old.data();
      delete data.deletedAt; delete data.fromBook;
      await putBack(id, data);
    }
  }
  return {pagesNow:now.size, errors:seen.filter(s => s.error).map(s => ({m:s.m, error:s.error})), moved, lost};
};
