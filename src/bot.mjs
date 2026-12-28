// Live G10 FX execution daemon for Meridian G10 Carry (predicted-forex-week-01).
// Memory-disciplined (<30 MiB RSS under --max-old-space-size=64), stdlib-only Node 22+.
// Discovers active G10 FX pairs via GET /v1/instruments?asset_class=fx, aggregates live
// zero-key G10 feeds, runs the MPPM(gamma=10) carry + mean-reversion allocator, and tags
// 100% of orders with client_order_id "mf1.<commit8>.<n>".

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchG10MarketSnapshot, httpJsonRequest, pairKeyFromSymbol, parseReferenceMap } from './feeds.mjs';
import {
  DEFAULT_STRATEGY_PARAMS,
  computeTargetPortfolioWeights,
  getNewYorkSessionState,
  isG10FxInstrument,
  quantizeBaseQty,
  unitValueUsd,
} from './strategy.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'fx';
const TIME_IN_FORCE = 'gtc';
const MAX_HISTORY_LEN = 48;

const DEFAULT_UNIVERSE = [
  'USD-JPY.MASSIVE_FX',
  'USD-CHF.MASSIVE_FX',
  'EUR-GBP.MASSIVE_FX',
  'EUR-JPY.MASSIVE_FX',
  'EUR-USD.MASSIVE_FX',
  'GBP-USD.MASSIVE_FX',
  'AUD-USD.MASSIVE_FX',
  'USD-CAD.MASSIVE_FX',
  'EUR-USD.KRAKEN',
  'GBP-USD.KRAKEN',
  'AUD-USD.KRAKEN',
  'USD-CAD.KRAKEN',
];

function requireEnv(keys) {
  for (const k of keys) {
    const v = process.env[k]?.trim();
    if (v) return v;
  }
  throw new Error(`Missing required environment variable: ${keys.join(' or ')}`);
}

export function formatRaceOrderTag(commit8, seq) {
  const c8 = String(commit8).toLowerCase();
  if (!COMMIT8_RE.test(c8)) {
    throw new Error(`Invalid commit8 "${commit8}": expected 8 hex chars`);
  }
  if (!Number.isInteger(seq) || seq <= 0) {
    throw new Error(`Invalid monotonic order sequence: ${seq}`);
  }
  return `mf1.${c8}.${seq}`;
}

