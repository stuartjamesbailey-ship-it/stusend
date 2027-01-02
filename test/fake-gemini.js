// A pretend generativelanguage.googleapis.com, with errors in the shape the real one had in January 2027. Keys with "free" in are on the Free tier, ones
// with "billed" in are charged for, and anything else isn't accepted. G.says can answer in place of the usual.
const wav = pcm => { const b = Buffer.alloc(44 + pcm.length * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + pcm.length * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(24000, 24); b.writeUInt32LE(48000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(pcm.length * 2, 40); for (let i = 0; i < pcm.length; i++) b.writeInt16LE(pcm[i], 44 + i * 2); return b; };
const quota = (per, free, value, wait) => ({status:429, body:{error:{code:429, status:'RESOURCE_EXHAUSTED', message:'You exceeded your current quota, please check your plan and billing details.', details:[{'@type':'type.googleapis.com/google.rpc.QuotaFailure', violations:[{quotaMetric:`generativelanguage.googleapis.com/generate_content_${free ? 'free_tier' : 'paid_tier'}_requests`, quotaId:`GenerateRequestsPer${per}PerProjectPerModel${free ? '-FreeTier' : ''}`, quotaDimensions:{location:'global', model:'gemini-3.8-flash-tts'}, quotaValue:String(value)}]}, {'@type':'type.googleapis.com/google.rpc.RetryInfo', retryDelay:`${wait}s`}]}}});
const G = module.exports = {asked:[], says:null, daily:10, used:{}, now:null, quota, depleted:{status:402, body:{error:{code:402, status:'RESOURCE_EXHAUSTED', message:'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.'}}},
  vague:{status:429, body:{error:{code:429, status:'RESOURCE_EXHAUSTED', message:'Resource has been exhausted (e.g. check quota).'}}},
  // each bit of text as a wobbling tone as long as it would take to say, with a pause wherever one was asked for
  sound(body){
    const out = [], R = 24000, hush = s => { for (let i = 0; i < R * s; i++) out.push(Math.round(Math.sin(i * 7.7) * 6)); }; hush(.2);
    for (const p of body.contents[0].parts) for (const bit of p.text.split(/(<short pause>|<long pause>)/)){
      if (bit === '<short pause>') hush(.45); else if (bit === '<long pause>') hush(.95);
      else if (bit.trim()){ const words = bit.trim().split(/\s+/); for (const w of words){ const n = R * (w.length + 1) / 15 | 0; for (let i = 0; i < n; i++) out.push(i > n * .93 ? 0 : Math.round(Math.sin(i / R * 6.283 * 170) * 5200)); } if (/[,.]$/.test(bit.trim())) hush(.05); }
    }
    hush(.3); return out;
  },
  async fetch(url, o){
    const u = new URL(url), key = o.headers['x-goog-api-key'], body = o.body ? JSON.parse(o.body) : null, free = /free/.test(key), model = (/models\/([\w.-]+):generateContent/.exec(u.pathname) || [])[1], reply = ({status = 200, body}) => ({ok:status === 200, status, json:async () => body});
    if (u.host !== 'generativelanguage.googleapis.com' || !u.pathname.startsWith('/v1beta/')) throw new Error('Gemini was asked for at ' + url);
    if (!/free|billed/.test(key)) return reply({status:400, body:{error:{code:400, message:'API key not valid. Please pass a valid API key.', details:[{reason:'API_KEY_INVALID'}]}}});
    if (!body) return u.pathname.endsWith('/voices') ? reply({body:{voices:[{id:'en-gb-harriet', display_name:'Harriet', language_code:'en-GB', accent:'British', gender:'female', description:'Warm and unhurried'}, {id:'en-gb-george', display_name:'George', language_code:'en-GB', accent:'British', gender:'male'}, {id:'it-it-chiara', display_name:'Chiara', language_code:'it-IT', accent:'Italian', gender:'female'}, {id:'Kore', display_name:'Kore'}]}}) : reply({body:{models:[]}});
    if (/pro-preview|neon/.test(model)) return reply(free ? quota('Day', true, 0, 30) : {body:{candidates:[{content:{parts:[{text:'H'}]}, finishReason:'MAX_TOKENS'}]}});
    G.asked.push({key, model, body}); const said = G.says && G.says({key, model, body, free}); if (said) return reply(said);
    if (free){ const k = `${G.now ? G.now() : 0} ${model}`; if ((G.used[k] || 0) >= G.daily) return reply(quota('Day', true, G.daily, 27)); G.used[k] = (G.used[k] || 0) + 1; }
    if (!/-tts/.test(model)){                                                 // an AI command: it sends the page back, or something to add to it
      const html = body.contents[0].parts[0].text.split('\n\n').slice(1).join('\n\n'), add = /Return only the new material/.test(body.systemInstruction.parts[0].text);
      return reply({body:{candidates:[{content:{parts:[{text:add ? '<p>Something new.</p>' : html}]}, finishReason:'STOP'}], usageMetadata:{promptTokenCount:2000, candidatesTokenCount:1500, thoughtsTokenCount:500}}});
    }
    const pcm = G.sound(body);
    return reply({body:{candidates:[{content:{parts:[{inlineData:{mimeType:'audio/wav', data:wav(pcm).toString('base64')}}]}, finishReason:'STOP'}], usageMetadata:{promptTokenCount:200, candidatesTokenCount:Math.round(pcm.length / 24000 * 25)}}});
  }};
