// Web scrapers: services that open a page in a real browser, or from an ordinary home connection, and hand it back.
// Each needs the user's own key. They're only used when asked for, after StuSend couldn't read a page for itself,
// and they don't get past logins or paywalls. Keys are tried in the order they're listed in Settings.
const X = require('./extract');

// Why one didn't work: key (not accepted), spent (allowance used up), busy, slow, down, refused (by the site), none (no article there), other
class Miss extends Error { constructor(why, message){ super(message || why); this.why = why; } }
const WHY = {key:'it didn’t accept the key', spent:'its allowance is used up', busy:'it’s busy, so try again in a minute', slow:'it took too long', down:'it couldn’t be reached',
  refused:'the site turned it away', none:'it couldn’t find an article there'};
const KEY_TROUBLE = ['key', 'spent', 'busy'];   // about this key, not the page, so another key could still do it

async function ask(url, {headers, body, ms = 20000} = {}){
  try {
    const res = await fetch(url, {method:body ? 'POST' : 'GET', headers:Object.assign(body ? {'Content-Type':'application/json'} : {}, headers), body:body ? JSON.stringify(body) : undefined, signal:AbortSignal.timeout(ms)});
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return {status:res.status, ok:res.ok, text, json, at:res.headers.get('scrape.do-resolved-url')};
  } catch(e){ throw new Miss(e.name === 'TimeoutError' ? 'slow' : 'down'); }        // never the address, which can have the key in it
}
const q = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null)).toString();
const said = r => { const d = r.json && (r.json.error || r.json.detail || r.json.message || r.json.Message); return String((d && d.error) || (typeof d === 'string' ? d : '') || `error ${r.status}`).slice(0, 160); };
const num = v => v == null || v === '' || isNaN(v) ? null : Math.max(0, Math.round(Number(v)));
const bearer = key => ({Authorization:`Bearer ${key}`});

/* goes: ways of asking, cheapest first. The next one's only tried if the one before was refused or found nothing; none of them charge for being refused.
   page(url, key, way, ms) → {rawHtml, html, markdown, meta, at}      left(key) → {left, plan, until}, in the service's own credits */
const PROVIDERS = {
  firecrawl:{name:'Firecrawl', goes:[{}],
    async page(url, key, way, ms){
      const r = await ask('https://api.firecrawl.dev/v2/scrape', {headers:bearer(key), ms, body:{url, formats:['rawHtml', 'html', 'markdown'], onlyMainContent:true, timeout:Math.max(5000, ms - 5000), maxAge:3600000, location:{country:'GB'}}});
      if (!r.ok || !r.json || r.json.success === false) throw new Miss({401:'key', 402:'spent', 429:'busy', 408:'slow'}[r.status] || 'other', said(r));
      const d = r.json.data || {}, m = d.metadata || {};
      if (Number(m.statusCode) >= 400) throw new Miss('refused');
      return {rawHtml:d.rawHtml, html:d.html, markdown:d.markdown, meta:m, at:m.url || m.sourceURL};
    },
    async left(key){
      const r = await ask('https://api.firecrawl.dev/v2/team/credit-usage', {headers:bearer(key)});
      if (!r.ok) throw new Miss(r.status === 401 ? 'key' : 'other', said(r));
      const d = r.json.data || {}; return {left:num(d.remainingCredits), plan:num(d.planCredits), until:d.billingPeriodEnd || null};
    }},
  scrapingant:{name:'ScrapingAnt', goes:[{}, {proxy_type:'residential'}],
    async page(url, key, way, ms){
      const r = await ask('https://api.scrapingant.com/v2/general?' + q(Object.assign({url, 'x-api-key':key, browser:'true', timeout:Math.min(60, Math.max(5, Math.floor(ms / 1000) - 5))}, way)), {ms});
      if (!r.ok) throw new Miss(r.status === 403 ? (/quota|limit|credit/i.test(said(r)) ? 'spent' : 'key') : {409:'busy', 404:'refused', 423:'refused'}[r.status] || 'other', said(r));
      return {rawHtml:r.text};
    },
    async left(key){
      const r = await ask('https://api.scrapingant.com/v2/usage?' + q({'x-api-key':key}));
      if (!r.ok) throw new Miss(r.status === 403 ? 'key' : 'other', said(r));
      return {left:num(r.json && r.json.remained_credits), plan:num(r.json && r.json.plan_total_credits), until:(r.json && r.json.end_date) || null};
    }},
  scrapedo:{name:'Scrape.do', goes:[{}, {super:'true'}, {super:'true', render:'true'}],
    async page(url, key, way, ms){
      const r = await ask('https://api.scrape.do/?' + q(Object.assign({token:key, url, timeout:Math.min(60000, ms - 2000)}, way)), {ms});
      if (!r.ok) throw new Miss({401:'spent', 429:'busy'}[r.status] || 'refused', said(r));
      return {rawHtml:r.text, at:r.at};
    },
    async left(key){
      const r = await ask('https://api.scrape.do/info?' + q({token:key}));
      if (!r.ok || !r.json) throw new Miss(r.status === 401 || r.status === 400 ? 'key' : 'other', said(r));
      if (r.json.IsActive === false || r.json.MaxMonthlyRequest === 0) throw new Miss('key');     // what it says to a key it doesn't know
      return {left:num(r.json.RemainingMonthlyRequest), plan:num(r.json.MaxMonthlyRequest), until:null};
    }},
  scraperapi:{name:'ScraperAPI', goes:[{}, {render:'true'}, {premium:'true', render:'true'}],
    async page(url, key, way, ms){
      const r = await ask('https://api.scraperapi.com/?' + q(Object.assign({api_key:key, url}, way)), {ms});
      if (!r.ok) throw new Miss({401:'key', 403:'spent', 429:'busy'}[r.status] || 'refused', said(r));
      return {rawHtml:r.text};
    },
    async left(key){
      const r = await ask('https://api.scraperapi.com/account?' + q({api_key:key}));
      if (!r.ok || !r.json) throw new Miss([401, 403].includes(r.status) ? 'key' : 'other', said(r));
      const all = num(r.json.requestLimit), used = num(r.json.requestCount); return {left:all == null || used == null ? null : Math.max(0, all - used), plan:all, until:null};
    }},
  tavily:{name:'Tavily', goes:[{}],
    async page(url, key, way, ms){
      const r = await ask('https://api.tavily.com/extract', {headers:bearer(key), ms, body:{urls:[url], extract_depth:'advanced', format:'markdown', timeout:Math.min(60, Math.max(5, Math.floor(ms / 1000) - 5))}});
      if (!r.ok) throw new Miss({401:'key', 432:'spent', 433:'spent', 429:'busy'}[r.status] || 'other', said(r));
      const d = ((r.json && r.json.results) || [])[0]; if (!d || !d.raw_content) throw new Miss('refused');
      return {markdown:d.raw_content, at:d.url};
    },
    async left(key){
      const r = await ask('https://api.tavily.com/usage', {headers:bearer(key)});
      if (!r.ok) throw new Miss(r.status === 401 ? 'key' : 'other', said(r));
      const a = (r.json && r.json.account) || {}, all = num(a.plan_limit), used = num(a.plan_usage); return {left:all == null || used == null ? null : Math.max(0, all - used), plan:all, until:null};
    }}
};

