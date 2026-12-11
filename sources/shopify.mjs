const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

function money(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseProducts(list, { id, baseUrl }, seen, products) {
  for (const p of list) {
    const key = String(p.id);
    if (seen.has(key)) continue;
    seen.add(key);
    const variants = p.variants || [];
    const live = variants.find(v => v.available) || variants[0];
    if (!live) continue;
    const price = money(live.price);
    if (!price) continue;
    products.push({
      id: key,
      name: p.title,
      price,
      mrp: money(live.compare_at_price) || price,
      inStock: variants.some(v => v.available),
      state: variants.some(v => v.available) ? 'available' : 'gone',
      image: p.images?.[0]?.src || '',
      url: `${baseUrl}/products/${p.handle}`,
      source: id
    });
  }
}

async function fetchJsonViaBrowser(urls, openBrowser, exclusive) {
  const run = async () => {
    const mainPage = await openBrowser(false);
    const tab = await mainPage.context().newPage();
    try {
      const pages = [];
      for (let i = 0; i < urls.length; i++) {
        if (i > 0) await tab.waitForTimeout(350);
        const res = await tab.goto(urls[i], { waitUntil: 'domcontentloaded', timeout: 25000 });
        if (!res) throw new Error('No response from Shopify store');
        if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
        const text = await res.text();
        const list = JSON.parse(text).products || [];
        pages.push(list);
        if (list.length < 250) break;
      }
      return pages;
    } finally {
      await tab.close().catch(() => {});
    }
  };
  return exclusive ? exclusive(run) : run();
}

export function createShopifySource({ id, name, emoji, baseUrl, collection, defaultInterval }) {
  return {
    id, name, emoji, baseUrl, defaultInterval,
    async check({ openBrowser, exclusive } = {}) {
      const products = [];
      const seen = new Set();
      let useBrowser = false;

      for (let page = 1; page <= 6; page++) {
        const url = `${baseUrl}/collections/${collection}/products.json?limit=250&page=${page}`;
        const res = await fetch(url, {
          headers: { 'user-agent': UA, accept: 'application/json' }
        });
        if ((res.status === 429 || res.status === 403) && openBrowser) {
          useBrowser = true;
          break;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const list = (await res.json()).products || [];
        parseProducts(list, { id, baseUrl }, seen, products);
        if (list.length < 250) break;
        await new Promise(r => setTimeout(r, 350));
      }

      if (useBrowser) {
        products.length = 0;
        seen.clear();
        const urls = Array.from({ length: 6 }, (_, i) => `${baseUrl}/collections/${collection}/products.json?limit=250&page=${i + 1}`);
        const lists = await fetchJsonViaBrowser(urls, openBrowser, exclusive);
        for (const list of lists) parseProducts(list, { id, baseUrl }, seen, products);
      }

      if (!products.length) throw new Error(`${name} returned no products`);
      return products;
    }
  };
}
