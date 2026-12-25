// Bind-by-receipt helper for predicted-stocks-week-01 (Node 22.18+, stdlib only).
// Places one far-below-touch 24/7 resting BTC-USD limit buy at $1 with deterministic mf1: nonce,
// then writes exact { handle, order, receipt } to PREDICTED.json at repo root.
//
// Refuses to overwrite an already-bound PREDICTED.json unless BIND_FORCE=1.

import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  COMPETITION_SLUG,
  computeBindNonce,
  loadDotEnv,
  validateOrderPayload,
  validatePredictedJsonStructure,
} from './risk.mjs';

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(15_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function main() {
  loadDotEnv(resolve(import.meta.dirname, '..', '.env'));

  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || resolve(import.meta.dirname, '..', 'PREDICTED.json'));
  if (existsSync(outPath) && process.env.BIND_FORCE !== '1') {
    const existing = JSON.parse(readFileSync(outPath, 'utf8'));
    const check = validatePredictedJsonStructure(existing);
    if (check.isBound) {
      throw new Error(`Refusing to overwrite already-bound ${outPath} (set BIND_FORCE=1 only if intentionally rebinding a new agent)`);
    }
  }

  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const accountId = requiredEnv(['MAKEFUN_ACCOUNT_ID']);
  const agentId = requiredEnv(['PREDICTED_AGENT_ID']);
  const handle = requiredEnv(['PREDICTED_AGENT_HANDLE']);
  const slug = process.env.COMPETITION_SLUG?.trim() || COMPETITION_SLUG;

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  validateOrderPayload(orderRequest, { allowCryptoBind: true });

  const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(orderRequest),
  });
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt }');
  }

  const payload = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  const check = validatePredictedJsonStructure(payload);
  if (!check.validShape || !check.isBound) {
    throw new Error(`Returned receipt failed local validation: ${check.reason}`);
  }

  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Bound @${handle} with nonce=${nonce} order_id=${accepted.receipt.order_id} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
