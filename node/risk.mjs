// Pure, deterministic risk, sizing, clock, and contract validation utilities.
// Node 22.18+ standard library only (zero third-party dependencies).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

export const COMPETITION_SLUG = 'predicted-stocks-week-01';
export const GENESIS_AFTER_ISO = '2026-12-23T02:00:00Z';
export const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;
export const COMMIT8_RE = /^[0-9a-f]{8}$/i;
export const ORDER_TAG_RE = /^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/;
export const CLIENT_ORDER_ID_RE = /^[A-Za-z0-9._:\-]{1,64}$/;
export const DECIMAL_RE = /^[0-9]+(\.[0-9]+)?$/;

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export const DEFAULT_STOCK_WHITELIST = new Set([
  'SPY',
  'QQQ',
  'IWM',
  'DIA',
  'AAPL',
  'MSFT',
  'NVDA',
  'AMZN',
  'GOOGL',
  'META',
  'TSLA',
  'AMD',
  'AVGO',
  'JPM',
  'XOM',
]);

// NYSE 2026 regular-session holidays & early-close dates (YYYY-MM-DD in America/New_York).
const NYSE_HOLIDAYS_2026 = new Set([
  '2026-01-01',
  '2026-01-19',
  '2026-02-16',
  '2026-04-03',
  '2026-05-25',
  '2026-06-19',
  '2026-07-03',
  '2026-09-07',
  '2026-11-26',
  '2026-12-25',
]);

const NYSE_EARLY_CLOSE_2026 = new Map([
  ['2026-11-27', 13 * 60], // 13:00 ET
  ['2026-12-24', 13 * 60], // 13:00 ET
]);

const ALLOWED_ORDER_KEYS = new Set([
  'asset_class',
  'client_order_id',
  'extended_hours',
  'limit_price',
  'notional',
  'position_effect',
  'qty',
  'side',
  'stop_price',
  'symbol',
  'time_in_force',
  'type',
]);

export const STRATEGY_PROFILES = {
  // Baseline matching PDF blueprint: 50% gross cap, -0.75% stop, +0.75% hard daily lock.
  balanced: {
    grossCap: 0.5,
    maxSymbolWeight: 0.2,
    stopLossPct: -0.0075,
    ratchetTriggerPct: 0.0075,
    ratchetTrailPct: 0.0,
    hardCapPct: 0.0075,
  },
  // Default upgraded profile: preserves -0.75% left-tail cut, replaces hard cap with trailing ratchet.
  'mppm-trail': {
    grossCap: 0.5,
    maxSymbolWeight: 0.22,
    stopLossPct: -0.0075,
    ratchetTriggerPct: 0.0075,
    ratchetTrailPct: 0.0035,
    hardCapPct: null,
  },
  // Optional higher-exposure profile for entrants intentionally chasing high leaderboard ranks.
  'mppm-push': {
    grossCap: 0.9,
    maxSymbolWeight: 0.35,
    stopLossPct: -0.0125,
    ratchetTriggerPct: 0.015,
    ratchetTrailPct: 0.006,
    hardCapPct: null,
  },
};

/** Lowercase unpadded RFC 4648 base32 encoding over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

/** Deterministic 44-character bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  if (!slug || !makefunAccountId || !agentId) {
    throw new Error('slug, makefunAccountId, and agentId are required to compute bind nonce');
  }
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  const nonce = `mf1:${toLowerBase32(digest).slice(0, 40)}`;
  if (!BIND_NONCE_RE.test(nonce)) {
    throw new Error(`Computed nonce failed regex validation: ${nonce}`);
  }
  return nonce;
}

/** Format repo-to-tape client_order_id as mf1.<commit8>.<n>. */
export function formatClientOrderId(commit8, seq) {
  const clean = String(commit8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(clean)) {
    throw new Error(`Invalid commit8 (expected 8 hex chars): ${commit8}`);
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error(`Invalid order sequence (expected integer >= 1): ${seq}`);
  }
  const id = `mf1.${clean}.${seq}`;
  if (!ORDER_TAG_RE.test(id)) {
    throw new Error(`Generated client_order_id failed validation: ${id}`);
  }
  return id;
}

