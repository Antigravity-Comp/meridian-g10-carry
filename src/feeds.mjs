// Zero-key multi-source G10 FX spot & intraday bar aggregator for Meridian G10 Carry.
// Combines Yahoo Finance v8 5m intraday charts (EURUSD=X, USDJPY=X, GBPUSD=X, AUDUSD=X,
// USDCAD=X, USDCHF=X + direct crosses EURGBP=X, EURJPY=X), Kraken public FX top-of-book
// midpoints, and Frankfurter ECB / open.er-api fallbacks with bounded memory footprint.

import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';

const YAHOO_TICKERS = new Map([
  ['EUR-USD', 'EURUSD=X'],
  ['USD-JPY', 'USDJPY=X'],
  ['GBP-USD', 'GBPUSD=X'],
  ['AUD-USD', 'AUDUSD=X'],
  ['USD-CAD', 'USDCAD=X'],
  ['USD-CHF', 'USDCHF=X'],
  ['EUR-GBP', 'EURGBP=X'],
  ['EUR-JPY', 'EURJPY=X'],
]);

const KRAKEN_PAIRS = ['EUR-USD', 'GBP-USD', 'AUD-USD', 'USD-CAD'];
const MAX_BARS = 48;
const MAX_RESPONSE_BYTES = 262_144;

const sharedHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 2, maxFreeSockets: 1 });
const sharedHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 2, maxFreeSockets: 1 });

export function httpJsonRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 10_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const parsedUrl = new URL(urlStr);
    const isHttps = parsedUrl.protocol === 'https:';
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const req = reqFn(
      parsedUrl,
      {
        method,
        agent: isHttps ? sharedHttpsAgent : sharedHttpAgent,
        headers: {
          accept: 'application/json',
          'user-agent': 'Mozilla/5.0 (compatible; MeridianG10Carry/1.0)',
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy(new Error(`Response exceeded ${MAX_RESPONSE_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            const err = new Error(`HTTP ${status} ${parsedUrl.pathname}: ${text.slice(0, 300)}`);
            err.statusCode = status;
            rejectPromise(err);
            return;
          }
          try {
            resolvePromise(JSON.parse(text));
          } catch (parseErr) {
            rejectPromise(new Error(`Invalid JSON from ${parsedUrl.host}: ${parseErr.message}`));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms requesting ${parsedUrl.host}`));
    });
    req.on('error', rejectPromise);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function fetchJsonSafe(url, timeoutMs = 10_000) {
  return httpJsonRequest(url, { timeoutMs });
}

export function parseReferenceMap(rawText) {
  const map = new Map();
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) return map;
  if (trimmed.startsWith('{')) {
    const obj = JSON.parse(trimmed);
    for (const [k, v] of Object.entries(obj)) {
      const num = Number(v);
      if (Number.isFinite(num) && num > 0) map.set(k.trim(), num);
    }
    return map;
  }
  for (const token of trimmed.split(',')) {
    const [k, v] = token.split('=');
    const num = Number(v);
    if (k?.trim() && Number.isFinite(num) && num > 0) {
      map.set(k.trim(), num);
    }
  }
  return map;
}

export function pairKeyFromSymbol(symbol) {
  return String(symbol).split('.')[0].toUpperCase();
}

/** Derive missing G10 crosses from core USD legs via triangular parity. */
export function deriveCrossesFromUsdQuotes(spotMap) {
  const eurusd = spotMap.get('EUR-USD');
  const gbpusd = spotMap.get('GBP-USD');
  const usdjpy = spotMap.get('USD-JPY');

  if (!spotMap.has('EUR-GBP') && eurusd > 0 && gbpusd > 0) {
    spotMap.set('EUR-GBP', eurusd / gbpusd);
  }
  if (!spotMap.has('EUR-JPY') && eurusd > 0 && usdjpy > 0) {
    spotMap.set('EUR-JPY', eurusd * usdjpy);
  }
  return spotMap;
}

/** Convert USD-base currency table (1 USD = X CCY) into standard G10 pair quotes. */
export function usdRatesToPairQuotes(rates) {
  const out = new Map();
  const eur = Number(rates?.EUR);
  const gbp = Number(rates?.GBP);
  const aud = Number(rates?.AUD);
  const cad = Number(rates?.CAD);
  const chf = Number(rates?.CHF);
  const jpy = Number(rates?.JPY);

  if (eur > 0) out.set('EUR-USD', 1 / eur);
  if (gbp > 0) out.set('GBP-USD', 1 / gbp);
  if (aud > 0) out.set('AUD-USD', 1 / aud);
  if (cad > 0) out.set('USD-CAD', cad);
  if (chf > 0) out.set('USD-CHF', chf);
  if (jpy > 0) out.set('USD-JPY', jpy);
  return deriveCrossesFromUsdQuotes(out);
}

