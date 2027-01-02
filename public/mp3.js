// Puts the finishing touches to an MP3: joins the pieces and adds the title and chapter markers (ID3v2.3 CHAP and CTOC frames).
// Podcast apps such as Pocket Casts read these. Every piece is 24 kHz mono at 64 kbps, so they join without re-encoding.
export const FRAME_BYTES = 192, FRAME_MS = 24;
export const msOf = bytes => Math.floor(bytes / FRAME_BYTES) * FRAME_MS;

const cat = list => { const out = new Uint8Array(list.reduce((a, b) => a + b.length, 0)); let at = 0; for (const b of list){ out.set(b, at); at += b.length; } return out; };
const u32 = n => new Uint8Array([n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255]);
const syncsafe = n => new Uint8Array([n >>> 21 & 127, n >>> 14 & 127, n >>> 7 & 127, n & 127]);
const latin = s => Uint8Array.from(s, c => c.charCodeAt(0) & 255);
function utf16(s){ const b = new Uint8Array(2 + s.length * 2); b[0] = 0xff; b[1] = 0xfe; for (let i = 0; i < s.length; i++){ const c = s.charCodeAt(i); b[2 + i * 2] = c & 255; b[3 + i * 2] = c >> 8; } return b; }
const frame = (id, body) => cat([latin(id), u32(body.length), new Uint8Array(2), body]);
const text = (id, s) => frame(id, cat([new Uint8Array([1]), utf16(String(s))]));

// chapters: [{title, start}] in milliseconds
export function id3({title, album, artist = 'StuSend', chapters = [], ms, date = new Date()}){
  const frames = [text('TIT2', title), text('TALB', album || title), text('TPE1', artist), text('TCON', 'Audiobook'), text('TYER', String(date.getFullYear()))];
  const list = chapters.slice(0, 255);
  if (list.length > 1){
    frames.push(frame('CTOC', cat([latin('toc\0'), new Uint8Array([3, list.length]), ...list.map((c, i) => latin(`ch${i}\0`)), text('TIT2', 'Contents')])));
    list.forEach((c, i) => frames.push(frame('CHAP', cat([latin(`ch${i}\0`), u32(Math.round(c.start)), u32(Math.round(i + 1 < list.length ? list[i + 1].start : ms)), u32(0xffffffff), u32(0xffffffff), text('TIT2', c.title)]))));
  }
  const body = cat(frames), pad = 1024;
  return cat([latin('ID3'), new Uint8Array([3, 0, 0]), syncsafe(body.length + pad), body, new Uint8Array(pad)]);
}

/* Cut a script's items into requests of a sensible size. A request never crosses from one page to the next, so changing a page
   only means asking for that page again. Gemini's pieces already say which request they go in (g), as it's the requests that are limited.
   → [{items, first}]  */
export function requests(items, max = 5000, most = 40){
  const out = []; let cur = null, n = 0;
  items.forEach((it, i) => {
    if (!cur || (it.g ?? null) !== cur.g || (it.g == null && (it.page !== cur.page || n + it.text.length > max || cur.items.length >= most))){ cur = {items:[], first:i, page:it.page, g:it.g ?? null}; out.push(cur); n = 0; }
    cur.items.push(it); n += it.text.length;
  });
  return out;
}
