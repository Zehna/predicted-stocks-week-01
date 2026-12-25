// Live US equities bot for predicted-stocks-week-01 (Node 22.18+, stdlib only).
// Features:
//   - Strategy profiles: mppm-trail (default, trailing ratchet uncapped upside), balanced (PDF), mppm-push
//   - Persistent atomic state (.state/bot-state.json) for monotonic client_order_id seq & daily lock
//   - Strict stock asset_class purity + live /v1/instruments validation (with default whitelist fallback)
//   - Authoritative /v1/clock check + America/New_York EST/EDT holiday/early-close calendar
//   - External price feed parser (generic JSON or Yahoo Finance v8 chart JSON) + quote sanity guard
//   - Mandatory 15:45 ET session-flat retry + fill-pacing guard for window_fills >= 10
//   - DRY_RUN=1, ONCE=1, and --preflight readiness check

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  COMMIT8_RE,
  DEFAULT_STOCK_WHITELIST,
  GENESIS_AFTER_ISO,
  STRATEGY_PROFILES,
  assertStockOrder,
  computeInverseVolWeights,
  computeMomentumSignal,
  estimateVolatility,
  evaluateDailyRisk,
  formatClientOrderId,
  getNyseSessionState,
  loadDotEnv,
  parsePriceFromFeed,
  validateOrderPayload,
  validatePredictedJsonStructure,
} from './risk.mjs';

const STATE_PATH = resolve(import.meta.dirname, '..', '.state', 'bot-state.json');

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

function loadState() {
  if (!existsSync(STATE_PATH)) {
    return {
      seq: 0,
      dayKey: null,
      dayOpenEquity: null,
      peakEquity: null,
      lockedDayKey: null,
      lockedReason: null,
      fillsToday: 0,
      totalFills: 0,
      sessionsSeen: [],
      history: {},
      lastPrices: {},
    };
  }
  return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
}

function saveState(state) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, STATE_PATH);
}

async function fetchExternalPrice(priceFeedUrl, symbol, lastKnownPrice) {
  if (!priceFeedUrl) return null;
  const url = priceFeedUrl.includes('{symbol}')
    ? priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol))
    : priceFeedUrl;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(10_000),
    headers: {
      accept: 'application/json',
      'user-agent': 'predicted-stocks-bot/1.0',
    },
  });
  if (!res.ok) {
    throw new Error(`Price feed HTTP ${res.status} for ${symbol}`);
  }
  const doc = await res.json();
  const price = parsePriceFromFeed(doc, symbol);
  if (price === null) return null;
  // Sanity guard against corrupted feed ticks (> 25% single-tick jump).
  if (Number.isFinite(lastKnownPrice) && lastKnownPrice > 0) {
    const jump = Math.abs(price - lastKnownPrice) / lastKnownPrice;
    if (jump > 0.25) {
      throw new Error(`Rejected anomalous ${symbol} quote jump (${(jump * 100).toFixed(1)}%): ${lastKnownPrice} -> ${price}`);
    }
  }
  return price;
}

async function submitOrder(ctx, orderRequest) {
  assertStockOrder(orderRequest, ctx.whitelist);
  validateOrderPayload(orderRequest, { allowCryptoBind: false });

  if (ctx.dryRun) {
    console.log(`[DRY_RUN] ${orderRequest.side} ${orderRequest.symbol} ${orderRequest.notional ?? orderRequest.qty} id=${orderRequest.client_order_id}`);
    return { order: { status: 'dry_run' }, receipt: { order_id: 'dry_run' } };
  }
  return apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(orderRequest),
  });
}

async function flattenAllPositions(ctx, positions, prices, state, reason) {
  for (const [symbol, pos] of positions.entries()) {
    if (!Number.isFinite(pos.qty) || Math.abs(pos.qty) <= 0) continue;
    const price = prices.get(symbol) ?? pos.markPrice;
    if (!(price > 0)) continue;
    const side = pos.qty > 0 ? 'sell' : 'buy';
    const qty = Math.abs(pos.qty).toFixed(6);

    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      state.seq += 1;
      const clientOrderId = formatClientOrderId(ctx.commit8, state.seq);
      const order = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'stock',
        side,
        type: 'market',
        qty,
        time_in_force: 'day',
      };
      try {
        await submitOrder(ctx, order);
        if (!ctx.dryRun) {
          state.fillsToday += 1;
          state.totalFills += 1;
        }
        saveState(state);
        console.log(`[FLATTEN:${reason}] ${side} ${qty} ${symbol} id=${clientOrderId}`);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        console.error(`[FLATTEN_RETRY ${attempt}/3] ${symbol}: ${err.message}`);
        await new Promise((r) => setTimeout(r, attempt * 1000));
      }
    }
    if (lastErr) {
      console.error(`[FLATTEN_FAILED] ${symbol}: ${lastErr.message}`);
    }
  }
}

