const ALLOWED_PATHS = new Set([
  '/v5/market/instruments-info',
  '/v5/market/tickers',
  '/v5/market/kline'
]);
const UPSTREAMS = ['https://api.bybit.com', 'https://api.bytick.com'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

module.exports = async function (req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ retCode: 1, retMsg: 'GET only' });
  }

  const raw = String((req.query && req.query.path) || '');
  let parsed;
  try {
    parsed = new URL(raw, UPSTREAMS[0]);
  } catch (_) {
    return res.status(400).json({ retCode: 1, retMsg: 'Invalid market path' });
  }

  if (parsed.origin !== UPSTREAMS[0] || !ALLOWED_PATHS.has(parsed.pathname) || parsed.searchParams.get('category') !== 'linear') {
    return res.status(400).json({ retCode: 1, retMsg: 'Market endpoint not allowed' });
  }

  const symbol = parsed.searchParams.get('symbol') || '';
  if (parsed.pathname.endsWith('/kline') &&
      (!/^[A-Z0-9]+USDT$/.test(symbol) || !/^(1|3|5|15|30|60|120|240|D|W|M)$/.test(parsed.searchParams.get('interval') || ''))) {
    return res.status(400).json({ retCode: 1, retMsg: 'Invalid kline request' });
  }
  if (parsed.pathname.endsWith('/instruments-info') && parsed.searchParams.has('symbol') && !/^[A-Z0-9]+USDT$/.test(symbol)) {
    return res.status(400).json({ retCode: 1, retMsg: 'Invalid instrument symbol' });
  }

  const errors = [];
  for (const base of UPSTREAMS) {
    // Retry transient throttling and server errors before switching hosts.
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const upstream = await fetch(base + parsed.pathname + parsed.search, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'User-Agent': 'VX18-Public-Market-Data/1.2'
          },
          cache: 'no-store',
          signal: controller.signal
        });

        if (upstream.status === 429 || upstream.status >= 500) {
          const retryAfter = Number(upstream.headers.get('retry-after'));
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 5000)
            : Math.min(500 * (2 ** attempt), 2500);
          errors.push(base + ' returned HTTP ' + upstream.status + ' (attempt ' + (attempt + 1) + ')');
          if (attempt < 2) {
            await sleep(waitMs);
            continue;
          }
          break;
        }

        const body = await upstream.text();
        if (!upstream.ok) {
          errors.push(base + ' returned HTTP ' + upstream.status);
          break;
        }

        let payload;
        try { payload = JSON.parse(body); }
        catch (_) {
          errors.push(base + ' returned invalid JSON');
          break;
        }

        if (payload.retCode === 10006 || payload.retCode === 10018) {
          errors.push(base + ' returned rate-limit code ' + payload.retCode);
          if (attempt < 2) {
            await sleep(Math.min(500 * (2 ** attempt), 2500));
            continue;
          }
          break;
        }
        if (payload.retCode !== 0) {
          errors.push(base + ' returned ' + (payload.retMsg || ('retCode ' + payload.retCode)));
          break;
        }

        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.status(200).json(payload);
      } catch (error) {
        errors.push(base + ': ' + (error && error.name === 'AbortError' ? 'request timed out' : String(error && error.message || error)));
        break;
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  res.setHeader('Cache-Control', 'no-store');
  return res.status(502).json({
    retCode: 1,
    retMsg: 'Both Bybit market-data upstreams failed after retrying transient errors. ' + errors.join(' | ')
  });
};
