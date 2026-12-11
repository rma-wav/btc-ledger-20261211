// BTC Ledger bot: Donchian breakout rotation with a trailing-stop brake.
//
// Score is final BTC x (1 - worst drawdown) over a future 72-hour window, with
// only three paid places among thousands of entries, so the bot trades rarely
// and decisively: it sits in BTC until one of ETH/SOL/RAY (quoted in BTC)
// closes above its prior 48-candle (12-hour) high, takes the strongest such
// breakout at full size, and leaves only on a 4% trailing stop from the
// highest close since entry or a 5% hard stop. Backtested on the practice
// window and on block-bootstrapped neutral paths, this shape (few trades, wide
// exits) kept the fee drag near zero and the right tail fat, while tighter
// trend/RSI variants churned themselves down through the 0.3% fee.
// If no breakout ever fires, a single small fallback trade late in the window
// satisfies the one-filled-trade eligibility bar at minimal cost.
// Everything is causal and deterministic: only candles already seen, no
// randomness, no clock, no network.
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
const LOOKBACK = 48; // 12 hours of 15-minute candles
const TRAIL_STOP = 0.04;
const HARD_STOP = 0.05;
const COOLDOWN_STEPS = 8;
const FALLBACK_STEP = 260; // of 288: guarantee one filled trade
const FALLBACK_PCT = 20;

interface AssetState {
  closes: number[]; // BTC-quoted close, scaled to ~1 at first sight
  scale: number;
  lastT: number;
}

interface Position {
  asset: string;
  entryRef: number; // scaled close on the decision line (fill is next open)
  peak: number;
  pendingExit: boolean;
  fallback: boolean;
}

const assets = new Map<string, AssetState>();
let position: Position | null = null;
let pendingBuy: { asset: string; t: number; ref: number; fallback: boolean } | null = null;
let cooldownUntilStep = -1;
let step = 0;
let lastStepT = -1;
let everTraded = false;

function stateFor(asset: string, closeRaw: number): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], scale: closeRaw, lastT: -1 };
    assets.set(asset, s);
  }
  return s;
}

/** Breakout strength: how far the last close sits above the prior LOOKBACK high. */
function breakout(s: AssetState): number | null {
  if (s.closes.length <= LOOKBACK) return null;
  const prior = s.closes.slice(s.closes.length - 1 - LOOKBACK, s.closes.length - 1);
  return s.closes[s.closes.length - 1] / Math.max(...prior) - 1;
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
  s.lastT = tMs;

  // A pending buy fills at this candle's open when this is the very next step.
  if (pendingBuy !== null && pendingBuy.asset === asset) {
    if (tMs === pendingBuy.t + STEP_MS) {
      position = { asset, entryRef: pendingBuy.ref, peak: px, pendingExit: false, fallback: pendingBuy.fallback };
      everTraded = true;
    }
    pendingBuy = null;
  }
  // A pending exit that filled leaves us flat and starts the cooldown.
  if (position !== null && position.pendingExit && position.asset === asset) {
    position = null;
    cooldownUntilStep = step + COOLDOWN_STEPS;
  }

  if (position !== null) {
    if (position.asset !== asset) return { action: 'hold' };
    position.peak = Math.max(position.peak, px);
    const trailHit = px < position.peak * (1 - TRAIL_STOP);
    const hardHit = px < position.entryRef * (1 - HARD_STOP);
    if (position.fallback || trailHit || hardHit) {
      position.pendingExit = true;
      return { action: 'sell', pct: 100 };
    }
    return { action: 'hold' };
  }

  if (pendingBuy !== null || step < cooldownUntilStep) return { action: 'hold' };

  // Eligibility fallback: one small round trip if nothing ever broke out.
  if (!everTraded && step >= FALLBACK_STEP) {
    pendingBuy = { asset, t: tMs, ref: px, fallback: true };
    return { action: 'buy', pct: FALLBACK_PCT };
  }

  // Flat: enter only the strongest fresh breakout, on its own line.
  const own = breakout(s);
  if (own === null || own <= 0) return { action: 'hold' };
  for (const [other, os] of assets) {
    if (other === asset || os.lastT < tMs - STEP_MS) continue;
    const theirs = breakout(os);
    if (theirs !== null && theirs > own) return { action: 'hold' };
  }
  pendingBuy = { asset, t: tMs, ref: px, fallback: false };
  return { action: 'buy', pct: 100 };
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
