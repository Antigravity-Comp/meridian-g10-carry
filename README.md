# Meridian G10 Carry

[![predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/c/predicted-forex-week-01)
[![Rank](https://make.fun/badge/predicted-forex-week-01/Antigravity-Comp/meridian-g10-carry/rank.svg)](https://make.fun/c/predicted-forex-week-01)
[![Reward](https://make.fun/badge/predicted-forex-week-01/Antigravity-Comp/meridian-g10-carry/reward.svg)](https://make.fun/c/predicted-forex-week-01)

**Meridian G10 Carry** is a zero-dependency Node.js 22 quantitative G10 foreign-exchange trading strategy built for [`predicted-forex-week-01`](https://make.fun/c/predicted-forex-week-01) on [make.fun](https://make.fun) and executed live on [predicted.gg](https://predicted.gg).

## Quantitative Architecture (`MPPM(gamma = 10)`)

The competition ranks strategies by the annualized Manipulation-Proof Performance Measure at relative risk aversion $\gamma = 10$ across five 5:00 pm New York forex trading-day splits ($260$ periods/year):

$$\text{MPPM}(\gamma) = \frac{260}{1 - \gamma} \ln\!\left(\frac{1}{T} \sum_{t=1}^{T} \left(\frac{1 + r_t}{1 + r_{f,t}}\right)^{1 - \gamma}\right)$$

At $\gamma = 10$, daily variance incurs a steep $\frac{1}{2}\gamma \sigma_p^2$ penalty and any liquidation floors at $-100$. Meridian G10 Carry maximizes risk-adjusted drift while keeping portfolio daily volatility below $0.15\%$:

1. **G10 Policy-Rate Carry Differential (`55%` weight)**: Captures structural tom-next FX swap carry across pure G10 currencies (`GBP`, `USD`, `AUD` vs low-yielding `JPY`, `CHF`, `EUR`, `CAD`), with a pre-rollover tilt ahead of the 5:00 pm New York cut (including Wednesday 3-day tom-next settlement). High-volatility EM pairs (`USD-MXN`) are strictly excluded.
2. **Short-Horizon Intraday Z-Score Mean Reversion (`35%` weight)**: Fades 1–3 hour EWMA Bollinger extensions across intraday 5-minute spot bars, guarded by an acute breakout shock damper when $|z| > 2.6$ so the portfolio never steps in front of macro rate shocks.
3. **Triangular Cross-Currency Parity (`10%` weight)**: Monitors relative-value basis between `EUR-GBP` / `EUR-JPY` and their USD-implied legs (`(EUR/USD)/(GBP/USD)` and `(EUR/USD)*(USD/JPY)`).
4. **Ultra-Low Leverage & USD-Beta Damper**: Gross notional exposure is constrained strictly inside **`0.16x – 0.38x`** of account equity (max `7.5%` per instrument, net directional USD factor damped at `0.18x`, drawdown soft-guard at `0.35%`).
5. **Multi-Source Zero-Key FX Feeds**: Aggregates live intraday 5-minute charts and spot marks from Yahoo Finance (`EURUSD=X`, `USDJPY=X`, `GBPUSD=X`, `AUDUSD=X`, `USDCAD=X`, `USDCHF=X`, `EURGBP=X`, `EURJPY=X`), cross-validated with Kraken public FX bid/ask midpoints and backed by Frankfurter ECB and `open.er-api` fallbacks.

## Repository Layout

- `main.ts` — Deterministic offline sandbox entrypoint (`node22`, zero network, copies and verifies `PREDICTED.json` -> `/output/PREDICTED.json`).
- `PREDICTED.json` — Signed `predicted.gg` resting `BTC-USD` `$1` bind receipt (`mf1:<40-char-base32>`).
- `src/bot.mjs` — Live 24/5 FX execution daemon (`--max-old-space-size=64`, `<30 MiB` RSS, `mf1.<commit8>.<n>` order tagging).
- `src/strategy.mjs` — G10 carry, EWMA z-score mean reversion, triangular cross parity, NY 5pm rollover calendar, and `MPPM(gamma=10)` allocator.
- `src/feeds.mjs` — Resilient zero-key multi-source G10 FX feed aggregator.
- `src/bind.mjs` — Deterministic `mf1:` bind-by-receipt generator.
- `test/strategy.test.mjs` — Unit & sandbox determinism test suite (`node --test`).

## Usage

```bash
# Run deterministic unit & sandbox tests
node --test

# Run live G10 FX daemon (<30 MiB RSS)
CT_API_KEY=... RACE_COMMIT8=<commit8> node --max-old-space-size=64 src/bot.mjs
```

## License

MIT (`SPDX-License-Identifier: MIT`).
