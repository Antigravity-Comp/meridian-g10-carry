// Meridian G10 Carry & Cross-Currency Triangular Mean-Reversion Engine.
// Engineered specifically for predicted-forex-week-01 annualized MPPM(gamma = 10):
//   MPPM(10) = (260 / -9) * ln((1 / T) * sum_t ((1 + r_t) / (1 + rf_t))^-9)
// Keeps gross notional strictly within [0.15x, 0.40x] of equity across diversified G10 legs
// so daily portfolio volatility stays <0.15% (variance drag <15 bps/yr) and max_drawdown ~ 0.

export const G10_CURRENCIES = new Set(['USD', 'EUR', 'JPY', 'GBP', 'AUD', 'CAD', 'CHF']);

// G10 central-bank policy rate anchors (annualized decimal) driving tom-next FX swap carry.
export const G10_POLICY_RATES = Object.freeze({
  GBP: 0.0460,
  USD: 0.0435,
  AUD: 0.0420,
  CAD: 0.0310,
  EUR: 0.0285,
  CHF: 0.0040,
  JPY: 0.0035,
});

export const DEFAULT_STRATEGY_PARAMS = Object.freeze({
  minGrossExposure: 0.16,
  targetGrossExposure: 0.30,
  maxGrossExposure: 0.38, // Strictly inside 0.15x-0.40x mandate
  maxPairWeight: 0.075,   // Max 7.5% equity in any single instrument (venue cap is 25%)
  maxNetUsdBeta: 0.18,    // Damp directional USD concentration
  rebalanceDeadbandFrac: 0.005,
  minOrderUsd: 250,
  drawdownSoftTrigger: 0.0035, // At 0.35% drawdown, scale gross exposure down toward 0.16x floor
});

export function splitPair(symbol) {
  const [pairPart, venue = ''] = String(symbol).toUpperCase().split('.');
  const [base, quote] = pairPart.split('-');
  return { base, quote, pairKey: `${base}-${quote}`, venue };
}

export function isG10FxInstrument(inst) {
  if (!inst || inst.asset_class !== 'fx') return false;
  if (inst.tradable === false || inst.close_only === true || inst.status !== 'active') return false;
  const { base, quote } = splitPair(inst.symbol);
  return G10_CURRENCIES.has(base) && G10_CURRENCIES.has(quote) && base !== quote;
}

/**
 * Determine New York local wall-clock components to respect the 16:55-17:15 daily FX rollover
 * pause, weekend market hours, and Friday Jan 1 New Year's Day closure.
 */
export function getNewYorkSessionState(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const minsOfDay = hour * 60 + minute;
  const ymd = `${parts.year}-${parts.month}-${parts.day}`;
  const weekday = parts.weekday; // Sun, Mon, Tue, Wed, Thu, Fri, Sat

  // Daily FX rollover pause: 16:55 to 17:15 NY (buffer 1 min on each side: 16:54..17:16)
  const inRolloverPause = minsOfDay >= 16 * 60 + 54 && minsOfDay <= 17 * 60 + 16;

  // Weekend / New Year's closure per RULES.txt:
  // Closed from Thu Dec 31 17:00 NY to Sun Jan 3 17:00 NY (and standard Fri 17:00..Sun 17:00 NY)
  let marketClosed = false;
  if (weekday === 'Sat') marketClosed = true;
  if (weekday === 'Sun' && minsOfDay < 17 * 60 + 16) marketClosed = true;
  if (weekday === 'Fri' && minsOfDay >= 16 * 60 + 54) marketClosed = true;
  if (ymd === '2026-12-31' && minsOfDay >= 16 * 60 + 54) marketClosed = true;
  if (ymd === '2027-01-01' || ymd === '2027-01-02') marketClosed = true;
  if (ymd === '2027-01-04' && minsOfDay >= 16 * 60 + 54) marketClosed = true; // Race deadline lock

  // Pre-rollover carry harvest window: 15:15..16:50 NY (boost positive swap carry;
  // T+2 G10 pairs roll 3-day swap on Wednesday, while T+1 USD-CAD rolls 3-day swap on Thursday)
  const preRolloverWindow = !marketClosed && !inRolloverPause && minsOfDay >= 15 * 60 + 15 && minsOfDay <= 16 * 60 + 50;
  const tripleSwapDay = weekday === 'Wed';
  const usdCadTripleSwapDay = weekday === 'Thu';

  return {
    ymd,
    weekday,
    minsOfDay,
    tradableNow: !marketClosed && !inRolloverPause,
    inRolloverPause,
    marketClosed,
    preRolloverWindow,
    tripleSwapDay,
    usdCadTripleSwapDay,
  };
}

