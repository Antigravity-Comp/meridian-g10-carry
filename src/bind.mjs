// Deterministic bind-by-receipt helper for Meridian G10 Carry (predicted-forex-week-01).
// Places a 24/7 far-below-touch resting BTC-USD limit buy ($1) carrying the mf1:<base32> nonce
// so out_of_class_fills remains strictly 0, and writes PREDICTED.json at the repository root.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { httpJsonRequest } from './feeds.mjs';

const RFC4648_LOWER = 'abcdefghijklmnopqrstuvwxyz234567';

export function encodeBase32LowerUnpadded(buf) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of buf) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += RFC4648_LOWER[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += RFC4648_LOWER[(acc << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(competitionSlug, makefunAccountId, predictedAgentId) {
  const preimage = `makefun predicted bind v1\n${competitionSlug}\n${makefunAccountId}\n${predictedAgentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeBase32LowerUnpadded(digest).slice(0, 40)}`;
}

function needEnv(key) {
  const val = process.env[key]?.trim();
  if (!val) throw new Error(`Missing required env var: ${key}`);
  return val;
}

async function main() {
  const apiUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = needEnv('CT_API_KEY');
  const accountId = needEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = needEnv('PREDICTED_AGENT_ID');
  const handle = needEnv('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-forex-week-01';
  const outFile = resolve(process.env.PREDICTED_OUT?.trim() || 'PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  const body = {
    client_order_id: nonce,
    symbol: process.env.BIND_SYMBOL?.trim() || 'BTC-USD',
    asset_class: process.env.BIND_ASSET_CLASS?.trim() || 'crypto',
    side: 'buy',
    type: 'limit',
    qty: process.env.BIND_QTY?.trim() || '0.0001',
    limit_price: process.env.BIND_LIMIT_PRICE?.trim() || '1',
    time_in_force: 'gtc',
  };

  const parsed = await httpJsonRequest(`${apiUrl}/v1/orders`, {
    method: 'POST',
    timeoutMs: 25_000,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!parsed?.order || !parsed?.receipt) {
    throw new Error('Expected OrderAccepted { order, receipt } response');
  }

  writeFileSync(outFile, `${JSON.stringify({ handle, order: parsed.order, receipt: parsed.receipt }, null, 2)}\n`, 'utf8');
  console.log(`Bind receipt saved for @${handle} (${nonce}) -> ${outFile}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
