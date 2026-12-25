import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  BIND_NONCE_RE,
  ORDER_TAG_RE,
  DEFAULT_STOCK_WHITELIST,
  assertStockOrder,
  computeBindNonce,
  computeInverseVolWeights,
  computeMomentumSignal,
  computeMppm,
  evaluateDailyRisk,
  formatClientOrderId,
  getNyseSessionState,
  parsePriceFromFeed,
  validateOrderPayload,
  validatePredictedJsonStructure,
} from '../node/risk.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test('computeBindNonce produces exact deterministic 44-char RFC4648 base32 mf1: nonce', () => {
  const n1 = computeBindNonce('predicted-stocks-week-01', 'acc_123', 'agt_abc');
  const n2 = computeBindNonce('predicted-stocks-week-01', 'acc_123', 'agt_abc');
  const n3 = computeBindNonce('predicted-stocks-week-01', 'acc_123', 'agt_abd');
  assert.equal(n1, n2);
  assert.notEqual(n1, n3);
  assert.equal(n1.length, 44);
  assert.match(n1, BIND_NONCE_RE);

  // Independently verify against Node crypto + manual alphabet mapping
  const preimage = 'makefun predicted bind v1\npredicted-stocks-week-01\nacc_123\nagt_abc';
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let val = 0;
  let out = '';
  for (const byte of digest) {
    val = (val << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(val >>> bits) & 31];
    }
  }
  assert.equal(n1, `mf1:${out.slice(0, 40)}`);
});

test('formatClientOrderId enforces lowercase commit8 and positive integer seq', () => {
  const id = formatClientOrderId('A1B2C3D4', 1);
  assert.equal(id, 'mf1.a1b2c3d4.1');
  assert.match(id, ORDER_TAG_RE);
  assert.throws(() => formatClientOrderId('short', 1));
  assert.throws(() => formatClientOrderId('a1b2c3d4', 0));
});

test('computeMppm matches exact RULES.txt annualized gamma=10 formula and ruin floor', () => {
  const flat = computeMppm([0, 0, 0, 0, 0], 0.042 / 252, 10);
  assert.ok(flat < 0, 'Zero return below risk-free must score negative MPPM');

  const gain = computeMppm([0, 0, 0.0075, 0.0075, 0.0075], 0.042 / 252, 10);
  assert.ok(gain > 1.0 && gain < 1.15, `Expected ~1.07, got ${gain}`);

  const ruin = computeMppm([0, 0, -1, 0, 0], 0.042 / 252, 10);
  assert.equal(ruin, -100);
});

test('getNyseSessionState handles EST conversion, opening filter, flatten window, early close, and Christmas closure', () => {
  // 2026-12-25 15:00 UTC = 10:00 ET (Christmas holiday -> closed)
  assert.equal(getNyseSessionState(new Date('2026-12-25T15:00:00Z')).phase, 'closed');

  // 2026-12-27 15:00 UTC = Sunday -> closed
  assert.equal(getNyseSessionState(new Date('2026-12-27T15:00:00Z')).phase, 'closed');

  // 2026-12-28 14:35 UTC = 09:35 ET (21:35 WIB) -> opening_filter
  assert.equal(getNyseSessionState(new Date('2026-12-28T14:35:00Z')).phase, 'opening_filter');

  // 2026-12-28 15:00 UTC = 10:00 ET (22:00 WIB) -> active
  assert.equal(getNyseSessionState(new Date('2026-12-28T15:00:00Z')).phase, 'active');

  // 2026-12-28 20:45 UTC = 15:45 ET (03:45 WIB next day) -> flatten
  assert.equal(getNyseSessionState(new Date('2026-12-28T20:45:00Z')).phase, 'flatten');

  // 2026-12-28 21:05 UTC = 16:05 ET -> closed
  assert.equal(getNyseSessionState(new Date('2026-12-28T21:05:00Z')).phase, 'closed');

  // 2026-12-24 17:45 UTC = 12:45 ET (early close at 13:00 ET -> flatten at 12:45 ET)
  assert.equal(getNyseSessionState(new Date('2026-12-24T17:45:00Z')).phase, 'flatten');
  assert.equal(getNyseSessionState(new Date('2026-12-24T18:05:00Z')).phase, 'closed');
});

