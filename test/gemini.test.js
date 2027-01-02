// Gemini API TTS: kept apart from the classic voices, free first, and never running away with your money.
const test = require('node:test'), assert = require('node:assert');
process.env.OWNER_HASH = require('crypto').createHash('sha256').update('me@example.com').digest('hex'); process.env.GCLOUD_PROJECT = 'test';
const F = require('./fake-firestore'), G = require('./fake-gemini');
const TTS = require('../functions/lib/tts'), GT = require('../functions/lib/gemini-tts'), GV = require('../functions/lib/gemini-voices'), SP = require('../functions/lib/speech'), GA = require('../functions/gemini-keys');
const classic = []; TTS.deps.token = async () => 't';
TTS.deps.fetch = async (url, o) => { classic.push({url, body:o.body && JSON.parse(o.body)}); return url.endsWith('/voices') ? {ok:true, status:200, json:async () => ({voices:[{name:'en-GB-Chirp3-HD-Kore', ssmlGender:'FEMALE'}, {name:'en-GB-Neural2-B', ssmlGender:'MALE'}, {name:'Kore', ssmlGender:'FEMALE'}]})} : {ok:true, status:200, json:async () => ({audioContent:Buffer.alloc(48000).toString('base64'), skus:[]})}; };
let now = Date.parse('2027-01-02T10:00:00Z'); const slept = []; GT.deps.now = () => now; GT.deps.sleep = async ms => { slept.push(ms / 1000); }; GT.deps.fetch = (...a) => G.fetch(...a); G.now = () => GA.dayOf(now);
const {stusend:S} = require('../functions/index.js'), auth = {uid:'u1', token:{email:'me@example.com', email_verified:true}}, run = (fn, d) => S[fn].run({data:d, auth}), audio = (action, d) => run('audio', Object.assign({action}, d)), books = (action, d) => run('books', Object.assign({action}, d));
const FREE = 'free-key-abcdefghijklmnop', PAID = 'billed-key-abcdefghijklmnop', KEY = 'stusend/data/users/u1/usage/gemini';
const set = async over => (await audio('saveSettings', {settings:Object.assign((await audio('settings')).settings, over)})).settings, now_ = async () => (await audio('usage')).gemini;
const say = (text = 'A short sentence to read out.', over) => audio('speak', {title:'Test', items:[Object.assign({name:'gemini:Kore', text, speed:1, gap:.5}, over)]}), keys = () => G.asked.splice(0).map(a => a.key === FREE ? 'free' : 'paid');

test('a Gemini voice or model can never reach Google’s Cloud Text-to-Speech', async () => {
  const one = name => TTS.readAloud([{name, text:'Hello', speed:1, gap:0}]), n = classic.length;
  for (const name of ['gemini-3.8-flash-tts', 'gemini:Kore', 'Kore', 'en-GB-gemini-3.8-flash-tts', 'en-GB-Chirp4-HD-Kore', 'models/gemini-3.8-flash-tts', '', 'en-GB-Chirp3-HD-Kore gemini-2.5-flash-tts']) await assert.rejects(one(name), /classic cloud voices/, name);
  assert.equal(classic.length, n, 'nothing was sent');
  for (const name of ['en-GB-Chirp3-HD-Kore', 'en-GB-Neural2-B', 'fr-FR-Wavenet-A', 'it-IT-Standard-B', 'en-GB-Studio-C', 'en-US-Polyglot-1']) await one(name);
  assert.ok(classic.slice(n).every(c => c.url.startsWith('https://texttospeech.googleapis.com/') && !/gemini/i.test(JSON.stringify(c.body))));
  await assert.rejects(audio('speak', {items:[{name:'gemini-3.8-flash-tts', text:'Hi'}]}), /doesn’t know that voice/); assert.ok(GT.API.startsWith('https://generativelanguage.googleapis.com/v1beta/'));
});

