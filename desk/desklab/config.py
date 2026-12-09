"""Risk settings for 12 Desk Lab. PAPER TRADING ONLY.

Every number that decides whether a candidate trades lives here and is applied by deterministic
code (desklab/agents.py), never by an AI suggestion.
"""
from dataclasses import dataclass, field, asdict, replace

# Allocation figures described in the original social-media post. Shown in the UI only as
# illustrative toggles; they are aggressive, OFF by default, and even when switched on the
# 1% max-loss rule still caps every position.
POST_ALLOCATIONS = {"Off (recommended)": None, "Post: 5% of equity": 0.05, "Post: 8% of equity": 0.08,
                    "Post: 40% of equity (very aggressive)": 0.40}
POST_MCAP_CAP = 0.03  # the post's "3% of token market cap" figure


@dataclass(frozen=True)
class Settings:
    # account
    starting_balance: float = 64.0          # virtual dollars (illustrative, matches the story's starting figure)
    # COPY WATCHER
    min_trade_size_usd: float = 100.0       # observed wallet buy must be at least this large to raise an alert
    # HOLDER WATCH
    min_token_age_hours: float = 72.0
    min_liquidity_usd: float = 50_000.0
    warn_top10_holder_pct: float = 0.35     # above: WARN (needs human review)
    max_top10_holder_pct: float = 0.50      # above: FAIL
    min_holder_count: int = 200
    max_stale_minutes: float = 15.0         # price older than this at decision time = stale
    momentum_lookback_minutes: int = 60
    momentum_warn_pct: float = 0.05         # falling more than this over the lookback: WARN
    # SIZER
    max_loss_pct: float = 0.01              # a stop-out (incl. fees, slippage, gap buffer) may lose ≤ 1% of equity
    fee_bps: float = 30.0                   # per side
    base_slippage_bps: float = 20.0         # per side, before price impact
    impact_coeff: float = 2.0               # price impact ≈ impact_coeff × size ÷ pool liquidity
    max_slippage_bps: float = 150.0         # estimated entry slippage above this: reject
    max_pct_of_liquidity: float = 0.01      # position ≤ 1% of pool liquidity
    mcap_cap_pct: float = 0.001             # position ≤ 0.1% of token market cap
    use_post_mcap_cap: bool = False         # illustrative: replace the cap with the post's 3%
    post_allocation: float | None = None    # illustrative: the post's 5% / 8% / 40% allocation
    # GUARD
    stop_pct: float = 0.10                  # proposed stop below the entry fill
    gap_buffer_pct: float = 0.05            # adverse gap assumed beyond the stop when sizing
    take_profit_pct: float = 0.20
    max_hold_minutes: int = 360
    entry_latency_minutes: int = 5          # alert → first price the paper broker may fill at
    daily_loss_pct: float = 0.03            # no new positions once today's loss reaches 3%
    max_open_positions: int = 1
    kill_switch: bool = False               # emergency stop: veto everything, close open positions
    # CHIEF
    btc_drop_pct: float = 0.025             # BTC falling ≥ 2.5% ...
    btc_window_minutes: int = 60            # ... within 60 minutes raises the macro alarm
    acknowledged_alarms: tuple = field(default_factory=tuple)  # alarm ids an operator has reviewed
    # baseline for comparison
    baseline_allocation: float = 0.05       # "copy every alert" baseline: 5% of equity per trade, no checks

    def with_(self, **kw):
        return replace(self, **kw)

    def as_dict(self):
        return asdict(self)

    @property
    def effective_mcap_cap(self):
        return POST_MCAP_CAP if self.use_post_mcap_cap else self.mcap_cap_pct
