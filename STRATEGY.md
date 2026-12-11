# Strategy

Score is final BTC times one minus the worst drawdown over a future 72-hour
window (288 fifteen-minute steps), with three paid places. The bot therefore
trades rarely and decisively instead of harvesting small moves through a 0.3%
fee on every fill.

- It sits in BTC until one of ETH, SOL, RAY (all quoted in BTC) closes above
  its prior 48-candle (12-hour) high — a Donchian breakout. Among simultaneous
  breakouts it takes the strongest, at 100% of holdings, one position at a time.
- Exit is only a 4% trailing stop from the highest close since entry or a 5%
  hard stop from the entry reference, followed by an 8-step cooldown. Wide
  exits keep the bot in real trends and out of fee churn.
- If no breakout ever fires, one small 20% round trip late in the window
  satisfies the one-filled-trade eligibility bar at minimal cost.
- Chosen by backtest on the practice window plus block-bootstrapped neutral
  paths: breakout variants kept a fatter right tail and shallower median bleed
  than EMA-trend, RSI mean-reversion, and tighter-stop variants, which paid
  the fee too often. No parameter is fitted to the practice path's schedule.
- Causal and deterministic: decisions use only candles already seen, no
  randomness, no clock, no network.