test('the request: words kept apart from how to read them, one reader or two', () => {
  const it = (name, text, over) => Object.assign({name, text, speed:1, gap:.6, style:'calm and warm', page:'p'}, over);
  let r = GT.request([it('Kore', 'First <b>one</b>.'), it('Kore', 'Second.', {gap:.3}), it('Kore', 'Third.')]);
  assert.deepEqual(r, {contents:[{role:'user', parts:[{text:'First b one /b . <long pause>\n\nSecond. <short pause>\n\nThird.', speech_metadata:{style:'calm and warm'}}]}], generationConfig:{responseModalities:['AUDIO'], speechConfig:{voiceConfig:{voice:'Kore'}}}});
  r = GT.request([it('Kore', 'Buongiorno.', {style:'speaking slowly'}), it('Charon', 'Good morning.'), it('Kore', 'Grazie.', {style:'speaking slowly'})]);
  assert.deepEqual(r.contents[0].parts.map(p => p.speech_metadata), [{speaker:'Reader 1', style:'speaking slowly'}, {speaker:'Reader 2', style:'calm and warm'}, {speaker:'Reader 1', style:'speaking slowly'}]);
  assert.deepEqual(r.generationConfig.speechConfig.multiSpeakerVoiceConfig.speakerVoiceConfigs, [{speaker:'Reader 1', voiceConfig:{prebuiltVoiceConfig:{voiceName:'Kore'}}}, {speaker:'Reader 2', voiceConfig:{prebuiltVoiceConfig:{voiceName:'Charon'}}}]);
  assert.equal('speech_metadata' in GT.request([it('Kore', 'Plain.', {style:''})]).contents[0].parts[0], false);
  assert.deepEqual([GV.styleOf('calm', 1), GV.styleOf('calm', .8), GV.styleOf('', .7), GV.styleOf('', 1)], ['calm', 'calm, speaking slowly', 'speaking very slowly and clearly', '']);
  // as few requests as will do: two built-in readers can share, a third or one from the library can't, and pages are kept apart
  const g = list => GV.group(list).map(x => x.g);
  assert.deepEqual(g([it('Kore', 'a'), it('Charon', 'b'), it('Kore', 'c'), it('Puck', 'd'), it('Puck', 'e', {page:'q'})]), [0, 0, 0, 1, 2]); assert.deepEqual(g([it('en-gb-harriet', 'a'), it('en-gb-harriet', 'b'), it('Kore', 'c')]), [0, 0, 1]);
  assert.deepEqual(g([it('Kore', 'x'.repeat(3000)), it('Kore', 'x'.repeat(1900)), it('Kore', 'x'.repeat(200))]), [0, 0, 1]); assert.deepEqual(g([it('Kore', 'x'.repeat(3000), {speed:.7}), it('Kore', 'x'.repeat(1900), {speed:.7})]), [0, 1], 'slower speech takes longer');
});

test('the pauses in a recording say where each piece starts', async () => {
  const items = ['The title of the page.', 'The first paragraph is a fair bit longer than that, with a comma, and it goes on for a while.', 'Short.', 'Then another ordinary paragraph that finishes things off nicely.'].map((text, i) => ({name:'Kore', text, speed:1, gap:[1, .6, 3, 1.5][i], style:''}));
  const pcm = Int16Array.from(G.sound(GT.request(items))), s = GT.split(pcm, items); assert.equal(s.pieces.length, 4); s.pieces.forEach((p, i) => assert.ok(Math.abs(p.length / 24000 - (items[i].text.length + 1) / 15) < .4, `piece ${i}: ${p.length / 24000}`));
  const r = await GT.toMp3(pcm, items); assert.equal(r.starts[0], 0); assert.ok(Math.abs(r.starts[3] - r.starts[2] - (3 + .55) * 1000) < 350, 'the gap asked for, not the pause it left'); assert.equal(r.mp3.length % 192, 0);
  // no pauses to go by: the recording is left alone, with a best guess at the places
  const flat = Int16Array.from({length:24000 * 12}, (_, i) => Math.sin(i / 20) * 5000), f = GT.split(flat, items); assert.equal(f.pieces, undefined); assert.equal(f.starts.length, 4); assert.ok(f.starts.every((x, i) => !i || x > f.starts[i - 1]));
  assert.ok(Math.abs((await GT.toMp3(flat, items)).ms - 13500) < 100);
});

