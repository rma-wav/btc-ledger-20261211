# Strategy

Score is final BTC times one minus the worst drawdown, so the bot's first job is
not to bleed: it sits in BTC unless one asset is clearly trending up against BTC.

- Per asset (ETH, SOL, RAY, all quoted in BTC) it tracks closes and keeps a fast
  and a slow exponential average plus 4-hour momentum.
- It holds at most one asset. Entry needs the fast average above the slow one by
  a clear margin and positive momentum; among qualifying assets it takes the
  strongest. Size scales with signal strength (40/60/80 percent of holdings).
- Exit on trend break (fast average back under the slow one), a trailing stop
  from the highest close since entry, or a hard stop. A short cooldown follows
  every exit so one whipsaw does not chain into the next.
- Everything is causal and deterministic: decisions use only candles already
  seen, no randomness, no fitted schedule.