/** Exact RULES.txt annualized MPPM(gamma) over daily split returns (252 trading days/yr). */
export function computeMppm(dailyReturns, rfDaily = 0.042 / 252, gamma = 10) {
  if (!Array.isArray(dailyReturns) || dailyReturns.length === 0) {
    throw new Error('dailyReturns must be a non-empty array');
  }
  if (gamma === 1) {
    throw new Error('gamma must not equal 1');
  }
  let sum = 0;
  for (const r of dailyReturns) {
    if (!Number.isFinite(r) || 1 + r <= 0) {
      return -100;
    }
    const ratio = (1 + r) / (1 + rfDaily);
    const term = ratio ** (1 - gamma);
    if (!Number.isFinite(term)) {
      return -100;
    }
    sum += term;
  }
  const meanTerm = sum / dailyReturns.length;
  if (!(meanTerm > 0) || !Number.isFinite(meanTerm)) {
    return -100;
  }
  return (252 / (1 - gamma)) * Math.log(meanTerm);
}

/** Format a Date into America/New_York calendar components safely across EST/EDT. */
export function getNyseSessionState(date = new Date()) {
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
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const year = parts.year;
  const month = parts.month;
  const day = parts.day;
  const dateKey = `${year}-${month}-${day}`;
  const weekday = parts.weekday;
  const rawHour = Number(parts.hour);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(parts.minute);
  const minutesEt = hour * 60 + minute;

  if (weekday === 'Sat' || weekday === 'Sun' || NYSE_HOLIDAYS_2026.has(dateKey)) {
    return { phase: 'closed', dateKey, weekday, minutesEt, closeMinutesEt: null };
  }

  const openMinutes = 9 * 60 + 30;
  const openingFilterEnd = 9 * 60 + 45;
  const closeMinutes = NYSE_EARLY_CLOSE_2026.get(dateKey) ?? 16 * 60;
  const flattenStart = closeMinutes - 15;

  let phase = 'closed';
  if (minutesEt >= openMinutes && minutesEt < openingFilterEnd) {
    phase = 'opening_filter';
  } else if (minutesEt >= openingFilterEnd && minutesEt < flattenStart) {
    phase = 'active';
  } else if (minutesEt >= flattenStart && minutesEt < closeMinutes) {
    phase = 'flatten';
  }

  return { phase, dateKey, weekday, minutesEt, closeMinutesEt: closeMinutes };
}

/** Inverse-volatility gross-capped weights. Guarantees sum(|w|) <= grossCap. */
export function computeInverseVolWeights(volMap, grossCap = 0.5, maxSymbolWeight = 0.22) {
  const entries = [];
  let invSum = 0;
  for (const [sym, vol] of Object.entries(volMap)) {
    if (Number.isFinite(vol) && vol > 0) {
      const inv = 1 / vol;
      entries.push([sym, inv]);
      invSum += inv;
    }
  }
  const out = {};
  if (invSum <= 0 || grossCap <= 0) return out;

  let allocated = 0;
  for (const [sym, inv] of entries) {
    const raw = (inv / invSum) * grossCap;
    const capped = Math.min(raw, maxSymbolWeight);
    out[sym] = capped;
    allocated += capped;
  }
  if (allocated > grossCap) {
    const scale = grossCap / allocated;
    for (const sym of Object.keys(out)) {
      out[sym] *= scale;
    }
  }
  return out;
}