test('what Google’s errors mean', () => {
  const m = x => GT.meaning(x), why = x => m(x).why;
  assert.deepEqual([why(G.quota('Day', true, 10, 27)), why(G.quota('Minute', true, 3, 11.7)), why(G.quota('Day', true, 0, 27)), why(G.vague), why(G.depleted)], ['daily', 'minute', 'none', 'unclear', 'prepay']);
  assert.deepEqual([m(G.quota('Day', true, 10, 27)).limit, m(G.quota('Minute', true, 3, 11.7)).wait, m(G.quota('Day', true, 10, 27)).free, m(G.quota('Day', false, 10, 27)).free, m(G.vague).free], [10, 12, true, false, null]);
  const both = G.quota('Minute', true, 3, 12); both.body.error.details[0].violations.push(G.quota('Day', true, 10, 1).body.error.details[0].violations[0]); assert.equal(why(both), 'daily', 'both at once is daily');
  assert.equal(why({status:429, body:G.depleted.body}), 'prepay', 'as it was before September 2026'); assert.equal(why({status:402, body:{}}), 'prepay'); assert.deepEqual([why({status:500, body:{}}), why({status:0, body:{error:{message:'x'}}}), why({status:404, body:{}}), why({status:400, body:{error:{message:'Bad voice'}}})], ['busy', 'busy', 'model', 'other']);
});

test('keys are checked to be what they’re meant to be', async () => {
  let r = await say(); assert.equal(r.stop, 'nokey');
  await assert.rejects(audio('geminiKey', {slot:'free', key:PAID}), /billing switched on.*hasn’t saved/); await assert.rejects(audio('geminiKey', {slot:'free', key:'wrong-key-abcdefghijklmnop'}), /didn’t accept/); await assert.rejects(audio('geminiKey', {slot:'free', key:'short'}), /doesn’t look like/);
  assert.equal((await now_()).hasFree, false); r = await audio('geminiKey', {slot:'free', key:FREE}); assert.deepEqual([r.checked, r.usage.gemini.hasFree, r.usage.gemini.hasPaid], ['free', true, false]);
  await assert.rejects(audio('geminiKey', {slot:'paid', key:FREE + 'x'}), /Free tier/); await assert.rejects(audio('geminiKey', {slot:'paid', key:FREE}), /already saved/); await audio('geminiKey', {slot:'paid', key:PAID});
  const out = JSON.stringify([await audio('settings'), await run('getSettings', {}), await books('home')]); assert.ok(!out.includes(FREE) && !out.includes(PAID), 'keys never come back to the page');
  // the one used for AI commands can be used, if it's free
  await F.db.doc('stusend/secrets/users/u1').set({geminiKey:'billed-ai-abcdefghijklmnop'}, {merge:true}); await assert.rejects(audio('geminiKey', {slot:'free', useAi:true}), /billing switched on/);
});

test('free first; the paid key only once Google says today’s has gone, and only if you’ve said so; then free again tomorrow', async () => {
  G.daily = 2; keys(); let s = await set({}); assert.equal(s.gemini.fallback, false, 'off to begin with');
  let r = await say(); assert.ok(r.mp3 && !r.paid && r.ms > 1500); await say(); assert.deepEqual(keys(), ['free', 'free']); let g = await now_(); assert.deepEqual([g.used, g.out, g.limit], [2, false, null]);
  // free only: a calm stop, not an error, and it doesn't ask again that day
  r = await say(); assert.deepEqual([r.stop, r.mp3, r.message], ['daily', undefined, 'That’s all of today’s free Gemini requests. There’ll be more at 8am tomorrow.']); assert.deepEqual(keys(), ['free']); await say(); await say(); assert.deepEqual(keys(), [], 'no pestering'); assert.deepEqual(slept, []);
  g = await now_(); assert.deepEqual([g.out, g.limit, new Date(g.resets).toISOString()], [true, 2, '2027-01-03T08:00:00.000Z']);
  // the switch on: straight to the paid key for the rest of the day
  await set({gemini:{fallback:true}}); r = await say(); assert.ok(r.mp3 && r.paid); await say(); assert.deepEqual(keys(), ['paid', 'paid']); g = await now_(); assert.ok(g.paid.n === 2 && g.paid.pounds > 0 && g.paid.pounds < .01); assert.equal(g.recent[0].paid, true);
  assert.equal((await audio('speak', {sample:true, items:[{name:'gemini:Kore', text:'Hello'}]})).stop, 'daily', 'a sample never uses it'); assert.deepEqual(keys(), []);
  // one minute to midnight in California, then one minute past
  now = Date.parse('2027-01-03T07:59:00Z'); await say(); assert.deepEqual(keys(), ['paid']); now = Date.parse('2027-01-03T08:01:00Z'); r = await say(); assert.equal(r.paid, false); assert.deepEqual(keys(), ['free']); assert.deepEqual([(await now_()).used, (await now_()).out], [1, false]);
  // it runs out partway through: that piece carries on with the paid key, in the same go
  await say(); keys(); r = await say(); assert.equal(r.paid, true); assert.deepEqual(keys(), ['free', 'paid']);
  // each model has its own daily limit
  await set({gemini:{fallback:true, model:'lite'}}); r = await say(); assert.equal(r.paid, false); assert.equal(G.asked.at(-1).model, 'gemini-3.8-flash-lite-tts'); keys(); await set({gemini:{fallback:true, model:'flash'}}); G.daily = 1000;
});

