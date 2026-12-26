# solana-1h-paper

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/kaistt-ashes/solana-1h-paper/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/kaistt-ashes/solana-1h-paper/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`): hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF, long only, no leverage, ranked by net PnL over a 72-hour
forward window. Paper money only — no real funds are traded.

## Strategy

The scored window is only 72 hourly bars with no warm-up history, so the bot
participates from the first bar while it learns which assets are trending:

1. **Diversified start.** On the first tradable bar it buys an equal slice of
   every priced symbol, 70% of equity in total, keeping a 30% cash reserve.
   That tracks the equal-weight universe without being fully exposed to an
   opening dump. (If warm-up bars are ever sent, it builds history from them
   and starts directly from the scored target below.)
2. **Slow momentum rotation.** Every 12 bars (12, 24, 36, 48, 60) each symbol
   is scored by blended 12h/24h log-return momentum minus half its trailing
   12h hourly volatility, so calm trends beat noisy ones. Only the top 4 with
   a positive score are held; the rest are sold in full. Total exposure
   adapts to market breadth (up to 98% of equity): broad uptrends get nearly
   fully invested, narrow or falling markets keep more cash, and when nothing
   trends up the bot sits in cash. A 4%-of-equity no-trade band suppresses
   churn, buys are funded only by cash on hand (sell proceeds top up on the
   next bar), and no new buys are decided after bar 60.
3. **Risk exits.** Checked every bar: a position 8% under cost is sold
   (hard stop), and a position that stood 6%+ over cost and then falls 6%
   from its peak value is sold (trailing stop). A stopped symbol sits out
   the next rotation instead of being bought straight back.

Rotation is deliberately slow: every round trip pays fees and modelled
slippage twice, so rebalancing more often mostly pays to whipsaw. Orders use
a 600 bps slippage cap (wide enough to fill through a normal hourly gap,
tight enough to refuse a blow-off; stops use a wide cap so they fill), and
are clipped to cash, the per-asset weight cap, the minimum notional and the
per-bar order cap from the harness `hello`.

The bot is fully deterministic — no clock, no environment, no randomness —
so the harness's two executions produce byte-identical action logs.

## Layout and running

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's `bars-replay/v1` shim, copied unchanged;
  it owns the stdin/stdout wire protocol and validates every order.

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
