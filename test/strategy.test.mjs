import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { computeBindNonce } from '../src/bind.mjs';
import { formatRaceOrderTag } from '../src/bot.mjs';
import { deriveCrossesFromUsdQuotes, usdRatesToPairQuotes } from '../src/feeds.mjs';
import {
  computeCarrySignal,
  computeMeanReversionStats,
  computeMppmScore,
  computeTargetPortfolioWeights,
  computeTriangularSignals,
  getNewYorkSessionState,
  isG10FxInstrument,
  quantizeBaseQty,
  unitValueUsd,
} from '../src/strategy.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('deterministic bind nonce matches committed PREDICTED.json receipt', () => {
  const predicted = JSON.parse(readFileSync(join(REPO_ROOT, 'PREDICTED.json'), 'utf8'));
  assert.equal(predicted.handle, 'meridian-g10-carry');
  assert.match(predicted.order.client_order_id, /^mf1:[a-z2-7]{40}$/);
  assert.equal(predicted.order.symbol, 'BTC-USD');
  assert.equal(predicted.order.asset_class, 'crypto');
  assert.equal(predicted.order.filled_qty, '0');
  assert.ok(predicted.receipt.signature.length > 20);

  const expected = computeBindNonce(
    'predicted-forex-week-01',
    '01a2ae13-757e-7795-9f2b-e2f77b74d721',
    predicted.receipt.agent_id,
  );
  assert.equal(predicted.order.client_order_id, expected);
});

test('sandbox entrypoint main.ts executes twice with byte-identical PREDICTED.json output', () => {
  const outA = mkdtempSync(join(tmpdir(), 'pred-fx-a-'));
  const outB = mkdtempSync(join(tmpdir(), 'pred-fx-b-'));
  try {
    for (const outDir of [outA, outB]) {
      const run = spawnSync(process.execPath, [join(REPO_ROOT, 'main.ts')], {
        env: { ...process.env, MAKEFUN_BOT_DIR: REPO_ROOT, MAKEFUN_OUTPUT_DIR: outDir },
        encoding: 'utf8',
      });
      assert.equal(run.status, 0, run.stderr);
    }
    const bytesA = readFileSync(join(outA, 'PREDICTED.json'));
    const bytesB = readFileSync(join(outB, 'PREDICTED.json'));
    const srcBytes = readFileSync(join(REPO_ROOT, 'PREDICTED.json'));
    assert.equal(Buffer.compare(bytesA, bytesB), 0);
    assert.equal(Buffer.compare(bytesA, srcBytes), 0);
  } finally {
    rmSync(outA, { recursive: true, force: true });
    rmSync(outB, { recursive: true, force: true });
  }
});

test('New York FX session calendar enforces daily rollover pause and New Year closure', () => {
  // Monday Dec 28, 2026 17:30 UTC (12:30 NY) -> open
  const monNoon = getNewYorkSessionState(new Date('2026-12-28T17:30:00Z'));
  assert.equal(monNoon.tradableNow, true);

  // Monday Dec 28, 2026 22:00 UTC (17:00 NY) -> daily rollover pause
  const rollover = getNewYorkSessionState(new Date('2026-12-28T22:00:00Z'));
  assert.equal(rollover.inRolloverPause, true);
  assert.equal(rollover.tradableNow, false);

  // Friday Jan 1, 2027 15:00 UTC -> closed for New Year's Day
  const newYears = getNewYorkSessionState(new Date('2027-01-01T15:00:00Z'));
  assert.equal(newYears.marketClosed, true);
  assert.equal(newYears.tradableNow, false);

  // Wednesday Dec 30, 2026 21:00 UTC (16:00 NY) -> pre-rollover triple-swap carry window
  const wedPreRoll = getNewYorkSessionState(new Date('2026-12-30T21:00:00Z'));
  assert.equal(wedPreRoll.preRolloverWindow, true);
  assert.equal(wedPreRoll.tripleSwapDay, true);
});