test('too many in a minute is a short wait, never a reason to pay', async () => {
  now = Date.parse('2027-01-04T12:00:00Z'); await set({gemini:{fallback:true}}); keys(); slept.length = 0;
  G.says = ({free}) => free && G.quota('Minute', true, 3, 11.7); let r = await say(); assert.deepEqual(r, {wait:13}); assert.deepEqual(keys(), ['free']);
  G.says = ({free}) => free && G.vague; r = await say(); assert.deepEqual(r, {wait:20, unclear:true}); assert.deepEqual(keys(), ['free'], 'an unexplained 429 isn’t the daily limit either'); assert.equal((await now_()).out, false); G.says = null;
});

test('Prepay credit running out stops it at once, for good', async () => {
  now = Date.parse('2027-01-05T12:00:00Z'); keys(); slept.length = 0; G.says = ({free}) => free ? G.quota('Day', true, 10, 27) : G.depleted;
  let r = await say(); assert.equal(r.stop, 'prepay'); assert.match(r.message, /Prepay credit has run out.*10 minutes behind.*8am tomorrow/); assert.deepEqual(keys(), ['free', 'paid'], 'once, and not again'); await say(); await say(); assert.deepEqual([keys(), slept], [[], []]); assert.equal((await now_()).stopped, true);
  now = Date.parse('2027-01-06T12:00:00Z'); r = await say(); assert.equal(r.stop, 'prepay'); assert.deepEqual(keys(), ['free'], 'the next day it asks the free key, but still not the paid one');
  await audio('toppedUp'); G.says = ({free}) => free && G.quota('Day', true, 10, 27); r = await say(); assert.equal(r.paid, true); assert.deepEqual([(await now_()).stopped, (await now_()).paid.n], [false, 1]);
  // trouble with the paid key isn't tried again, in case it was charged for
  keys(); G.says = ({free}) => free ? null : {status:503, body:{error:{message:'The model is overloaded.'}}}; await assert.rejects(say(), /hasn’t tried again by itself/); assert.deepEqual(keys(), ['paid']); G.says = null;
});

test('a “free” key that turns out to be charged for is dropped', async () => {
  now = Date.parse('2027-01-07T12:00:00Z'); keys(); G.says = () => G.quota('Minute', false, 10, 5); let r = await say(); assert.equal(r.stop, 'billed'); G.says = null; r = await say(); assert.equal(r.stop, 'billed'); assert.deepEqual(keys(), ['free']); await audio('geminiKey', {slot:'free', key:FREE}); assert.ok((await say()).mp3);
});

test('the phone waits out short pauses itself, and can have both kinds in one go', async () => {
  const {code} = await audio('pair'), app = (body, key) => new Promise((ok, no) => { let c = 200; const res = {set(){ return res; }, status(x){ c = x; return res; }, json(j){ ok({code:c, body:JSON.parse(JSON.stringify(j))}); }, on(){}, getHeader(){}, setHeader(){}}; Promise.resolve(S.app({method:'POST', body, headers:{}, get:h => h.toLowerCase() === 'authorization' && key ? 'Bearer ' + key : undefined, on(){}}, res)).catch(no); }), key = (await app({action:'pair', code, device:'Pixel'})).body.key;
  now = Date.parse('2027-01-08T12:00:00Z'); await set({gemini:{fallback:false}}); keys(); slept.length = 0; let n = 0; G.says = () => n++ ? null : G.quota('Minute', true, 3, 11.7); const c = classic.length;
  const items = [{name:'gemini:Kore', text:'One sentence here.', speed:1, gap:.5}, {name:'gemini:Charon', text:'Another sentence.', speed:1, gap:.5}, {name:'en-GB-Chirp3-HD-Kore', text:'A classic one.', speed:1, gap:.5}, {name:'gemini:Kore', text:'And back again.', speed:.8, gap:.5}];
  let r = await app({action:'speak', id:'none', items}, key); assert.equal(r.code, 200); assert.equal(r.body.starts.length, 4); assert.ok(r.body.starts.every((x, i) => !i || x > r.body.starts[i - 1])); assert.deepEqual(slept, [13]); assert.equal(G.asked.length, 3); assert.equal(G.asked[2].body.contents[0].parts[0].speech_metadata.style, 'speaking slowly');
  assert.equal(classic.length, c + 1); assert.equal(classic.at(-1).body.voice.name, 'en-GB-Chirp3-HD-Kore'); assert.ok(!/classic/i.test(JSON.stringify(G.asked)));
  G.says = () => G.quota('Day', true, 10, 27); r = await app({action:'speak', id:'none', items:items.slice(0, 1)}, key); assert.deepEqual([r.code, r.body.error], [422, 'That’s all of today’s free Gemini requests. There’ll be more at 8am tomorrow.']); G.says = null;
});

