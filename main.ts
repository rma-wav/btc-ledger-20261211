// BTC Ledger bot: causal trend rotation with a drawdown brake.
//
// Score is final BTC x (1 - worst drawdown), so capital preservation comes
// first: the bot sits in BTC unless one of ETH/SOL/RAY is clearly trending up
// against BTC, holds at most one asset at a time, and leaves on trend break,
// trailing stop, or hard stop. Decisions use only candles already seen; the
// bot is deterministic (no randomness, no clock, no network).
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin,
// exactly one JSON decision per line on stdout, in lockstep.
//   In:  {"asset":"ETH","t":<ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//        prices are pBTC per whole unit as decimal strings.
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//        N a whole number 20..100, percent of total holdings.
// An order decided on an asset's line fills at the open of that asset's next
// candle (t + 15 minutes); if the next line is later, the order was rejected.

const STEP_MS = 15 * 60_000;

// Signal parameters (15-minute steps): fast/slow EMA spans, momentum lookback.
const EMA_FAST = 8; // 2 hours
const EMA_SLOW = 32; // 8 hours
const MOM_STEPS = 16; // 4 hours
const WARMUP = EMA_SLOW; // candles before any entry is allowed

// Entry needs the fast EMA above the slow EMA by ENTRY_GAP and momentum above
// ENTRY_MOM; size grows with the combined strength.
const ENTRY_GAP = 0.0035;
const ENTRY_MOM = 0.004;

// Exit rules: trailing stop from the highest close since entry, hard stop from
// the entry reference price, and a cooldown after every exit.
const TRAIL_STOP = 0.012;
const HARD_STOP = 0.02;
const COOLDOWN_STEPS = 4;

interface AssetState {
  closes: number[]; // BTC-quoted close, scaled to ~1 at first sight
  scale: number; // divisor that maps raw pBTC price to the scaled series
  emaFast: number;
  emaSlow: number;
  lastT: number;
  cooldownUntilStep: number;
}

interface Position {
  asset: string;
  entryRef: number; // scaled close on the decision line (fill is next open)
  peak: number; // highest scaled close seen since entry
  pendingExit: boolean; // sell decided, waiting for the fill line
}

const assets = new Map<string, AssetState>();
let position: Position | null = null;
let pendingBuy: { asset: string; t: number; ref: number } | null = null;
let step = 0; // counts distinct candle timestamps seen
let lastStepT = -1;

function stateFor(asset: string, closeRaw: number): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = {
      closes: [],
      scale: closeRaw,
      emaFast: 1,
      emaSlow: 1,
      lastT: -1,
      cooldownUntilStep: -1,
    };
    assets.set(asset, s);
  }
  return s;
}

function ema(prev: number, value: number, span: number): number {
  const k = 2 / (span + 1);
  return prev + k * (value - prev);
}

/** Combined trend strength for an asset, or null while it is still warming up. */
function strength(s: AssetState): number | null {
  if (s.closes.length < WARMUP) return null;
  const gap = s.emaFast / s.emaSlow - 1;
  const past = s.closes[s.closes.length - 1 - MOM_STEPS];
  const mom = s.closes[s.closes.length - 1] / past - 1;
  if (gap < ENTRY_GAP || mom < ENTRY_MOM) return null;
  return gap + 0.5 * mom;
}

function sizeFor(str: number): number {
  if (str > 0.02) return 80;
  if (str > 0.01) return 60;
  return 40;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return { action: 'hold' };
  }
  if (c === null || typeof c !== 'object') return { action: 'hold' };
  const { asset, t, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(close)) {
    return { action: 'hold' };
  }
  const tMs = t as number;
  if (tMs !== lastStepT) {
    lastStepT = tMs;
    step += 1;
  }
  const closeRaw = Number(close);
  const s = stateFor(asset, closeRaw);
  const px = closeRaw / s.scale;
  s.closes.push(px);
  if (s.closes.length > 512) s.closes.shift();
  s.emaFast = ema(s.emaFast, px, EMA_FAST);
  s.emaSlow = ema(s.emaSlow, px, EMA_SLOW);
  s.lastT = tMs;

  // A pending buy fills at this candle's open when this is the very next step.
  if (pendingBuy !== null && pendingBuy.asset === asset) {
    if (tMs === pendingBuy.t + STEP_MS) {
      position = { asset, entryRef: pendingBuy.ref, peak: px, pendingExit: false };
    }
    pendingBuy = null;
  }
  // A pending exit that filled leaves us flat.
  if (position !== null && position.pendingExit && position.asset === asset) {
    position = null;
    s.cooldownUntilStep = step + COOLDOWN_STEPS;
  }

  if (position !== null) {
    if (position.asset !== asset) return { action: 'hold' };
    position.peak = Math.max(position.peak, px);
    const trendBroken = s.emaFast < s.emaSlow;
    const trailHit = px < position.peak * (1 - TRAIL_STOP);
    const hardHit = px < position.entryRef * (1 - HARD_STOP);
    if (trendBroken || trailHit || hardHit) {
      position.pendingExit = true;
      return { action: 'sell', pct: 100 };
    }
    return { action: 'hold' };
  }

  if (pendingBuy !== null) return { action: 'hold' };
  if (step < s.cooldownUntilStep) return { action: 'hold' };

  // Flat: enter only the strongest qualifying asset, and only on its own line.
  const own = strength(s);
  if (own === null) return { action: 'hold' };
  for (const [other, os] of assets) {
    if (other === asset) continue;
    if (os.lastT < tMs - STEP_MS) continue; // stale view, ignore
    const theirs = strength(os);
    if (theirs !== null && theirs > own) return { action: 'hold' };
  }
  pendingBuy = { asset, t: tMs, ref: px };
  return { action: 'buy', pct: sizeFor(own) };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