test('G10 carry, mean reversion, triangular cross parity, and MPPM(gamma=10) weight bounds', () => {
  assert.ok(computeCarrySignal('USD-JPY') > 0.8);
  assert.ok(computeCarrySignal('USD-CHF') > 0.8);
  assert.ok(computeCarrySignal('EUR-GBP') < -0.5); // Short EUR / Long GBP positive carry

  // Oversold dip generates positive mean-reversion signal
  const dipSeries = [1.0700, 1.0702, 1.0699, 1.0701, 1.0700, 1.0698, 1.0699, 1.0680];
  const mr = computeMeanReversionStats(dipSeries);
  assert.ok(mr.zScore < -1.0);
  assert.ok(mr.mrScore > 0.4);

  const spots = usdRatesToPairQuotes({
    EUR: 0.936,
    GBP: 0.782,
    AUD: 1.538,
    CAD: 1.435,
    CHF: 0.865,
    JPY: 162.5,
  });
  // Inject slight richness into EUR-GBP vs implied EUR/USD / GBP/USD
  const impliedEurGbp = spots.get('EUR-USD') / spots.get('GBP-USD');
  spots.set('EUR-GBP', impliedEurGbp * 1.0005);
  const tri = computeTriangularSignals(spots);
  assert.ok(tri.get('EUR-GBP') < -0.5);

  const symbols = [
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
  ];
  const histories = new Map();
  for (const [pk, px] of spots.entries()) {
    histories.set(pk, Array.from({ length: 16 }, (_, i) => px * (1 + 0.0001 * Math.sin(i))));
  }

  const weights = computeTargetPortfolioWeights({
    symbols,
    spots,
    histories,
    drawdownFrac: 0,
  });

  let gross = 0;
  for (const [sym, w] of weights.entries()) {
    gross += Math.abs(w);
    assert.ok(Math.abs(w) <= 0.075 + 1e-9, `${sym} weight ${w} exceeds single-pair cap`);
  }
  assert.ok(gross >= 0.15 && gross <= 0.40, `Gross exposure ${gross} outside 0.15x..0.40x`);
  // Multi-venue pair legs point in the exact same direction
  assert.equal(Math.sign(weights.get('EUR-USD.MASSIVE_FX')), Math.sign(weights.get('EUR-USD.KRAKEN')));
});

test('instrument filter, cross base USD conversion, qty quantization, and order tagging', () => {
  assert.equal(isG10FxInstrument({ symbol: 'USD-JPY.MASSIVE_FX', asset_class: 'fx', status: 'active', tradable: true }), true);
  assert.equal(isG10FxInstrument({ symbol: 'USD-MXN.MASSIVE_FX', asset_class: 'fx', status: 'active', tradable: true }), false);

  const spots = deriveCrossesFromUsdQuotes(new Map([
    ['EUR-USD', 1.068],
    ['GBP-USD', 1.278],
    ['USD-JPY', 162.5],
  ]));
  assert.equal(unitValueUsd('USD-JPY.MASSIVE_FX', 162.5, spots), 1.0);
  assert.equal(unitValueUsd('EUR-USD.KRAKEN', 1.068, spots), 1.068);
  assert.equal(unitValueUsd('EUR-GBP.MASSIVE_FX', spots.get('EUR-GBP'), spots), 1.068);

  assert.equal(quantizeBaseQty(2849.87, { min_qty: '1', qty_increment: '1' }), '2849');
  assert.equal(quantizeBaseQty(0.4, { min_qty: '1', qty_increment: '1' }), null);
  assert.equal(quantizeBaseQty(2849.879, { min_qty: '4', qty_increment: '0.00000001' }), '2849.87');

  assert.equal(formatRaceOrderTag('A1B2C3D4', 42), 'mf1.a1b2c3d4.42');
});

test('MPPM(gamma=10) penalizes high-leverage variance and rewards smooth low-vol carry + Thu USD-CAD swap', () => {
  const dailyRf = 0.00016; // ~4.16% annualized risk-free benchmark
  const flatCashMppm = computeMppmScore([0, 0, 0, 0, 0], dailyRf, 10);
  assert.ok(flatCashMppm < 0, 'Uninvested cash below rf must score negative MPPM');

  // Smooth +3.5 bps/day low-vol G10 carry + mean reversion (~0.30x gross exposure)
  const smoothCarry = computeMppmScore([0.00042, 0.00031, 0.00038, 0.00029, 0.00045], dailyRf, 10);
  // Volatile 5x leveraged FX swings with higher raw mean (+10 bps/day) but +/-2.8% daily swings
  const highLevSwings = computeMppmScore([0.028, -0.026, 0.031, -0.029, 0.001], dailyRf, 10);
  assert.ok(smoothCarry > 0.04, `Expected positive MPPM > 4%/yr, got ${smoothCarry}`);
  assert.ok(smoothCarry > highLevSwings, 'Low-vol G10 carry must beat high-variance leverage under gamma=10');

  // Verify T+1 USD-CAD triple swap boost activates on Thursday rather than Wednesday
  const wedSession = getNewYorkSessionState(new Date('2026-12-30T21:00:00Z'));
  const thuSession = getNewYorkSessionState(new Date('2026-12-31T21:00:00Z'));
  assert.ok(computeCarrySignal('USD-CAD', thuSession) > computeCarrySignal('USD-CAD', wedSession));
  assert.ok(computeCarrySignal('USD-JPY', wedSession) >= computeCarrySignal('USD-JPY', thuSession));
});