test('evaluateDailyRisk triggers -0.75% stop, +0.75% balanced lock, trailing ratchet without upside cap, 15:45 ET flatten, and fill-pacing guard', () => {
  const active = { phase: 'active', dateKey: '2026-12-28' };
  const flatten = { phase: 'flatten', dateKey: '2026-12-28' };

  // Stop-loss -0.75%
  const stopHit = evaluateDailyRisk({
    dayOpenEquity: 100000,
    equity: 99200,
    peakEquity: 100100,
    mode: 'mppm-trail',
    sessionState: active,
    fillsToday: 4,
    totalFills: 4,
    minTotalFills: 10,
    sessionsRemaining: 3,
  });
  assert.equal(stopHit.action, 'flatten_stop');
  assert.equal(stopHit.lockDay, true);

  // Balanced hard cap at +0.75% locks even if not fallen back
  const balCap = evaluateDailyRisk({
    dayOpenEquity: 100000,
    equity: 100800,
    peakEquity: 100800,
    mode: 'balanced',
    sessionState: active,
    fillsToday: 4,
    totalFills: 8,
    minTotalFills: 10,
    sessionsRemaining: 2,
  });
  assert.equal(balCap.action, 'flatten_ratchet');
  assert.equal(balCap.lockDay, true);

  // Trailing mode keeps winning position open on new high (+1.20%)
  const trailHold = evaluateDailyRisk({
    dayOpenEquity: 100000,
    equity: 101200,
    peakEquity: 101200,
    mode: 'mppm-trail',
    sessionState: active,
    fillsToday: 4,
    totalFills: 8,
    minTotalFills: 10,
    sessionsRemaining: 2,
  });
  assert.equal(trailHold.action, 'trade');
  assert.equal(trailHold.lockDay, false);

  // Trailing mode locks profit once equity pulls back > 0.35% from peak (+1.20% -> +0.80%)
  const trailExit = evaluateDailyRisk({
    dayOpenEquity: 100000,
    equity: 100800,
    peakEquity: 101200,
    mode: 'mppm-trail',
    sessionState: active,
    fillsToday: 4,
    totalFills: 8,
    minTotalFills: 10,
    sessionsRemaining: 2,
  });
  assert.equal(trailExit.action, 'flatten_ratchet');
  assert.equal(trailExit.lockDay, true);

  // Fill-pacing guard prevents starving window_fills >= 10 on early ratchet
  const paceNeeded = evaluateDailyRisk({
    dayOpenEquity: 100000,
    equity: 100800,
    peakEquity: 100800,
    mode: 'balanced',
    sessionState: active,
    fillsToday: 1,
    totalFills: 1,
    minTotalFills: 10,
    sessionsRemaining: 3,
  });
  assert.equal(paceNeeded.needsFillPacing, true);
  assert.equal(paceNeeded.action, 'pace_fills');

  // Mandatory session-flat at 15:45 ET overrides trade
  const eod = evaluateDailyRisk({
    dayOpenEquity: 100000,
    equity: 100200,
    peakEquity: 100250,
    mode: 'mppm-trail',
    sessionState: flatten,
    fillsToday: 4,
    totalFills: 10,
    minTotalFills: 10,
    sessionsRemaining: 1,
  });
  assert.equal(eod.action, 'flatten_eod');
});

test('computeInverseVolWeights strictly caps gross exposure at grossCap and handles NaN/zero vol', () => {
  const weights = computeInverseVolWeights(
    { SPY: 0.008, QQQ: 0.016, IWM: 0.0, BAD: Number.NaN },
    0.5,
    0.25,
  );
  const gross = Object.values(weights).reduce((s, w) => s + Math.abs(w), 0);
  assert.ok(gross <= 0.5 + 1e-12, `Gross ${gross} exceeded 0.5`);
  assert.ok(weights.SPY > weights.QQQ, 'Lower-vol SPY must receive higher weight than QQQ');
  assert.equal(weights.IWM ?? 0, 0);
  assert.equal(weights.BAD ?? 0, 0);
});