test('the big switch: nothing goes to Google’s Cloud Text-to-Speech while it’s off', async () => {
  now = Date.parse('2027-01-09T12:00:00Z'); await set({classic:true, type:'hd', languages:[{code:'en', locale:'en-GB'}, {code:'it', locale:'it-IT'}]});
  const b = await books('create', {title:'T', type:'audio'}), add = (title, html) => books('addPage', {bookId:b.id, prepared:{title, html, lang:'en'}}); await add('One', '<p>This is an ordinary English sentence about the weather.</p><p>Vorrei un tavolo per due, per favore, vicino alla finestra.</p>'); await add('Two', '<p>And here is another ordinary page for the book.</p>');
  let c = await audio('count', {bookId:b.id}); assert.deepEqual(Object.keys(c.total.cloud), ['hd']); assert.equal(c.total.requests, 0);
  const s = await set({classic:false}); assert.equal(s.classic, false); const n = classic.length;
  c = await audio('count', {bookId:b.id}); assert.deepEqual([Object.keys(c.total.cloud), c.total.requests, c.cost.pots], [['gemini'], 2, []]);
  const script = await audio('script', {bookId:b.id}), items = script.files[0].items; assert.ok(items.every(i => i.engine === 'cloud' && i.name === 'gemini:Kore' && i.model === 'flash')); assert.deepEqual([...new Set(items.map(i => i.g))], [0, 1]);
  const r = await audio('speak', {title:'T', items:items.filter(i => i.g === 0).map(({name, text, speed, gap, style, model}) => ({name, text, speed, gap, style, model}))}); assert.ok(r.mp3 && r.starts.length === items.filter(i => i.g === 0).length);
  await assert.rejects(audio('speak', {items:[{name:'en-GB-Chirp3-HD-Kore', text:'Hi'}]}), /switched off/); assert.deepEqual(await audio('voices'), []); await audio('page', {bookId:b.id, pageId:(await books('open', {bookId:b.id})).pages[0].id}); await audio('watch', {force:true});
  assert.ok(classic.slice(n).every(x => !x.url.startsWith('https://texttospeech.googleapis.com/')), 'not even for the list of voices');
  // choices are kept for when it's back on, and the nearest Gemini voice reads in the meantime
  const who = voice => SP.resolve({source:'mixed', levels:[['book', voice]], lang:'en', settings:Object.assign(SP.audioSettings({v:4, classic:false}), {}), phoneVoices:[]}).voice;
  assert.deepEqual(['cloud:en-GB-Chirp3-HD-Puck', 'cloud:@m.neural', 'cloud:en-GB-Neural2-B', 'phone:x', 'gemini:en-gb-harriet'].map(v => who(v)), ['gemini:Puck', 'gemini:Charon', 'gemini:Kore', 'phone:', 'gemini:en-gb-harriet']);
  await books('set', {bookId:b.id, audio:{voice:'cloud:@m.neural', style:'like a  bedtime story'}}); assert.equal((await audio('script', {bookId:b.id})).files[0].items[0].style, 'like a bedtime story'); await set({classic:true}); c = await audio('count', {bookId:b.id}); assert.ok(c.total.cloud.neural && !c.total.cloud.gemini && !c.total.requests);
  // and an old page that doesn't know about any of this leaves it alone
  await set({classic:false, gemini:{model:'lite', fallback:true, style:'calm'}}); const old = (await audio('settings')).settings; delete old.classic; delete old.gemini; const kept = (await audio('saveSettings', {settings:old})).settings; assert.deepEqual([kept.classic, kept.gemini], [false, {model:'lite', fallback:true, textFallback:false, style:'calm'}]);
});