/** Evaluate daily stop-loss, profit lock/trailing ratchet, EOD flatten, and fill-pacing guard. */
export function evaluateDailyRisk({
  dayOpenEquity,
  equity,
  peakEquity,
  mode = 'mppm-trail',
  sessionState,
  fillsToday = 0,
  totalFills = 0,
  minTotalFills = 10,
  sessionsRemaining = 1,
}) {
  const profile = STRATEGY_PROFILES[mode] ?? STRATEGY_PROFILES['mppm-trail'];
  if (!Number.isFinite(dayOpenEquity) || dayOpenEquity <= 0 || !Number.isFinite(equity) || equity <= 0) {
    return { action: 'halt', reason: 'invalid_equity', lockDay: false, needsFillPacing: false, dayReturn: 0 };
  }

  const dayReturn = (equity - dayOpenEquity) / dayOpenEquity;
  const effPeak = Math.max(dayOpenEquity, peakEquity ?? dayOpenEquity, equity);
  const peakReturn = (effPeak - dayOpenEquity) / dayOpenEquity;
  const remainingFillsNeeded = Math.max(0, minTotalFills - totalFills);
  const safeSessions = Math.max(1, sessionsRemaining);
  const todayTarget = Math.ceil(remainingFillsNeeded / safeSessions);
  const needsFillPacing = remainingFillsNeeded > 0 && fillsToday < todayTarget;

  if (sessionState?.phase === 'closed') {
    return { action: 'halt', reason: 'session_closed', lockDay: false, needsFillPacing: false, dayReturn };
  }
  if (sessionState?.phase === 'flatten') {
    return { action: 'flatten_eod', reason: 'mandatory_session_flat', lockDay: true, needsFillPacing: false, dayReturn };
  }
  if (sessionState?.phase === 'opening_filter') {
    return { action: 'wait', reason: 'opening_noise_filter', lockDay: false, needsFillPacing, dayReturn };
  }

  // Stop-loss always overrides pacing to prevent runaway tail drawdowns.
  if (dayReturn <= profile.stopLossPct) {
    return { action: 'flatten_stop', reason: 'daily_stop_loss', lockDay: true, needsFillPacing: false, dayReturn };
  }

  // Hard cap mode (PDF balanced baseline).
  if (profile.hardCapPct !== null && dayReturn >= profile.hardCapPct) {
    return {
      action: needsFillPacing ? 'pace_fills' : 'flatten_ratchet',
      reason: needsFillPacing ? 'hard_cap_with_fill_pacing' : 'daily_hard_profit_lock',
      lockDay: !needsFillPacing,
      needsFillPacing,
      dayReturn,
    };
  }

  // Trailing profit ratchet (uncapped upside; locks profit only on pullback from peak).
  if (profile.ratchetTrailPct > 0 && peakReturn >= profile.ratchetTriggerPct) {
    const floorReturn = peakReturn - profile.ratchetTrailPct;
    if (dayReturn <= floorReturn) {
      return {
        action: needsFillPacing ? 'pace_fills' : 'flatten_ratchet',
        reason: needsFillPacing ? 'trailing_ratchet_with_fill_pacing' : 'daily_trailing_profit_lock',
        lockDay: !needsFillPacing,
        needsFillPacing,
        dayReturn,
      };
    }
  }

  return { action: 'trade', reason: 'active_trading', lockDay: false, needsFillPacing, dayReturn };
}

/** Realized return volatility over a rolling price history (floor 0.002 to avoid div-by-zero). */
export function estimateVolatility(closes) {
  if (!Array.isArray(closes) || closes.length < 3) return 0.01;
  const rets = [];
  for (let i = 1; i < closes.length; i += 1) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      rets.push((closes[i] - closes[i - 1]) / closes[i - 1]);
    }
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.max(0.002, Math.sqrt(variance));
}

/** Short-vs-long moving average momentum signal with deadband filter. */
export function computeMomentumSignal(closes, fastLen = 4, slowLen = 12, threshold = 0.0025) {
  if (!Array.isArray(closes) || closes.length < slowLen) return 0;
  const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const fast = mean(closes.slice(-fastLen));
  const slow = mean(closes.slice(-slowLen));
  if (!(slow > 0) || !Number.isFinite(fast) || !Number.isFinite(slow)) return 0;
  const diff = (fast - slow) / slow;
  if (diff > threshold) return 1;
  if (diff < -threshold) return -1;
  return 0;
}

