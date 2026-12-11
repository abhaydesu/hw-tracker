const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const PAGE = 'https://www.firstcry.com/hotwheels/5/0/113';
const API = 'https://www.firstcry.com/svcs/ProductFilter.svc/GetSubcategoryWisePagingProducts';

function slug(name) {
  return String(name).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function query(pageNo, sortExpression = 'Popularity') {
  const q = new URLSearchParams({
    PageNo: String(pageNo), PageSize: '20', SortExpression: sortExpression,
    SubCatId: '', BrandId: '113', Price: '', Age: '', Color: '', OptionalFilter: '', OutOfStock: '',
    combo: '', discount: '', searchwithincat: '', ProductidQstr: '', searchrank: '', pmonths: '',
    cgen: '', PriceQstr: '', DiscountQstr: '', sorting: '', rating: '', offer: '', CatId: '5',
    skills: '', material: '', curatedcollections: '', measurement: '', gender: '', exclude: '',
    p: '', premium: '', pcode: '', isclub: '0', deliverytype: '', authors: '', booktype: '',
    character: '', collections: '', format: '', genre: '', booklanguage: '', publication: '', skill: ''
  });
  for (let i = 1; i <= 15; i++) q.set(`Type${i}`, '');
  return q;
}

function parseList(body) {
  const parsed = typeof body.ProductResponse === 'string' ? JSON.parse(body.ProductResponse) : body.ProductResponse;
  return parsed?.Products || [];
}

function toProduct(p) {
  const id = String(p.PId || '');
  const mrp = Number(p.MRP);
  const price = Number(p.discprice) > 0 ? Number(p.discprice) : mrp;
  if (!id || !mrp || !p.PNm) return null;
  const stock = Number(p.CrntStock);
  const inStock = stock > 0;
  return {
    id, name: p.PNm, price, mrp, inStock, stock,
    state: inStock ? 'available' : 'gone',
    image: `https://cdn.fcglcdn.com/brainbees/images/products/438x531/${id}a.webp`,
    url: `https://www.firstcry.com/hot-wheels/${slug(p.PNm)}/${id}/product-detail`,
    source: 'firstcry'
  };
}

async function fetchPage(pageNo, sortExpression = 'Popularity', bustCache = false) {
  const suffix = bustCache ? `&_=${Date.now()}` : '';
  const res = await fetch(`${API}?${query(pageNo, sortExpression)}${suffix}`, {
    headers: {
      'user-agent': UA,
      accept: 'application/json',
      referer: PAGE,
      'x-requested-with': 'XMLHttpRequest',
      ...(bustCache ? { 'cache-control': 'no-cache' } : {})
    }
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return parseList(await res.json());
}

export default {
  id: 'firstcry',
  name: 'FirstCry',
  emoji: '🟣',
  defaultInterval: 1800,
  async check() {
    const products = [];
    const seen = new Set();
    for (let page = 1; page <= 25; page++) {
      const list = await fetchPage(page, 'Popularity', false);
      if (!list.length) break;
      for (const p of list) {
        const prod = toProduct(p);
        if (!prod || seen.has(prod.id)) continue;
        seen.add(prod.id);
        products.push(prod);
      }
      if (list.length < 20) break;
      await new Promise(r => setTimeout(r, 250));
    }
    if (!products.length) throw new Error('FirstCry returned no products');
    return products;
  },
  // Fast in-stock-focused scan for Rapid Poll: checks NewArrivals p1 + Popularity pages until 2 consecutive all-OOS pages
  async checkFast() {
    const products = [];
    const seen = new Set();
    let pagesFetched = 0;

    // 1. Check newest arrivals first so freshly listed restocks are caught immediately
    try {
      const newest = await fetchPage(1, 'NewArrivals', true);
      pagesFetched++;
      for (const p of newest) {
        const prod = toProduct(p);
        if (!prod || seen.has(prod.id)) continue;
        seen.add(prod.id);
        products.push(prod);
      }
      await new Promise(r => setTimeout(r, 120));
    } catch (e) {
      if (e.status === 429 || e.status === 403) throw e;
    }

    // 2. Scan Popularity pages (FirstCry sorts in-stock items first) and stop once we hit 2 all-OOS pages
    let emptyStockPages = 0;
    for (let page = 1; page <= 20; page++) {
      const list = await fetchPage(page, 'Popularity', true);
      pagesFetched++;
      if (!list.length) break;
      let pageInStock = 0;
      for (const p of list) {
        const prod = toProduct(p);
        if (!prod) continue;
        if (prod.inStock) pageInStock++;
        if (seen.has(prod.id)) continue;
        seen.add(prod.id);
        products.push(prod);
      }
      if (pageInStock === 0) {
        emptyStockPages++;
        if (emptyStockPages >= 2) break;
      } else {
        emptyStockPages = 0;
      }
      if (list.length < 20) break;
      await new Promise(r => setTimeout(r, 120));
    }
    if (!products.length) throw new Error('FirstCry returned no products');
    return { products, pagesFetched };
  }
};