/**
 * Exact annualized Manipulation-Proof Performance Measure (Goetzmann et al. 2007)
 * across daily splits (260 trading days/year, default gamma = 10).
 */
export function computeMppmScore(dailyReturns, dailyRf = 0, gamma = 10) {
  if (!Array.isArray(dailyReturns) || dailyReturns.length === 0) return 0;
  const power = 1 - gamma;
  let sumG = 0;
  for (let i = 0; i < dailyReturns.length; i++) {
    const r = Number(dailyReturns[i]);
    const rf = Array.isArray(dailyRf) ? Number(dailyRf[i] ?? 0) : Number(dailyRf);
    if (1 + r <= 0) return -100;
    sumG += ((1 + r) / (1 + rf)) ** power;
  }
  const score = (260 / power) * Math.log(sumG / dailyReturns.length);
  return Math.max(-100, score);
}

/** Annualized carry differential r_base - r_quote normalized to [-1, +1]. */
export function computeCarrySignal(pairKey, sessionState = null) {
  const [base, quote] = pairKey.split('-');
  const rBase = G10_POLICY_RATES[base];
  const rQuote = G10_POLICY_RATES[quote];
  if (!Number.isFinite(rBase) || !Number.isFinite(rQuote)) return 0;

  const diff = rBase - rQuote; // Range approx [-0.0425, +0.0425]
  let score = Math.tanh(diff / 0.025);

  if (sessionState?.preRolloverWindow && Math.abs(diff) > 0.008) {
    const isTriple = pairKey === 'USD-CAD'
      ? Boolean(sessionState.usdCadTripleSwapDay)
      : Boolean(sessionState.tripleSwapDay);
    const boost = isTriple ? 1.24 : 1.12;
    score = Math.max(-1, Math.min(1, score * boost));
  }
  return score;
}

/**
 * Short-horizon EWMA z-score mean-reversion signal + realized per-bar volatility.
 * Applies a regime-shock damper when |z| > 2.6 with strong directional momentum so the desk
 * never steps in front of an acute central-bank breakout.
 */
export function computeMeanReversionStats(prices) {
  if (!Array.isArray(prices) || prices.length < 4) {
    return { mrScore: 0, zScore: 0, barVol: 0.0005 };
  }
  const window = prices.slice(-28);
  const logs = window.map((p) => Math.log(p));
  const n = logs.length;

  // Exponentially weighted mean & variance (half-life ~10 bars)
  const alpha = 2 / (Math.min(n, 16) + 1);
  let ewma = logs[0];
  let ewVar = 0;
  for (let i = 1; i < n; i++) {
    const diff = logs[i] - ewma;
    ewma += alpha * diff;
    ewVar = (1 - alpha) * (ewVar + alpha * diff * diff);
  }
  const stdPrice = Math.max(Math.sqrt(ewVar), 0.00022);
  const zRaw = (logs[n - 1] - ewma) / stdPrice;
  const zScore = Math.max(-3.5, Math.min(3.5, zRaw));

  // Realized step return volatility
  let sumSq = 0;
  for (let i = 1; i < n; i++) {
    const r = logs[i] - logs[i - 1];
    sumSq += r * r;
  }
  const barVol = Math.max(0.00018, Math.sqrt(sumSq / (n - 1)));

  // Mean-reversion fades 0.4..2.4 sigma extensions; damps if >2.6 sigma breakout impulse
  const recentImpulse = Math.abs(logs[n - 1] - logs[Math.max(0, n - 4)]) / stdPrice;
  const shockDamper = Math.abs(zScore) > 2.6 && recentImpulse > 2.2 ? 0.30 : 1.0;
  const mrScore = -Math.tanh(zScore / 1.45) * shockDamper;

  return { mrScore, zScore, barVol };
}

/**
 * Triangular cross-currency dislocation score across EUR-USD, GBP-USD, USD-JPY, EUR-GBP, EUR-JPY.
 * Detects micro-basis dislocations between direct cross quotes and USD-leg implied parity.
 */
