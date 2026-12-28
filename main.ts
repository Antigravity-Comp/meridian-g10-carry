// Deterministic offline sandbox entrypoint for predicted-forex-week-01 (Node 22+, stdlib only).
// Validates the committed PREDICTED.json bind-by-receipt payload and writes a byte-identical
// copy to /output/PREDICTED.json with zero network I/O and zero environment secrets.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface BindOrder {
  id: string;
  client_order_id: string;
  agent_id: string;
  symbol: string;
  asset_class: string;
}

interface BindReceipt {
  agent_id: string;
  order_id: string;
  client_order_id: string;
  signature: string;
}

interface PredictedBindPayload {
  handle: string;
  order: BindOrder;
  receipt: BindReceipt;
}

const MAX_BIND_BYTES = 16_384;
const NONCE_PATTERN = /^mf1:[a-z2-7]{40}$/;

function runSandbox(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const srcPath = join(botDir, 'PREDICTED.json');
  const dstPath = join(outDir, 'PREDICTED.json');

  const rawBytes = readFileSync(srcPath);
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_BIND_BYTES) {
    throw new Error(`PREDICTED.json byte length ${rawBytes.byteLength} out of bounds (1..${MAX_BIND_BYTES})`);
  }

  const parsed = JSON.parse(rawBytes.toString('utf8')) as PredictedBindPayload;
  if (!parsed || typeof parsed.handle !== 'string' || parsed.handle.trim().length === 0) {
    throw new Error('PREDICTED.json missing valid agent handle');
  }
  if (!parsed.order || !NONCE_PATTERN.test(parsed.order.client_order_id)) {
    throw new Error('PREDICTED.json order.client_order_id does not match mf1:<40-char-base32>');
  }
  if (!parsed.receipt || typeof parsed.receipt.signature !== 'string' || parsed.receipt.signature.length < 16) {
    throw new Error('PREDICTED.json missing signed receipt');
  }
  if (
    parsed.order.agent_id !== parsed.receipt.agent_id ||
    parsed.order.id !== parsed.receipt.order_id ||
    parsed.order.client_order_id !== parsed.receipt.client_order_id
  ) {
    throw new Error('PREDICTED.json order and receipt identifiers do not match');
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(dstPath, rawBytes);
}

runSandbox();