async function predictedApi(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl}${path}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await httpJsonRequest(url, {
        method: init.method ?? 'GET',
        body: init.body ?? null,
        timeoutMs: 25_000,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          ...(init.headers ?? {}),
        },
      });
    } catch (err) {
      if (err.statusCode === 503 && attempt === 0) {
        // Transient receipt signing key rotation per predicted.gg OpenAPI spec
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Unreachable retry exhaustion on ${path}`);
}

function loadPersistedState(stateFile) {
  if (!stateFile || !existsSync(stateFile)) return null;
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return null;
  }
}

function savePersistedState(stateFile, state) {
  if (!stateFile) return;
  try {
    const payload = {
      seq: state.seq,
      peakEquity: state.peakEquity,
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(stateFile, `${JSON.stringify(payload)}\n`, 'utf8');
  } catch {
    // Non-fatal if state path is read-only
  }
}

export async function runCycle(state) {
  const session = getNewYorkSessionState(new Date());
  if (!session.tradableNow) {
    console.log(
      `[${new Date().toISOString()}] FX session paused (ny=${session.ymd} ${session.weekday} rollover=${session.inRolloverPause} closed=${session.marketClosed}); holding positions`,
    );
    return { skipped: true, ordersSent: 0 };
  }

  const [account, posResp, instResp] = await Promise.all([
    predictedApi(state.baseUrl, state.apiKey, '/v1/account'),
    predictedApi(state.baseUrl, state.apiKey, '/v1/positions'),
    predictedApi(state.baseUrl, state.apiKey, '/v1/instruments?asset_class=fx'),
  ]);

  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`Invalid account equity: ${account.equity}`);
  }
  state.peakEquity = Math.max(state.peakEquity, equity);
  const drawdownFrac = Math.max(0, (state.peakEquity - equity) / state.peakEquity);

  const liveInstruments = new Map();
  for (const item of instResp.items ?? []) {
    if (isG10FxInstrument(item)) {
      liveInstruments.set(String(item.symbol), item);
    }
  }

  const activeSymbols = state.requestedSymbols.filter((s) => liveInstruments.has(s));
  if (activeSymbols.length === 0) {
    console.warn(`[${new Date().toISOString()}] No requested G10 FX instruments currently active`);
    return { skipped: true, ordersSent: 0 };
  }

  const positions = new Map();
  for (const p of posResp.items ?? []) {
    if (p.asset_class === ASSET_CLASS) {
      positions.set(String(p.symbol), {
        qty: Number(p.qty ?? 0),
        qtyText: String(p.qty ?? '0'),
        markPrice: Number(p.mark_price ?? 0),
      });
    }
  }

  const snapshot = await fetchG10MarketSnapshot(activeSymbols, state.feedConfig);

  // Merge Yahoo 5m historical series with rolling tick observations (bounded to MAX_HISTORY_LEN)
  for (const sym of activeSymbols) {
    const pk = pairKeyFromSymbol(sym);
    const spot = snapshot.spots.get(pk);
    if (!(spot > 0)) continue;
    const seeded = snapshot.seriesByPair.get(pk);
    let hist = state.histories.get(pk);
    if (!hist || hist.length < 6) {
      hist = seeded && seeded.length > 0 ? [...seeded] : [spot];
    } else {
      hist.push(spot);
    }
    if (hist.length > MAX_HISTORY_LEN) {
      hist.splice(0, hist.length - MAX_HISTORY_LEN);
    }
    state.histories.set(pk, hist);
  }

  const targetWeights = computeTargetPortfolioWeights({
    symbols: activeSymbols,
    spots: snapshot.spots,
    histories: state.histories,
    sessionState: session,
    drawdownFrac,
    params: state.strategyParams,
  });

  // Close any residual FX position in an instrument that left the active tradable universe
  for (const [heldSym, pos] of positions.entries()) {
    if (!targetWeights.has(heldSym) && Math.abs(pos.qty) > 0) {
      targetWeights.set(heldSym, 0);
    }
  }

  let ordersSent = 0;
  let plannedGrossUsd = 0;
  for (const w of targetWeights.values()) plannedGrossUsd += Math.abs(w) * equity;

  for (const [symbol, targetWeight] of targetWeights.entries()) {
    const pk = pairKeyFromSymbol(symbol);
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0', markPrice: 0 };
    const price = snapshot.spots.get(pk) ?? (pos.markPrice > 0 ? pos.markPrice : 0);
    if (!(price > 0)) continue;

    let baseUsdValue;
    try {
      baseUsdValue = unitValueUsd(symbol, price, snapshot.spots);
    } catch {
      continue;
    }

    const currentSignedUsd = pos.qty * baseUsdValue;
    const targetSignedUsd = equity * targetWeight;
    const deltaUsd = targetSignedUsd - currentSignedUsd;

    // Deadband check: widen deadband if live market spread > 4 bps; smaller threshold when flat
    const spreadBps = snapshot.spreadsBps.get(pk) ?? 1.2;
    const spreadMult = spreadBps > 4.0 ? Math.min(2.5, spreadBps / 4.0) : 1.0;
    const minDeltaUsd = Math.abs(pos.qty) === 0
      ? state.strategyParams.minOrderUsd
      : Math.max(state.strategyParams.minOrderUsd, equity * state.strategyParams.rebalanceDeadbandFrac * spreadMult);
    if (Math.abs(deltaUsd) < minDeltaUsd) continue;

    const instSpec = liveInstruments.get(symbol) ?? { min_qty: '1', qty_increment: '1' };

    // Never cross zero in a single order: if flipping long<->short, close to flat first
    let side;
    let orderQtyStr;
    if (pos.qty > 0 && targetSignedUsd < 0) {
      side = 'sell';
      orderQtyStr = pos.qtyText.replace(/^-/, '');
    } else if (pos.qty < 0 && targetSignedUsd > 0) {
      side = 'buy';
      orderQtyStr = pos.qtyText.replace(/^-/, '');
    } else if (Math.abs(targetSignedUsd) < state.strategyParams.minOrderUsd * 0.5 && Math.abs(pos.qty) > 0) {
      side = pos.qty > 0 ? 'sell' : 'buy';
      orderQtyStr = pos.qtyText.replace(/^-/, '');
    } else {
      // Cap single-order addition to 20% of equity (well below venue's 25% cap)
      const cappedAbsUsd = Math.min(Math.abs(deltaUsd), equity * 0.20);
      const rawUnits = cappedAbsUsd / baseUsdValue;
      orderQtyStr = quantizeBaseQty(rawUnits, instSpec);
      side = deltaUsd > 0 ? 'buy' : 'sell';
    }

    if (!orderQtyStr || !(Number(orderQtyStr) > 0)) continue;

    state.seq += 1;
    const clientOrderId = formatRaceOrderTag(state.commit8, state.seq);
    savePersistedState(state.stateFile, state);

    const orderBody = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: ASSET_CLASS,
      side,
      type: 'market',
      qty: orderQtyStr,
      time_in_force: TIME_IN_FORCE,
    };

    try {
      const accepted = await predictedApi(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderBody),
      });
      ordersSent += 1;
      const st = accepted?.order?.status ?? 'accepted';
      const filled = accepted?.order?.filled_qty ?? '0';
      const oid = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
      console.log(
        `[${new Date().toISOString()}] ORDER ${side.toUpperCase()} qty=${orderQtyStr} ${symbol} (~$${(Number(orderQtyStr) * baseUsdValue).toFixed(0)}) tag=${clientOrderId} id=${oid} status=${st} filled=${filled}`,
      );
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} order refused (${clientOrderId}): ${err.message}`);
    }
  }

  const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
  console.log(
    `[${new Date().toISOString()}] CYCLE eq=$${equity.toFixed(2)} dd=${(drawdownFrac * 100).toFixed(3)}% targetGross=${((plannedGrossUsd / equity) * 100).toFixed(1)}% orders=${ordersSent} feeds=${snapshot.sourcesUsed.join('+')} rss=${rssMb}MiB`,
  );
  return { skipped: false, ordersSent, equity, drawdownFrac };
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requireEnv(['CT_API_KEY']);
  const commit8 = requireEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 lowercase hex characters');
  }

  const requestedSymbols = (process.env.TRADE_SYMBOLS ?? DEFAULT_UNIVERSE.join(','))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC) || 90);
  const targetGross = Math.min(0.38, Math.max(0.16, Number(process.env.TARGET_GROSS_EXPOSURE || '0.30')));
  const maxGross = Math.min(0.40, Math.max(targetGross, Number(process.env.MAX_GROSS_EXPOSURE || '0.38')));
  const stateFile = process.env.BOT_STATE_FILE?.trim() || '';
  const persisted = loadPersistedState(stateFile);

  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const state = {
    baseUrl,
    apiKey,
    commit8,
    requestedSymbols,
    pollSec,
    stateFile,
    seq: Math.max(Number(persisted?.seq) || 0, Math.floor(Date.now() / 1000)),
    peakEquity: Number(persisted?.peakEquity) > 0 ? Number(persisted.peakEquity) : 100_000,
    histories: new Map(),
    feedConfig: {
      priceFeedUrl: process.env.PRICE_FEED_URL?.trim() || '',
      referencePrices: parseReferenceMap(process.env.REFERENCE_PRICES),
      referencePrice: Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null,
    },
    strategyParams: {
      ...DEFAULT_STRATEGY_PARAMS,
      targetGrossExposure: targetGross,
      maxGrossExposure: maxGross,
    },
  };

  const runOnce = process.env.ONCE === '1';
  console.log(
    `Meridian G10 Carry booted | commit8=${commit8} | pairs=${requestedSymbols.length} | targetGross=${targetGross}x | maxGross=${maxGross}x | poll=${pollSec}s`,
  );

  while (true) {
    try {
      await runCycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
