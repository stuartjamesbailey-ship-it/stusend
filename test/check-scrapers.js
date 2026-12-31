// Asks each real web scraper with a made-up key, to see that its address is right and that it says no in the way lib/scrape.js expects.
// Needs the internet, so the deploy runs it. It never fails the deploy.
const {PROVIDERS} = require('../functions/lib/scrape');
(async () => {
  const bad = {firecrawl:'fc-0000000000000000000000000000dead', tavily:'tvly-dev-0000000000000000000000000dead'};
  for (const [id, P] of Object.entries(PROVIDERS)) for (const [what, go] of [['allowance', () => P.left(bad[id] || '0000000000000000000000000000dead')], ['page', () => P.page('https://example.com/', bad[id] || '0000000000000000000000000000dead', P.goes[0], 60000)]]){
    let r; try { r = 'answered: ' + JSON.stringify(await go()).slice(0, 160); } catch(e){ r = `${e.why || 'threw'}: ${e.message}`; }
    console.log(`${P.name.padEnd(12)} ${what.padEnd(10)} ${r}`);
  }
})();
