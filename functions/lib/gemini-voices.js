/* StuSend: what there is to know about Gemini's speech models and voices without asking Google, and how pieces of a book are shared out between requests.
   Kept apart from gemini-tts.js, which does the asking, so that speech.js can use it too. */
// in and out: dollars per million tokens on the Paid tier from 1 January 2027, as on aistudio.google.com/docs/pricing. A second of audio is 25 tokens
const MODELS = {flash:{id:'gemini-3.8-flash-tts', name:'3.8 Flash TTS', in:1, out:18}, lite:{id:'gemini-3.8-flash-lite-tts', name:'3.8 Flash-Lite TTS', in:1, out:12}};
const TOKENS_A_SECOND = 25, MAX = 5000, MOST = 40;                             // the most characters and pieces in one request: about six minutes, well inside Google's limit of eleven
const WOMEN = ['Achernar', 'Aoede', 'Autonoe', 'Callirrhoe', 'Despina', 'Erinome', 'Gacrux', 'Kore', 'Laomedeia', 'Leda', 'Pulcherrima', 'Sulafat', 'Vindemiatrix', 'Zephyr'];
const MEN = ['Achird', 'Algenib', 'Algieba', 'Alnilam', 'Charon', 'Enceladus', 'Fenrir', 'Iapetus', 'Orus', 'Puck', 'Rasalgethi', 'Sadachbia', 'Sadaltager', 'Schedar', 'Umbriel', 'Zubenelgenubi'];
const BUILT_IN = new Set([...WOMEN, ...MEN]);

const PACE = [[.72, 'speaking very slowly and clearly'], [.95, 'speaking slowly'], [1.05, ''], [1.25, 'speaking a little quickly'], [9, 'speaking quickly']];
const styleOf = (style, speed) => [String(style || '').replace(/\s+/g, ' ').trim().slice(0, 200), PACE.find(([to]) => (Number(speed) || 1) <= to)[1]].filter(Boolean).join(', ');
const reader = it => `${it.name}|${it.style || ''}`;
/* Which pieces can share a request: the same reader in the same style, or two of them if both voices are built in, as Google only allows those together.
   → the same items with g, the number of the request each belongs to. A request never crosses from one page to the next */
function group(items, {max = MAX, most = MOST} = {}){
  let g = -1, chars = 0, n = 0, who = new Set(), last = null;
  return items.map(it => {
    const len = it.text.length, both = new Set([...who, reader(it)]), slow = Math.min(1, Number(it.speed) || 1);
    const fits = last && last.page === it.page && chars + len / slow <= max && n < most && (both.size === 1 || (both.size === 2 && [...both].every(x => BUILT_IN.has(x.split('|')[0]))));
    if (!fits){ g++; chars = 0; n = 0; who = new Set(); }
    chars += len / slow; n++; who.add(reader(it)); last = it;
    return Object.assign({}, it, {g});
  });
}

module.exports = {MODELS, BUILT_IN, WOMEN, MEN, TOKENS_A_SECOND, styleOf, group, reader};