// keys: [{id, provider, key}] in order. from: the id of the one to start with, for "try a different one"
async function scrape(url, keys, from){
  keys = (keys || []).filter(k => PROVIDERS[k.provider]);
  if (!keys.length) throw new X.UserError('Add a web scraper’s key in Settings first.');
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url.trim();
  const list = keys.slice(Math.max(0, keys.findIndex(k => k.id === from))), end = Date.now() + 200e3, tried = [], beaten = new Set();
  for (const k of list){
    const P = PROVIDERS[k.provider]; if (beaten.has(k.provider)) continue;           // same service, same page, same answer
    let miss = null;
    for (const way of P.goes){
      const ms = Math.min(75e3, end - Date.now()); if (ms < 12e3){ miss = miss || new Miss('slow'); break; }
      try {
        const got = await P.page(url, k.key, way, ms), art = X.fromScraped(got, url);
        if (!art) throw new Miss('none');
        const next = keys.slice(keys.indexOf(k) + 1).find(o => o.provider !== k.provider);
        return Object.assign(art, {via:'scraper', scraper:P.name, nextScraper:next ? {id:next.id, name:PROVIDERS[next.provider].name} : null});
      } catch(e){
        if (!(e instanceof Miss)) throw e;
        miss = e; if (!['refused', 'none'].includes(e.why)) break;
      }
    }
    if (!KEY_TROUBLE.includes(miss.why)) beaten.add(k.provider);
    tried.push(`${P.name}${keys.filter(o => o.provider === k.provider).length > 1 ? ` (…${k.key.slice(-4)})` : ''}: ${WHY[miss.why] || miss.message}.`);
  }
  throw new X.UserError(`${tried.length > 1 ? 'None of your web scrapers could get it.' : 'The web scraper couldn’t get it either.'} ${tried.join(' ')} Open the page yourself, copy the text and paste it in under Text.`);
}

// how much a key has left; a UserError if its service doesn't know it
async function left(k){
  const P = PROVIDERS[k.provider];
  try { return await P.left(k.key); }
  catch(e){ if (e instanceof Miss) throw Object.assign(new X.UserError(`${P.name}: ${WHY[e.why] || e.message}.`), {why:e.why}); throw e; }
}

module.exports = {scrape, left, PROVIDERS};