async function fetchYahooPairSeries(pairKey) {
  const ticker = YAHOO_TICKERS.get(pairKey);
  if (!ticker) return null;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=5m&range=1d`;
  const doc = await fetchJsonSafe(url, 9_000);
  const result = doc?.chart?.result?.[0];
  if (!result) return null;

  const rawCloses = result?.indicators?.quote?.[0]?.close ?? [];
  const closes = [];
  for (let i = Math.max(0, rawCloses.length - MAX_BARS * 2); i < rawCloses.length; i++) {
    const val = Number(rawCloses[i]);
    if (Number.isFinite(val) && val > 0) closes.push(val);
  }
  const spot = Number(result?.meta?.regularMarketPrice);
  if (Number.isFinite(spot) && spot > 0) {
    if (closes.length === 0 || Math.abs(closes[closes.length - 1] - spot) / spot > 1e-7) {
      closes.push(spot);
    }
  }
  if (closes.length === 0) return null;
  const trimmed = closes.slice(-MAX_BARS);
  return {
    pairKey,
    spot: trimmed[trimmed.length - 1],
    series: trimmed,
    source: 'yahoo',
  };
}

async function fetchKrakenMids() {
  const query = KRAKEN_PAIRS.map((p) => p.replace('-', '')).join(',');
  const doc = await fetchJsonSafe(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`, 8_000);
  const mids = new Map();
  if (!doc?.result) return mids;
  for (const pair of KRAKEN_PAIRS) {
    const row = doc.result[pair.replace('-', '/')];
    const ask = Number(row?.a?.[0]);
    const bid = Number(row?.b?.[0]);
    if (ask > 0 && bid > 0 && ask >= bid) {
      mids.set(pair, {
        mid: 0.5 * (ask + bid),
        spreadBps: ((ask - bid) / (0.5 * (ask + bid))) * 10_000,
      });
    }
  }
  return mids;
}

async function fetchFallbackUsdRates() {
  try {
    const doc = await fetchJsonSafe(
      'https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR,JPY,GBP,AUD,CAD,CHF',
      8_000,
    );
    if (doc?.rates) return { quotes: usdRatesToPairQuotes(doc.rates), source: 'frankfurter' };
  } catch {
    // Fall through to open.er-api
  }
  const erDoc = await fetchJsonSafe('https://open.er-api.com/v6/latest/USD', 8_000);
  if (erDoc?.rates) {
    return { quotes: usdRatesToPairQuotes(erDoc.rates), source: 'open.er-api' };
  }
  throw new Error('All fallback FX rate endpoints failed');
}

/**
 * Fetch live G10 FX snapshot across all requested trading symbols.
 * Returns { spots: Map<pairKey, number>, seriesByPair: Map<pairKey, number[]>, spreadsBps: Map<pairKey, number>, sourcesUsed: string[] }.
 */
export async function fetchG10MarketSnapshot(symbols, feedConfig = {}) {
  const neededPairs = [...new Set(symbols.map(pairKeyFromSymbol))];
  // Always ensure EUR-USD, GBP-USD, USD-JPY are fetched so cross USD values & triangular parity work
  for (const anchor of ['EUR-USD', 'GBP-USD', 'USD-JPY']) {
    if (!neededPairs.includes(anchor)) neededPairs.push(anchor);
  }

  const spots = new Map();
  const seriesByPair = new Map();
  const spreadsBps = new Map();
  const sources = new Set();

  // 1. Honor explicit caller overrides (PRICE_FEED_URL / REFERENCE_PRICES / REFERENCE_PRICE)
  const refMap = feedConfig.referencePrices ?? new Map();
  for (const sym of symbols) {
    const pk = pairKeyFromSymbol(sym);
    const exact = refMap.get(sym) ?? refMap.get(pk) ?? feedConfig.referencePrice ?? null;
    if (Number.isFinite(exact) && exact > 0) {
      spots.set(pk, exact);
      sources.add('reference');
    }
  }

  if (feedConfig.priceFeedUrl) {
    for (const sym of symbols) {
      const pk = pairKeyFromSymbol(sym);
      const url = feedConfig.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(sym));
      const doc = await fetchJsonSafe(url, 8_000);
      const candidate = Number(doc?.[sym] ?? doc?.[pk] ?? doc?.mid ?? doc?.price ?? doc?.last);
      if (Number.isFinite(candidate) && candidate > 0) {
        spots.set(pk, candidate);
        sources.add('custom_url');
      }
    }
  }

  // 2. Live zero-key Yahoo Finance 5m intraday series + Kraken FX bid/ask midpoint cross-validation
  if (spots.size < neededPairs.length) {
    const [yahooResults, krakenResult] = await Promise.all([
      Promise.allSettled(neededPairs.map((p) => fetchYahooPairSeries(p))),
      fetchKrakenMids().catch(() => new Map()),
    ]);

    for (const res of yahooResults) {
      if (res.status === 'fulfilled' && res.value) {
        const { pairKey, spot, series } = res.value;
        if (!spots.has(pairKey)) spots.set(pairKey, spot);
        seriesByPair.set(pairKey, series);
        sources.add('yahoo');
      }
    }

    for (const [pairKey, info] of krakenResult.entries()) {
      spreadsBps.set(pairKey, info.spreadBps);
      const ySpot = spots.get(pairKey);
      if (ySpot > 0) {
        // Blend Yahoo + Kraken midpoint when within 25 bps to eliminate single-feed micro-spikes
        const relDiff = Math.abs(ySpot - info.mid) / info.mid;
        if (relDiff < 0.0025) {
          spots.set(pairKey, 0.5 * (ySpot + info.mid));
          sources.add('kraken');
        }
      } else {
        spots.set(pairKey, info.mid);
        sources.add('kraken');
      }
    }
  }

  deriveCrossesFromUsdQuotes(spots);

  // 3. Fallback to Frankfurter / open.er-api if any pair is still missing
  const missing = neededPairs.some((p) => !(spots.get(p) > 0));
  if (missing) {
    try {
      const fb = await fetchFallbackUsdRates();
      for (const [pk, val] of fb.quotes.entries()) {
        if (!(spots.get(pk) > 0)) {
          spots.set(pk, val);
          sources.add(fb.source);
        }
      }
    } catch {
      // Handled per-symbol downstream if still missing
    }
  }

  deriveCrossesFromUsdQuotes(spots);
  return {
    spots,
    seriesByPair,
    spreadsBps,
    sourcesUsed: [...sources],
  };
}