async function runPreflight(baseUrl, apiKey, handle) {
  const predictedPath = resolve(import.meta.dirname, '..', 'PREDICTED.json');
  const pred = JSON.parse(readFileSync(predictedPath, 'utf8'));
  const predCheck = validatePredictedJsonStructure(pred);
  console.log(`PREDICTED.json: validShape=${predCheck.validShape}, isBound=${predCheck.isBound} (${predCheck.reason})`);

  const targetHandle = handle || pred.handle;
  const doc = await apiJson(baseUrl, apiKey, `/v1/agents/${encodeURIComponent(targetHandle)}`);
  const ag = doc.agent ?? doc;
  const createdAt = doc.created_at ?? ag.created_at;
  const createdOk = Date.parse(createdAt) >= Date.parse(GENESIS_AFTER_ISO);
  const avatarOk = Boolean(ag.avatar_url);
  const nameOk = Boolean(ag.name && String(ag.name).trim().length > 0 && String(ag.name).length <= 40);
  const status = ag.status ?? doc.status;
  console.log(`Agent @${targetHandle}: created_at=${createdAt} (genesisOk=${createdOk}), avatarOk=${avatarOk}, nameOk=${nameOk}, status=${status}`);

  const account = await apiJson(baseUrl, apiKey, '/v1/account');
  console.log(`Account: equity=${account.equity}, buying_power=${account.buying_power}, at_cost=${Boolean(account.at_cost)}`);
  if (!predCheck.isBound || !createdOk || !avatarOk || !nameOk) {
    process.exitCode = 1;
  }
}

async function syncWhitelist(ctx) {
  const verified = new Set();
  for (const sym of ctx.symbols) {
    try {
      const doc = await apiJson(ctx.baseUrl, ctx.apiKey, `/v1/instruments/${encodeURIComponent(sym)}`);
      const inst = doc.instrument ?? doc;
      if (inst?.asset_class === 'stock') {
        verified.add(sym);
      }
    } catch (err) {
      console.warn(`[WARN] /v1/instruments/${sym} skipped: ${err.message}`);
    }
  }
  if (verified.size > 0) {
    ctx.whitelist = verified;
  } else {
    console.warn('[WARN] No symbols verified via /v1/instruments/{symbol}, using local stock whitelist');
  }
}