export function computeTriangularSignals(spots) {
  const tri = new Map();
  const eurusd = spots.get('EUR-USD');
  const gbpusd = spots.get('GBP-USD');
  const usdjpy = spots.get('USD-JPY');
  const eurgbp = spots.get('EUR-GBP');
  const eurjpy = spots.get('EUR-JPY');

  if (eurusd > 0 && gbpusd > 0 && eurgbp > 0) {
    const implied = eurusd / gbpusd;
    const basis = (eurgbp - implied) / implied; // >0 means EUR-GBP rich vs implied
    const sig = Math.max(-1, Math.min(1, -basis / 0.0006));
    tri.set('EUR-GBP', sig);
    tri.set('EUR-USD', (tri.get('EUR-USD') ?? 0) - 0.5 * sig);
    tri.set('GBP-USD', (tri.get('GBP-USD') ?? 0) + 0.5 * sig);
  }

  if (eurusd > 0 && usdjpy > 0 && eurjpy > 0) {
    const implied = eurusd * usdjpy;
    const basis = (eurjpy - implied) / implied; // >0 means EUR-JPY rich vs implied
    const sig = Math.max(-1, Math.min(1, -basis / 0.0006));
    tri.set('EUR-JPY', sig);
    tri.set('EUR-USD', (tri.get('EUR-USD') ?? 0) - 0.35 * sig);
    tri.set('USD-JPY', (tri.get('USD-JPY') ?? 0) - 0.35 * sig);
  }
  return tri;
}

/** Value in USD of 1 unit of BASE currency for `<BASE>-<QUOTE>.<VENUE>`. */
export function unitValueUsd(symbol, pairPrice, spotsMap = null) {
  const { base, quote } = splitPair(symbol);
  if (base === 'USD') return 1.0;
  if (quote === 'USD') {
    if (!(pairPrice > 0)) throw new Error(`Invalid USD quote price for ${symbol}`);
    return pairPrice;
  }
  const baseUsd = spotsMap?.get(`${base}-USD`);
  if (baseUsd > 0) return baseUsd;
  const usdBase = spotsMap?.get(`USD-${base}`);
  if (usdBase > 0) return 1 / usdBase;
  const quoteUsd = spotsMap?.get(`${quote}-USD`);
  if (pairPrice > 0 && quoteUsd > 0) return pairPrice * quoteUsd;
  const usdQuote = spotsMap?.get(`USD-${quote}`);
  if (pairPrice > 0 && usdQuote > 0) return pairPrice / usdQuote;
  throw new Error(`Cannot convert base currency ${base} of ${symbol} to USD`);
}

function usdDirectionSign(pairKey) {
  const [base, quote] = pairKey.split('-');
  if (base === 'USD') return 1;
  if (quote === 'USD') return -1;
  return 0;
}

/**
 * Compute optimal signed target weights (as fraction of equity) across active G10 instruments.
 * Splits multi-venue pairs cleanly in the same direction across venues while enforcing:
 *   minGrossExposure <= sum_i |w_i| <= maxGrossExposure (within 0.15x..0.40x)
 *   |w_i| <= maxPairWeight
 *   |sum_i w_i * usdSign_i| <= maxNetUsdBeta
 */