/** Extract positive finite price from generic JSON or Yahoo Finance v8 chart JSON. */
export function parsePriceFromFeed(doc, symbol) {
  if (!doc || typeof doc !== 'object') return null;
  const candidates = [
    doc[symbol],
    doc.mid,
    doc.last,
    doc.price,
    doc.regularMarketPrice,
    doc.chart?.result?.[0]?.meta?.regularMarketPrice,
    doc.bid,
  ];
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

/** Enforce stock asset_class and whitelist membership so out_of_class_fills stays 0. */
export function assertStockOrder(order, whitelist = DEFAULT_STOCK_WHITELIST) {
  if (!order || order.asset_class !== 'stock') {
    throw new Error(`Non-stock order blocked (asset_class=${order?.asset_class})`);
  }
  const symbol = String(order.symbol ?? '').trim().toUpperCase();
  if (!symbol || !whitelist.has(symbol)) {
    throw new Error(`Symbol not in stock whitelist: ${symbol}`);
  }
}

/** Validate OrderRequest strictly against live predicted.gg OpenAPI (additionalProperties: false). */
export function validateOrderPayload(order, { allowCryptoBind = false } = {}) {
  if (!order || typeof order !== 'object') {
    throw new Error('Order payload must be an object');
  }
  for (const key of Object.keys(order)) {
    if (!ALLOWED_ORDER_KEYS.has(key)) {
      throw new Error(`Unexpected OrderRequest field (additionalProperties: false): ${key}`);
    }
  }
  for (const req of ['client_order_id', 'symbol', 'asset_class', 'side', 'type', 'time_in_force']) {
    if (!order[req]) throw new Error(`Missing required OrderRequest field: ${req}`);
  }
  if (!CLIENT_ORDER_ID_RE.test(order.client_order_id)) {
    throw new Error(`Invalid client_order_id: ${order.client_order_id}`);
  }
  if (!allowCryptoBind) {
    if (order.asset_class !== 'stock') {
      throw new Error(`Live bot permits asset_class="stock" only, got ${order.asset_class}`);
    }
    if (order.time_in_force !== 'day') {
      throw new Error(`Live bot permits time_in_force="day" only, got ${order.time_in_force}`);
    }
  }
  if (order.notional !== undefined && !DECIMAL_RE.test(String(order.notional))) {
    throw new Error(`Invalid notional decimal string: ${order.notional}`);
  }
  if (order.qty !== undefined && !DECIMAL_RE.test(String(order.qty))) {
    throw new Error(`Invalid qty decimal string: ${order.qty}`);
  }
}

/** Validate PREDICTED.json root keys and basic shape (placeholder detection included). */
export function validatePredictedJsonStructure(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { validShape: false, isBound: false, reason: 'root must be JSON object' };
  }
  const keys = Object.keys(doc).sort();
  if (keys.length !== 3 || keys[0] !== 'handle' || keys[1] !== 'order' || keys[2] !== 'receipt') {
    return { validShape: false, isBound: false, reason: `expected exact keys [handle, order, receipt], got [${keys.join(', ')}]` };
  }
  const sig = String(doc.receipt?.signature ?? '');
  const cid = String(doc.order?.client_order_id ?? '');
  const isBound = Boolean(
    sig &&
    !sig.includes('PLACEHOLDER') &&
    BIND_NONCE_RE.test(cid) &&
    doc.receipt?.client_order_id === cid,
  );
  return { validShape: true, isBound, reason: isBound ? 'bound' : 'placeholder_not_bound_yet' };
}

/** Lightweight .env loader (never overwrites already-set process.env variables). */
export function loadDotEnv(filePath = '.env') {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}
