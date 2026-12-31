// A pretend web: a site that turns readers away, a reader that can't help, and the web scrapers. Everything else goes to the real one.
// Keys ending "good…" work. W.says.<service> can answer in place of the usual page.
const real = globalThis.fetch;
const page = (title, n, about) => `<html lang="en-GB"><head><title>${title} - The Gazette</title><meta property="og:site_name" content="The Gazette"><meta name="author" content="Ann Other"></head><body><nav>Home News Sport</nav><article><h1>${title}</h1>${Array.from({length:n}, (_, i) => `<p>Paragraph ${i + 1} is about ${about}, and what they did with the long winter evenings there.</p>`).join('')}</article><footer>Cookies</footer></body></html>`;
const W = module.exports = {asked:[], reader:false, article:page('The lighthouse keepers', 9, 'the last people to live in a lighthouse'), says:{}, left:{}, answer:null};
const answer = W.answer = (status, body, headers) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {status, headers:Object.assign({'content-type':typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json'}, headers)});
const good = key => /good/.test(key || '');
const HOSTS = {
  'api.firecrawl.dev':(u, o, body) => { const key = o.headers.Authorization.slice(7);
    if (!good(key)) return ['firecrawl', key, answer(401, {success:false, error:'Unauthorized: Invalid token'})];
    if (u.pathname.endsWith('/team/credit-usage')) return ['firecrawl-left', key, answer(200, {success:true, data:{remainingCredits:W.left[key] ?? 1000, planCredits:1000, billingPeriodEnd:'2027-01-31T00:00:00Z'}})];
    return ['firecrawl', key, answer(200, {success:true, data:{rawHtml:W.article, html:'<p>Short</p>', markdown:'Short', metadata:{title:'The lighthouse keepers', sourceURL:body.url, url:body.url, statusCode:200, language:'en-GB'}}})]; },
  'api.scrapingant.com':u => { const key = u.searchParams.get('x-api-key'), n = u.pathname.endsWith('/usage') ? 'scrapingant-left' : 'scrapingant';
    return [n, key, !good(key) ? answer(403, {detail:'The API token is wrong'}) : n === 'scrapingant' ? answer(200, W.article) : answer(200, {plan_name:'Free', plan_total_credits:10000, remained_credits:9990, end_date:'2027-01-31'})]; },
  'api.scrape.do':u => { const key = u.searchParams.get('token'), n = u.pathname === '/info' ? 'scrapedo-left' : 'scrapedo';
    return [n, key, !good(key) ? (n === 'scrapedo' ? answer(401, {Message:'Invalid token'}) : answer(200, {IsActive:false, MaxMonthlyRequest:0, RemainingMonthlyRequest:0})) : n === 'scrapedo' ? answer(200, W.article) : answer(200, {IsActive:true, MaxMonthlyRequest:1000, RemainingMonthlyRequest:975})]; },
  'api.scraperapi.com':u => { const key = u.searchParams.get('api_key'), n = u.pathname === '/account' ? 'scraperapi-left' : 'scraperapi';
    return [n, key, !good(key) ? answer(401, 'Unauthorized') : n === 'scraperapi' ? answer(200, W.article) : answer(200, {requestLimit:1000, requestCount:40})]; },
  'api.tavily.com':(u, o, body) => { const key = o.headers.Authorization.slice(7), n = u.pathname === '/usage' ? 'tavily-left' : 'tavily';
    return [n, key, !good(key) ? answer(401, {detail:{error:'Unauthorized: missing or invalid API key.'}}) : n === 'tavily' ? answer(200, {results:[{url:body.urls[0], raw_content:'# I guardiani del faro\n\n' + Array.from({length:12}, (_, i) => `Il paragrafo numero ${i + 1} racconta la vita delle ultime persone che hanno abitato nel faro.`).join('\n\n')}], failed_results:[]}) : answer(200, {key:{usage:3}, account:{plan_usage:3, plan_limit:1000}})]; }
};
globalThis.fetch = async (url, o = {}) => {
  const u = new URL(String(url.url || url));
  if (u.host === 'r.jina.ai') return answer(W.reader ? 200 : 451, W.reader ? W.article : 'no');
  if (u.host === 'blocked.example.com') return answer(403, 'Access denied');
  if (u.host === 'gone.example.com') return answer(404, 'Not found');
  if (u.host === 'empty.example.com') return answer(200, '<html><body><div id="app"></div><p>Please turn on JavaScript.</p></body></html>');
  if (HOSTS[u.host]){
    const body = o.body ? JSON.parse(o.body) : null, [name, key, usual] = HOSTS[u.host](u, o, body);
    W.asked.push({name, key, url:body ? body.url || (body.urls || [])[0] : u.searchParams.get('url'), q:Object.fromEntries(u.searchParams)});
    return (W.says[name] && W.says[name](key, W.asked.at(-1))) || usual;
  }
  return real(url, o);
};