async function step(ctx, state) {
  const sessionState = getNyseSessionState(new Date());
  if (sessionState.phase === 'closed') {
    console.log(`[${new Date().toISOString()}] NYSE closed (${sessionState.dateKey} ${sessionState.weekday})`);
    return;
  }

  // Optional live venue clock check (matches live /v1/clock schema: classes[].asset_class === 'stock').
  try {
    const clk = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/clock');
    const stockClk = Array.isArray(clk?.classes)
      ? clk.classes.find((c) => c.asset_class === 'stock')
      : null;
    if (stockClk && (stockClk.takes_market_orders === false || stockClk.session === 'closed')) {
      console.log(`[${new Date().toISOString()}] /v1/clock stock session=${stockClk.session} takes_market_orders=${stockClk.takes_market_orders} next_open=${stockClk.next_open}`);
      return;
    }
  } catch (err) {
    console.warn(`[WARN] /v1/clock fallback to EST/EDT calendar: ${err.message}`);
  }

  const [account, posList] = await Promise.all([
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
  ]);
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol).toUpperCase(),
      {
        qty: Number(p.qty ?? 0),
        markPrice: p.mark_price != null ? Number(p.mark_price) : null,
      },
    ]),
  );

  // Fetch external quotes and update rolling history.
  const prices = new Map();
  for (const symbol of ctx.symbols) {
    try {
      const last = state.lastPrices[symbol] ?? positions.get(symbol)?.markPrice ?? null;
      const p = await fetchExternalPrice(ctx.priceFeedUrl, symbol, last);
      if (p !== null) {
        prices.set(symbol, p);
        state.lastPrices[symbol] = p;
        const hist = state.history[symbol] ?? [];
        hist.push(p);
        if (hist.length > 64) hist.shift();
        state.history[symbol] = hist;
      }
    } catch (err) {
      console.warn(`[QUOTE_WARN] ${symbol}: ${err.message}`);
    }
  }

  // Cross-check equity when predicted.gg marks positions at cost basis.
  const venueEquity = Number(account.equity ?? 0);
  if (account.at_cost) {
    console.warn(`[WARN] Account equity reported at_cost=true; mark prices may be stale.`);
  }
  const equity = venueEquity;
  if (!(equity > 0)) {
    throw new Error(`Invalid account equity: ${account.equity}`);
  }

  // Initialize daily tracking atomically on session rollover.
  if (state.dayKey !== sessionState.dateKey) {
    state.dayKey = sessionState.dateKey;
    state.dayOpenEquity = equity;
    state.peakEquity = equity;
    state.lockedDayKey = null;
    state.lockedReason = null;
    state.fillsToday = 0;
    if (!state.sessionsSeen.includes(sessionState.dateKey)) {
      state.sessionsSeen.push(sessionState.dateKey);
    }
    saveState(state);
  }
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);

  const sessionsRemaining = Math.max(1, ctx.sessionsTotal - state.sessionsSeen.length + 1);
  if (state.lockedDayKey === sessionState.dateKey && sessionState.phase !== 'flatten') {
    await flattenAllPositions(ctx, positions, prices, state, state.lockedReason ?? 'day_locked');
    console.log(`[LOCKED] ${sessionState.dateKey} locked (${state.lockedReason}); equity=${equity.toFixed(2)}`);
    saveState(state);
    return;
  }

  const risk = evaluateDailyRisk({
    dayOpenEquity: state.dayOpenEquity,
    equity,
    peakEquity: state.peakEquity,
    mode: ctx.mode,
    sessionState,
    fillsToday: state.fillsToday,
    totalFills: state.totalFills,
    minTotalFills: ctx.minTotalFills,
    sessionsRemaining,
  });

  if (risk.action === 'flatten_stop' || risk.action === 'flatten_ratchet' || risk.action === 'flatten_eod') {
    await flattenAllPositions(ctx, positions, prices, state, risk.reason);
    if (risk.lockDay) {
      state.lockedDayKey = sessionState.dateKey;
      state.lockedReason = risk.reason;
    }
    saveState(state);
    return;
  }

  if (risk.action === 'wait' || risk.action === 'halt') {
    console.log(`[${risk.action.toUpperCase()}] ${risk.reason} dayRet=${(risk.dayReturn * 100).toFixed(2)}%`);
    saveState(state);
    return;
  }

  // Fill-pacing mode after profit lock: first flatten larger positions to lock profit (closing itself counts as fills),
  // then do minimal 1% NAV stock trades only if still short of today's pacing target.
  if (risk.action === 'pace_fills') {
    let closedAny = false;
    for (const [sym, pos] of positions.entries()) {
      const px = prices.get(sym) ?? pos.markPrice;
      if (Math.abs(pos.qty) > 0 && px > 0 && Math.abs(pos.qty * px) > equity * 0.015) {
        const single = new Map([[sym, pos]]);
        await flattenAllPositions(ctx, single, prices, state, 'ratchet_lock_before_pacing');
        closedAny = true;
      }
    }
    if (closedAny) {
      saveState(state);
      return;
    }
    const sym = ctx.symbols.find((s) => prices.has(s) && ctx.whitelist.has(s));
    if (sym) {
      const pos = positions.get(sym) ?? { qty: 0 };
      const px = prices.get(sym);
      const notional = Math.max(100, equity * 0.01);
      state.seq += 1;
      const cid = formatClientOrderId(ctx.commit8, state.seq);
      const order = pos.qty > 0
        ? { client_order_id: cid, symbol: sym, asset_class: 'stock', side: 'sell', type: 'market', qty: Math.min(pos.qty, notional / px).toFixed(6), time_in_force: 'day' }
        : { client_order_id: cid, symbol: sym, asset_class: 'stock', side: 'buy', type: 'market', notional: notional.toFixed(2), time_in_force: 'day' };
      await submitOrder(ctx, order);
      if (!ctx.dryRun) {
        state.fillsToday += 1;
        state.totalFills += 1;
      }
      saveState(state);
    }
    return;
  }

  // Active inverse-vol weighted momentum allocation.
  const profile = STRATEGY_PROFILES[ctx.mode] ?? STRATEGY_PROFILES['mppm-trail'];
  const volMap = {};
  for (const sym of ctx.symbols) {
    if (ctx.whitelist.has(sym) && prices.has(sym)) {
      volMap[sym] = estimateVolatility(state.history[sym] ?? []);
    }
  }
  const weights = computeInverseVolWeights(volMap, profile.grossCap, profile.maxSymbolWeight);

  for (const sym of ctx.symbols) {
    if (!ctx.whitelist.has(sym) || !prices.has(sym)) continue;
    const px = prices.get(sym);
    const pos = positions.get(sym) ?? { qty: 0 };
    const signal = computeMomentumSignal(state.history[sym] ?? []);
    const targetWeight = signal > 0 ? (weights[sym] ?? 0) : 0;
    const targetNotional = equity * targetWeight;
    const currentNotional = pos.qty * px;
    const deltaNotional = targetNotional - currentNotional;

    if (Math.abs(deltaNotional) < equity * 0.015) continue;

    state.seq += 1;
    const clientOrderId = formatClientOrderId(ctx.commit8, state.seq);
    let order;
    if (deltaNotional > 0) {
      order = {
        client_order_id: clientOrderId,
        symbol: sym,
        asset_class: 'stock',
        side: 'buy',
        type: 'market',
        notional: deltaNotional.toFixed(2),
        time_in_force: 'day',
      };
    } else {
      const sellQty = Math.min(pos.qty, Math.abs(deltaNotional) / px);
      if (!(sellQty > 0)) continue;
      order = {
        client_order_id: clientOrderId,
        symbol: sym,
        asset_class: 'stock',
        side: 'sell',
        type: 'market',
        qty: sellQty.toFixed(6),
        time_in_force: 'day',
      };
    }

    await submitOrder(ctx, order);
    if (!ctx.dryRun) {
      state.fillsToday += 1;
      state.totalFills += 1;
    }
    saveState(state);
    console.log(`[TRADE] ${order.side} ${sym} id=${clientOrderId} dayRet=${(risk.dayReturn * 100).toFixed(2)}%`);
  }
}