test('stock purity and OpenAPI strict order payload validation reject non-stock or unknown keys', () => {
  const good = {
    client_order_id: 'mf1.deadbeef.1',
    symbol: 'SPY',
    asset_class: 'stock',
    side: 'buy',
    type: 'market',
    notional: '1000.00',
    time_in_force: 'day',
  };
  assert.doesNotThrow(() => assertStockOrder(good, DEFAULT_STOCK_WHITELIST));
  assert.doesNotThrow(() => validateOrderPayload(good));

  assert.throws(() => assertStockOrder({ ...good, symbol: 'BTC-USD', asset_class: 'crypto' }, DEFAULT_STOCK_WHITELIST));
  assert.throws(() => assertStockOrder({ ...good, symbol: 'UNKNOWN_X' }, DEFAULT_STOCK_WHITELIST));
  assert.throws(() => validateOrderPayload({ ...good, unexpected_field: true }));
  assert.throws(() => validateOrderPayload({ ...good, time_in_force: 'gtc' }));
});

test('computeMomentumSignal and parsePriceFromFeed work on generic JSON and Yahoo chart format', () => {
  const rising = Array.from({ length: 16 }, (_, i) => 100 + i * 0.25);
  assert.equal(computeMomentumSignal(rising), 1);
  assert.equal(computeMomentumSignal([100, 101]), 0);

  assert.equal(parsePriceFromFeed({ SPY: 590.25 }, 'SPY'), 590.25);
  assert.equal(parsePriceFromFeed({ price: '245.50' }, 'AAPL'), 245.5);
  assert.equal(
    parsePriceFromFeed({ chart: { result: [{ meta: { regularMarketPrice: 138.75 } }] } }, 'NVDA'),
    138.75,
  );
  assert.equal(parsePriceFromFeed({ price: -10 }, 'NVDA'), null);
});

test('main.ts copies PREDICTED.json byte-identically across two isolated sandbox executions', () => {
  const base = mkdtempSync(join(tmpdir(), 'mf-ps1-'));
  try {
    const botDir = join(base, 'bot');
    const out1 = join(base, 'out1');
    const out2 = join(base, 'out2');
    execFileSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      fs.mkdirSync(${JSON.stringify(botDir)}, { recursive: true });
      fs.copyFileSync(${JSON.stringify(join(REPO_ROOT, 'PREDICTED.json'))}, ${JSON.stringify(join(botDir, 'PREDICTED.json'))});
    `]);
    const entry = join(REPO_ROOT, 'main.ts');
    execFileSync(process.execPath, [entry], { env: { ...process.env, MAKEFUN_BOT_DIR: botDir, MAKEFUN_OUTPUT_DIR: out1 } });
    execFileSync(process.execPath, [entry], { env: { ...process.env, MAKEFUN_BOT_DIR: botDir, MAKEFUN_OUTPUT_DIR: out2 } });

    const hSrc = sha256File(join(botDir, 'PREDICTED.json'));
    const h1 = sha256File(join(out1, 'PREDICTED.json'));
    const h2 = sha256File(join(out2, 'PREDICTED.json'));
    assert.equal(h1, hSrc);
    assert.equal(h2, hSrc);
    assert.ok(validatePredictedJsonStructure(JSON.parse(readFileSync(join(out1, 'PREDICTED.json'), 'utf8'))).validShape);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('repository tree contains zero leaked secrets or tokens', () => {
  const secretPatterns = [
    /ct_sk_[A-Za-z0-9_-]{8,}/,
    /af_[A-Za-z0-9_-]{12,}/,
    /figd_[A-Za-z0-9_-]{10,}/,
    /ghp_[A-Za-z0-9]{20,}/,
    /sk-[A-Za-z0-9]{20,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  ];
  const ignoredDirs = new Set(['.git', '.state', 'node_modules']);
  const hits = [];

  function walk(dir) {
    for (const name of readdirSync(dir)) {
      if (ignoredDirs.has(name) || name === '.env') continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else {
        const text = readFileSync(full, 'utf8');
        for (const pat of secretPatterns) {
          if (pat.test(text)) {
            hits.push(`${relative(REPO_ROOT, full)} matched ${pat}`);
          }
        }
      }
    }
  }
  walk(REPO_ROOT);
  assert.deepEqual(hits, []);
});