test('Gemini’s voices: the built-in ones, and the library with its accents', async () => { const v = await audio('geminiVoices'); assert.equal(v.length, 33); assert.deepEqual(v.find(x => x.id === 'en-gb-harriet'), {id:'en-gb-harriet', name:'Harriet', gender:'female', lang:'en-GB', accent:'British', about:'Warm and unhurried'}); assert.equal(v.filter(x => x.id === 'Kore').length, 1); });

test('AI commands: the same rules, with a switch of their own', async () => {
  const AIKEY = 'free-ai-abcdefghijklmnopq', secret = F.db.doc('stusend/secrets/users/u1'), page = '<p>' + 'Some ordinary words to tidy up. '.repeat(10) + '</p>', who = () => G.asked.splice(0).map(a => [a.key === FREE ? 'free' : a.key === AIKEY ? 'ai' : a.key === PAID ? 'paid' : a.key, a.model].join(' '));
  const ask = featureId => run('tidy', {html:page, title:'A page', featureId}), text = async () => (await now_()).text, settle = async () => { G.says = null; await audio('geminiKey', {slot:'free', key:FREE}); await audio('toppedUp'); who(); };
  now = Date.parse('2027-02-01T12:00:00Z'); G.says = null; G.daily = 2; await secret.update({geminiKey:null}); await settle(); await set({classic:true, gemini:{fallback:true}}); slept.length = 0;
  assert.equal((await audio('settings')).settings.gemini.textFallback, false, 'off to begin with, whatever reading aloud does'); assert.equal((await run('getSettings', {})).hasGeminiKey, true, 'the free key will do'); assert.equal((await run('getSettings', {})).hasAiKey, false);
  // free first, then a calm stop. It doesn't ask again that day, and the paid key is left alone
  let r = await ask(); assert.ok(r.html.includes('ordinary words') && r.paid === false); await ask(); assert.deepEqual(who(), ['free gemini-flash-lite-latest', 'free gemini-flash-lite-latest']);
  await assert.rejects(ask(), /today's Gemini Flash-Lite allowance \(2 a day\).*Nothing has been charged or changed.*8am tomorrow/); assert.deepEqual(who(), ['free gemini-flash-lite-latest']); await assert.rejects(ask(), /allowance \(2 a day\)/); assert.deepEqual(who(), []);
  // Flash, and reading aloud, have allowances of their own
  const f = await run('features', {action:'save', name:'Word list', prompt:'List the hard words', placement:'end', model:'flash'}), id = f.id || (await run('features', {action:'list'}))[0].id; r = await ask(id); assert.deepEqual([r.placement, r.paid], ['end', false]); assert.ok((await say()).paid === false); assert.deepEqual((await text()).out, {lite:true, flash:false}); who();
  // the switch on: the paid key for the rest of the day, by the model's own name, and added up
  await set({gemini:{fallback:false, textFallback:true}}); const was = (await now_()).paid; r = await ask(); assert.equal(r.paid, true); assert.ok(Math.abs(r.pounds / (await audio('settings')).settings.allowance.rate - (2000 * .3 + 2000 * 2.5) / 1e6) < 1e-9); assert.deepEqual(who(), ['paid gemini-3.5-flash-lite']);
  let g = await now_(); assert.equal(g.paid.n, was.n + 1); assert.ok(Math.abs(g.paid.pounds - was.pounds - r.pounds) < 1e-9); assert.deepEqual([g.recent[0].title, g.recent[0].paid, g.recent[0].text], ['Tidy: A page', true, true]);
  await say(); r = await say(); assert.equal(r.stop, 'daily', 'reading aloud still has its own switch'); who();
  // the same when it's run on the way in, and the page is told
  r = await run('books', {action:'addPage', bookId:'inbox', text:page.replace(/<.*?>/g, ''), title:'Typed', ai:'tidy'}); assert.equal(r.ai.paid, true); assert.deepEqual(who(), ['paid gemini-3.5-flash-lite']);
  // free again after midnight in California
  now = Date.parse('2027-02-02T08:01:00Z'); r = await ask(); assert.equal(r.paid, false); assert.deepEqual(who(), ['free gemini-flash-lite-latest']);
  // it runs out just now: carries on with the paid key in the same go
  await ask(); who(); r = await ask(); assert.equal(r.paid, true); assert.deepEqual(who(), ['free gemini-flash-lite-latest', 'paid gemini-3.5-flash-lite']); G.daily = 1000;

  // nothing short of a daily limit reaches the paid key
  now = Date.parse('2027-02-03T12:00:00Z'); for (const [say, re] of [[G.quota('Minute', true, 15, 33.2), /Wait 34 seconds/], [G.vague, /didn't say which limit/], [G.quota('Day', true, 0, 9), /no free use/], [{status:503, body:{error:{message:'Overloaded'}}}, /Overloaded/], [{status:400, body:{error:{message:'Bad request'}}}, /Bad request/], [{status:403, body:{}}, /didn't accept/]]){
    G.says = () => say; await assert.rejects(ask(), re); assert.deepEqual(who(), ['free gemini-flash-lite-latest']); } assert.deepEqual([(await text()).out.lite, slept], [false, []]);
  // trouble with the paid key: once, and not again
  const paidSays = x => { G.says = ({free}) => free ? G.quota('Day', true, 20, 27) : x; }; paidSays({status:503, body:{error:{message:'Overloaded'}}}); await assert.rejects(ask(), /Overloaded.*hasn’t tried again by itself/); assert.deepEqual(who(), ['free gemini-flash-lite-latest', 'paid gemini-3.5-flash-lite']);
  paidSays(G.quota('Minute', false, 10, 5)); await assert.rejects(ask(), /paid Gemini key has reached one of Google’s limits too/); assert.deepEqual(who(), ['paid gemini-3.5-flash-lite']);
  // out of credit: stops for AI commands and reading aloud alike
  paidSays(G.depleted); await assert.rejects(ask(), /Prepay credit has run out.*topped up/); await assert.rejects(ask(), /Prepay credit has run out/); assert.deepEqual(who(), ['paid gemini-3.5-flash-lite']); await set({gemini:{fallback:true, textFallback:true}}); G.says = ({free}) => free ? G.quota('Day', true, 20, 27) : null; assert.equal((await say()).stop, 'prepay'); assert.deepEqual(who(), ['free gemini-3.8-flash-tts']); await settle();

  // a key just for AI commands has to be free too
  const save = key => run('saveSettings', {kindleEmail:'', gmailAddress:'', geminiKey:key}); await assert.rejects(save(PAID), /billing switched on.*hasn’t saved/); await assert.rejects(save('billed-ai-abcdefghijklmnop'), /billing switched on/); await assert.rejects(save('wrong-key-abcdefghijklmnop'), /didn’t accept/); await save(AIKEY);
  await ask(); assert.deepEqual(who(), ['free gemini-flash-lite-latest'], 'the free key comes first'); await audio('geminiKey', {slot:'free', remove:true}); await ask(); assert.deepEqual(who(), ['ai gemini-flash-lite-latest']); assert.equal((await text()).key, 'ai');
  // one saved before this was checked is looked at before it's used
  await secret.update({geminiKey:'billed-ai-abcdefghijklmnop', geminiAiChecked:null}); await assert.rejects(ask(), /would charge from the first word/); await assert.rejects(ask(), /would charge/); assert.deepEqual(who(), []); assert.equal((await text()).checked, 'billed');
  await secret.update({geminiKey:AIKEY, geminiAiChecked:null}); await ask(); assert.deepEqual([who(), (await text()).checked], [['ai gemini-flash-lite-latest'], 'free']); await run('saveSettings', {clearGeminiKey:true}); await assert.rejects(ask(), /Add your free Gemini key/); assert.deepEqual(who(), []);
  // taking the paid key away turns both switches off, so another one has to be switched on afresh
  r = await audio('geminiKey', {slot:'paid', remove:true}); assert.deepEqual([r.gemini.fallback, r.gemini.textFallback], [false, false]); await audio('geminiKey', {slot:'paid', key:PAID}); assert.deepEqual([(await now_()).fallback, (await text()).fallback], [false, false]); await audio('geminiKey', {slot:'free', key:FREE});
});
