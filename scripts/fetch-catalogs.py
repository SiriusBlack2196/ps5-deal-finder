"""Fetches every store's PS5 game catalogue into catalog/<store>/ for the daily price refresh.

Each store is fetched into a temporary folder first and only swapped in when it returned
products, so one failing store never wipes its last good catalogue. A successful fetch also
writes catalog/<store>/_at.txt (UTC ISO time); build-snapshot.js uses it to show when each
store was checked and to drop stores that haven't refreshed for days.

    python3 scripts/fetch-catalogs.py [store ...]     # default: all stores

Endpoints are public catalogue APIs the stores' own sites use; robots.txt is respected
(none of these paths are disallowed). DACBY is crawled separately by server/scripts/crawl-dacby.js.
Gameloot only answers Indian IPs; when the runner can't reach it and FIRECRAWL_API_KEY is
set, it's fetched through Firecrawl with an Indian location instead.
"""
import json, os, shutil, sys, tempfile, time, urllib.error, urllib.parse, urllib.request
from datetime import datetime, timezone

UA = 'Lowscore/0.1 (price comparison; https://github.com/SiriusBlack2196/ps5-deal-finder)'
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'catalog')


def http(url, data=None, headers=None, timeout=30):
    h = {'User-Agent': UA, 'Accept': 'application/json', **(headers or {})}
    body = json.dumps(data).encode() if data is not None else None
    if body is not None: h.setdefault('Content-Type', 'application/json')
    req = urllib.request.Request(url, data=body, headers=h, method='POST' if body is not None else 'GET')
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def via_firecrawl(url):
    key = os.environ.get('FIRECRAWL_API_KEY')
    if not key: raise RuntimeError('unreachable from this runner and FIRECRAWL_API_KEY is not set')
    r = http('https://api.firecrawl.dev/v2/scrape', {
        'url': url, 'formats': ['rawHtml'], 'maxAge': 0, 'location': {'country': 'IN'}, 'onlyMainContent': False,
    }, {'Authorization': f'Bearer {key}'}, timeout=90)
    raw = ((r.get('data') or {}).get('rawHtml') or '').strip()
    if raw.startswith('<'):  # JSON wrapped in an HTML viewer page
        raw = raw[raw.find('['):raw.rfind(']') + 1]
    return json.loads(raw)


def pages(fetch_page, out, prefix, max_pages=60, pause=1, count=len):
    """Calls fetch_page(n) for n = 1.. until it returns nothing; writes each page as prefix-NN.json
    exactly as build-snapshot.js reads it. Returns the number of products (count(page) per page)."""
    total = 0
    for n in range(1, max_pages + 1):
        page = fetch_page(n)
        if not page or not count(page): break
        json.dump(page, open(os.path.join(out, f'{prefix}-{n:02d}.json'), 'w'))
        total += count(page)
        time.sleep(pause)
    return total


def woo(base, category, prefix, fallback=None):
    def fetch(n):
        url = f'{base}/wp-json/wc/store/v1/products?' + urllib.parse.urlencode({
            'category': category, 'per_page': 100, 'page': n,
            '_fields': 'id,name,permalink,prices,is_in_stock,is_purchasable,images,categories'})
        try:
            return http(url)
        except urllib.error.HTTPError as e:
            if e.code == 400: return []  # past the last page
            if fallback: return fallback(url)
            raise
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if fallback: return fallback(url)
            raise
    return lambda out: pages(fetch, out, prefix)


def consolegarage(out):
    # Shopify collection feed ({products: [...]}): one product per game with New / Pre-Owned / Buyback variants.
    fetch = lambda n: http(f'https://www.consolegarage.com/collections/playstation-5/products.json?limit=250&page={n}')
    return pages(fetch, out, 'cg', max_pages=10, count=lambda p: len(p.get('products') or []))


def gamenation(out):
    fetch = lambda n: http(f'https://gamenation.in/Api/Products/Games/Index?PS5=1&TypeGames=1&Page={n}')
    return pages(fetch, out, 'gn', count=lambda p: len(p.get('Products') or []))


def cex(out):
    H = {'x-algolia-application-id': 'LNNFEEWZVA', 'x-algolia-api-key': 'bf79f2b6699e60a18ae330a1248b452c',
         'Origin': 'https://in.webuy.com', 'Referer': 'https://in.webuy.com/'}
    KEEP = ['boxId', 'boxName', 'sellPrice', 'categoryName', 'categoryId', 'availability', 'new', 'imageUrls', 'inStockStore', 'inStockOnline', 'showOnWeb']
    state = {'pages': 1}
    def fetch(n):
        if n > state['pages']: return []
        params = urllib.parse.urlencode({'query': '', 'hitsPerPage': 500, 'page': n - 1, 'filters': 'categoryId:1063'})  # PS5 games
        r = http('https://search.webuy.io/1/indexes/prod_cex_in/query', {'params': params}, H)
        state['pages'] = r.get('nbPages', 0)
        return [{k: h.get(k) for k in KEEP} for h in r.get('hits', [])]
    return pages(fetch, out, 'cex')


def gamestheshop(out):
    H = {'Origin': 'https://www.gamestheshop.com', 'Referer': 'https://www.gamestheshop.com/'}
    body = {'platforms': ['PS5'], 'categories': ['Game Software'], 'is_digital': False}
    def fetch(n):
        url = 'https://green-api.gamestheshop.com/storefront/products/filter?' + urllib.parse.urlencode({'page': n, 'limit': 100})
        try:
            return http(url, body, H).get('data') or []
        except urllib.error.HTTPError as e:
            if e.code == 404: return []  # "Product not found" = past the last page
            raise
    return pages(fetch, out, 'gts', max_pages=40)


def gameloot_fallback(url):
    return via_firecrawl(url)


STORES = {
    'consolegarage': consolegarage,
    'e2z': woo('https://e2zstore.com', 8368, 'e2z'),            # PS5 Games
    'gameloot': woo('https://gameloot.in', 56, 'gl', fallback=gameloot_fallback),  # BUY PS5 GAMES
    'gamenation': gamenation,
    'cex': cex,
    'gamestheshop': gamestheshop,
}


# Folder under catalog/ for each store (Games The Shop has always lived in catalog/gts).
DIRS = {'gamestheshop': 'gts'}


def main(names):
    failed = []
    for name in names:
        tmp = tempfile.mkdtemp()
        try:
            n = STORES[name](tmp)
            if not n: raise RuntimeError('no products returned')
            dest = os.path.join(ROOT, DIRS.get(name, name))
            shutil.rmtree(dest, ignore_errors=True)
            shutil.copytree(tmp, dest)
            open(os.path.join(dest, '_at.txt'), 'w').write(datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ') + '\n')
            print(f'{name}: {n} products')
        except Exception as e:
            failed.append(name)
            print(f'{name}: FAILED, kept the previous catalogue ({type(e).__name__}: {e})')
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    if failed: print('failed:', ' '.join(failed))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:] or list(STORES)))