async function main() {
  loadDotEnv(resolve(import.meta.dirname, '..', '.env'));

  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);

  if (process.argv.includes('--preflight') || process.env.PREFLIGHT === '1') {
    await runPreflight(baseUrl, apiKey, process.env.PREDICTED_AGENT_HANDLE?.trim());
    return;
  }

  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be 8 hex chars from your submitted commit SHA');
  }
  const mode = (process.env.STRATEGY_MODE?.trim() || 'mppm-trail');
  if (!STRATEGY_PROFILES[mode]) {
    throw new Error(`Unknown STRATEGY_MODE: ${mode} (expected: ${Object.keys(STRATEGY_PROFILES).join(', ')})`);
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? 'SPY,QQQ,IWM,AAPL,NVDA,MSFT')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  const ctx = {
    baseUrl,
    apiKey,
    commit8,
    mode,
    symbols,
    whitelist: new Set([...DEFAULT_STOCK_WHITELIST].filter((s) => symbols.includes(s))),
    priceFeedUrl: process.env.PRICE_FEED_URL?.trim() || '',
    pollSec: Math.max(15, Number(process.env.POLL_INTERVAL_SEC ?? '60')),
    minTotalFills: Math.max(10, Number(process.env.MIN_TOTAL_FILLS ?? '10')),
    sessionsTotal: Math.max(1, Number(process.env.SESSIONS_TOTAL ?? '3')),
    dryRun: process.env.DRY_RUN !== '0',
    runOnce: process.env.ONCE === '1',
  };

  const state = loadState();
  await syncWhitelist(ctx);
  console.log(`Starting bot mode=${ctx.mode} symbols=${[...ctx.whitelist].join(',')} dryRun=${ctx.dryRun} commit8=${ctx.commit8}`);

  while (true) {
    try {
      await step(ctx, state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (ctx.runOnce) break;
    await new Promise((r) => setTimeout(r, ctx.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