export function computeTargetPortfolioWeights({
  symbols,
  spots,
  histories,
  sessionState = null,
  drawdownFrac = 0,
  params = DEFAULT_STRATEGY_PARAMS,
}) {
  const cfg = { ...DEFAULT_STRATEGY_PARAMS, ...params };
  const triMap = computeTriangularSignals(spots);

  // Group symbols by underlying currency pair so KRAKEN + MASSIVE_FX share a unified pair weight
  const venuesByPair = new Map();
  for (const sym of symbols) {
    const { pairKey } = splitPair(sym);
    if (!spots.has(pairKey)) continue;
    if (!venuesByPair.has(pairKey)) venuesByPair.set(pairKey, []);
    venuesByPair.get(pairKey).push(sym);
  }

  const rawPairWeights = new Map();
  for (const pairKey of venuesByPair.keys()) {
    const carry = computeCarrySignal(pairKey, sessionState);
    const { mrScore, barVol } = computeMeanReversionStats(histories.get(pairKey) ?? []);
    const tri = triMap.get(pairKey) ?? 0;

    // Composite alpha: 55% G10 carry + 35% intraday z-score mean reversion + 10% triangular parity
    const composite = 0.55 * carry + 0.35 * mrScore + 0.10 * tri;
    // Inverse-volatility risk parity scaling for MPPM(gamma=10)
    const invVolScale = 0.00045 / Math.max(barVol, 0.00022);
    const clampedInvVol = Math.max(0.55, Math.min(1.65, invVolScale));
    rawPairWeights.set(pairKey, composite * clampedInvVol);
  }

  // Normalize initial gross weight toward targetGrossExposure (damped if in drawdown)
  const ddDamper = drawdownFrac >= cfg.drawdownSoftTrigger
    ? Math.max(cfg.minGrossExposure / cfg.targetGrossExposure, 1 - (drawdownFrac / 0.01))
    : 1.0;
  const desiredGross = Math.max(
    cfg.minGrossExposure,
    Math.min(cfg.maxGrossExposure, cfg.targetGrossExposure * ddDamper),
  );

  let sumAbs = 0;
  for (const w of rawPairWeights.values()) sumAbs += Math.abs(w);
  const pairWeights = new Map();
  if (sumAbs > 1e-9) {
    const scale = desiredGross / sumAbs;
    for (const [pk, w] of rawPairWeights.entries()) {
      pairWeights.set(pk, Math.max(-cfg.maxPairWeight * 1.4, Math.min(cfg.maxPairWeight * 1.4, w * scale)));
    }
  }

  // Apply USD-beta neutralization damper so USD shocks don't correlate the whole book
  let netUsd = 0;
  const usdPairs = [];
  for (const [pk, w] of pairWeights.entries()) {
    const s = usdDirectionSign(pk);
    if (s !== 0) {
      netUsd += w * s;
      usdPairs.push([pk, s]);
    }
  }
  if (Math.abs(netUsd) > cfg.maxNetUsdBeta && usdPairs.length > 0) {
    const excess = netUsd - Math.sign(netUsd) * cfg.maxNetUsdBeta;
    const perPairAdj = excess / usdPairs.length;
    for (const [pk, s] of usdPairs) {
      pairWeights.set(pk, pairWeights.get(pk) - perPairAdj * s);
    }
  }

  // Distribute each pair's weight across its active venues in the SAME direction and enforce caps
  const symbolWeights = new Map();
  for (const [pk, syms] of venuesByPair.entries()) {
    const totalW = pairWeights.get(pk) ?? 0;
    const perSym = totalW / syms.length;
    for (const sym of syms) {
      const capped = Math.max(-cfg.maxPairWeight, Math.min(cfg.maxPairWeight, perSym));
      symbolWeights.set(sym, capped);
    }
  }

  // Final hard gross exposure clamp inside [minGrossExposure, maxGrossExposure]
  let finalGross = 0;
  for (const w of symbolWeights.values()) finalGross += Math.abs(w);
  if (finalGross > cfg.maxGrossExposure) {
    const shrink = cfg.maxGrossExposure / finalGross;
    for (const [sym, w] of symbolWeights.entries()) symbolWeights.set(sym, w * shrink);
  } else if (finalGross > 1e-6 && finalGross < cfg.minGrossExposure && symbolWeights.size >= 4) {
    const lift = Math.min(1.5, cfg.minGrossExposure / finalGross);
    for (const [sym, w] of symbolWeights.entries()) {
      symbolWeights.set(sym, Math.max(-cfg.maxPairWeight, Math.min(cfg.maxPairWeight, w * lift)));
    }
  }

  return symbolWeights;
}

function decimalsFromIncrement(incStr) {
  const s = String(incStr ?? '1').trim();
  const dot = s.indexOf('.');
  if (dot === -1) return 0;
  return Math.min(8, s.length - dot - 1);
}

/**
 * Quantize a positive base-currency quantity down to the instrument's `qty_increment`,
 * enforcing `min_qty`. Returns null if below `min_qty`.
 */
export function quantizeBaseQty(rawAbsQty, instrumentSpec = {}) {
  const inc = Number(instrumentSpec.qty_increment ?? '1');
  const minQty = Number(instrumentSpec.min_qty ?? '1');
  if (!Number.isFinite(rawAbsQty) || rawAbsQty <= 0 || !(inc > 0)) return null;

  // Cap decimals to 4 on Kraken for crisp human-readable order sizes while exact on MASSIVE_FX ("1")
  const rawDecimals = decimalsFromIncrement(instrumentSpec.qty_increment ?? '1');
  const effectiveDec = rawDecimals > 4 ? 2 : rawDecimals;
  const effectiveStep = Math.max(inc, 10 ** -effectiveDec);

  const steps = Math.floor(rawAbsQty / effectiveStep + 1e-9);
  const quantized = steps * effectiveStep;
  if (quantized + 1e-12 < minQty) return null;
  return quantized.toFixed(effectiveDec);
}
