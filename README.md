# PropLab — Player Prop Research

A static web app for researching player props: hit rates over the last 5/10/20 games, bar-chart game logs against the line, alt-line hit rates, home/away/head-to-head splits and opponent matchup ranks for NBA, NFL, NHL and MLB.

## Data
`scripts/fetch-data.mjs` builds `site/data.json` from real sources:

| What | Source | Cost |
|---|---|---|
| Upcoming games, rosters, injuries, player game logs (this + last season) | ESPN public site API | Free, no key |
| Prop prices from DraftKings, FanDuel, BetMGM, Caesars, ESPN BET, BetRivers, Fanatics, … | [The Odds API](https://the-odds-api.com) | Free tier: 500 credits/month, key required |
| Prediction-market prices for player props (every strike on the ladder) | [Kalshi](https://kalshi.com) public market-data API | Free, no key |

### Line shopping
For every prop, the app lists each book's line and over/under price side by side:
- **Best line**: the lowest over line and the highest under line across books, with price as the tie-breaker. Kalshi takes part through its strike closest to 50/50.
- **Best price at each line** is bolded.
- **Est. EV**: our probability is the player's last-20 hit rate at that line, pulled toward the market's no-vig price (prior worth 10 games). Only prices with a 20–80% fair probability are ranked, so small samples can't turn long shots into "locks". Sort the list by **Best value (EV)** and tick **Only props with sportsbook / Kalshi prices** to see the best-priced bets across every book.
- Kalshi prices include its taker fee (≈ 7%·p·(1−p) per contract) and are converted to American odds. Kalshi markets with no real two-sided quote, or a spread wider than 12¢, are skipped.

Props with no market anywhere get a **projected** line (the x.5 value the player cleared in ~50% of their last 20 games), tagged `PROJ`. Opponent ranks are computed from the collected game logs. If `data.json` is missing, the app falls back to fictional demo data in `site/data.js`.

### Add sportsbook prices
1. Get a free key at https://the-odds-api.com.
2. Repo **Settings → Secrets and variables → Actions → New repository secret**: `ODDS_API_KEY`.
3. Odds are fetched once a day, capped at 16 credits per run (~480/month). One request returns every book in the region, so adding books costs nothing extra. To change this, set the Actions variables `ODDS_MAX_CREDITS` and `ODDS_REGIONS` (e.g. `us,us2` adds Hard Rock and others at 2× cost), or run the workflow manually with "fetch odds" ticked.

Kalshi needs no setup and refreshes every 3 hours.

### Arbitrage
The **⇄ Arbitrage** view scans every prop for an over at one book plus an under at another that guarantees a profit (margin = 1/(1/d₁ + 1/d₂) − 1 with decimal odds). It shows the stake split for any total, and flags **middles**, where the over line is below the under line so both legs can win, along with how often the player landed in that window over their last 20 games. Arbs need prices from several books, so add `ODDS_API_KEY`. Prices move and books limit arbers, so re-check both legs before betting.

## Betting tools
- **Edge Board:** tonight's props ranked by expected value. The projection starts from a recency-weighted average and adjusts for:
  - minutes trend;
  - defense vs. the player's position (guards, forwards and centers; QB/RB/WR/TE; forwards and defense);
  - home/away and rest (back-to-backs);
  - teammates ruled out tonight (only the part of recent form that came from games with them);
  - blowout risk from the spread.

  The probability is 75% this projection (normal or Poisson) and 25% the last-20 hit rate. For a bet's EV it is blended 50/50 with the market's vig-free price at that line, and prices beyond ±400 aren't ranked. All logic is in `site/model.js`.
- **Player page:** projection breakdown, teammates-out table (with/without averages and hit rates), matchup vs. position, minutes trend, rest splits, game script, line movement (opening vs. now per book), line history ("when his line was this high he went over X of N"), and same-game correlated props.
- **My Bets:** track bets with one tap. Closing-line value is recorded each time the app is opened before kick-off, bets settle automatically from ESPN box scores, and stakes are suggested by a quarter-Kelly calculator. Bets are stored in your browser.
- **Watchlist & alerts:** star a prop; the app then shows line moves, new injuries and new edges since your last visit.
- `scripts/fetch-data.mjs` adds tonight's injury report, ESPN's spread and total, rest days and defense vs. position. It keeps opening lines and daily line history in `.cache/history.json`, which is carried between workflow runs.

## Kalshi Latency Study
`scripts/kalshi-latency.mjs` follows every **NBA and NFL** game live: ESPN's play-by-play against **every Kalshi market for that game** (moneyline, spread, totals, quarters and halves, player props, specials). It finds each game's markets from its Kalshi moneyline event, so it never scans all of Kalshi.

**Game tracker.** For each game, every market's pre-game and final price, low–high range, contracts traded and number of moves, plus how fast each market type starts repricing and gets 50% repriced after key plays (scores, and NFL turnovers). It also records the home team's win probability through the game. Kalshi is polled by market type within its public rate limit of about 4 requests a second: moneyline, spread, total and the headline prop every few seconds, other markets in rotation. Each type's refresh interval is reported, and price changes are timed with Kalshi's own update stamp.

**Prop latency.** For every play that settles a player prop (NBA points/rebounds/assists/threes; NFL passing/rushing/receiving yards, receptions, touchdowns), it records:
- **when the play happened** (ESPN's wallclock stamp),
- **when the feed delivered it**,
- **when Kalshi caught up** (YES bid reached 90¢, or Kalshi closed the market),
- **the full price path** for two minutes: total move, time to start / 50% / 90%, price steps, contracts traded, and how much of the move was left when the feed delivered the play,
- **the stale price** Kalshi still showed then, and the profit per contract after fees.

NBA game-line moves after each score are analysed the same way, split by situation.

**Player events.** Every stat change for a player with Kalshi lines is recorded, not just the ones that cross a line, together with the price path of the player's next two lines up. Each game view lists every player with Kalshi lines: live stats against each line, its price now and its change since tip-off.

**Live paper trading (feasibility test).** While games are on, the recorder trades on paper by itself, with no settings to choose. The moment ESPN delivers a play, it asks Kalshi for that market's current price and records a fill at the real ask, capped by the size offered.
- The line the play just settled, held to $1.
- The player's next line up after any stat change, sold at the real bid 30 seconds later.
- The scoring team's moneyline after a score, sold at the real bid 30 seconds later.

Each trade is 10 contracts, never above 90¢, after Kalshi's fee. Results (profit and loss, win rate, feed delay, price-lookup time, every trade) are published with the live snapshot and saved with each night's recording. Defaults can be changed with `PAPER_QTY`, `PAPER_MAX` and `PAPER_HOLD`, or turned off with `PAPER=0`. No orders are ever sent.

**What-if replay.** The tab replays the recorded top of the order book (best bid, ask and size from −10s to +2 min around each play) as paper trades. It never places orders.
- *Settled props*: buy the line a play just settled, hold to $1.
- *Player events*: after a stat change, buy the player's next line up and sell after the hold.
- *Game line*: after a score, buy the scoring team and sell after the hold.

You set your feed delay (the recorded ESPN delay, or a hypothetical faster feed), order delay, max price, contracts and hold time. Fills use the recorded best price and size and include Kalshi's taker fee. Queue position, market impact and stat corrections are not modelled, so results are a best case.

`.github/workflows/kalshi-latency.yml` runs at about 11:45am, 5:15pm and 11pm ET. Each run follows whatever games are live or start within 4 hours. While games are on, it pushes a snapshot to the `live-data` branch every 3 minutes, which the app's **Kalshi Latency Study** tab reads for live games. At the end it commits the full recording to `site/latency/`. It only reads data and never places orders.

Run it yourself (the NBA's own CDN feed only works from a home connection):
```sh
LEAGUES=nba,nfl node scripts/kalshi-latency.mjs
FEED=nba LEAGUES=nba node scripts/kalshi-latency.mjs
```

## Crypto Bot
`scripts/crypto-bot.mjs` paper-trades Kalshi's Bitcoin and Ethereum markets (hourly above/below, hourly ranges, 15-minute up/down). It never places orders.
- **Prices:** the median of Coinbase, Kraken and Bitstamp, a stand-in for the CF Benchmarks index Kalshi settles on.
- **Odds:** every market gets a probability from a lognormal model, adjusted for Kalshi's 60-second settlement average.
- **Two strategies, tracked separately:**
  - *Latency* uses the volatility Kalshi's own prices imply (learned while the price is calm), so it only finds an edge when BTC/ETH has just moved and Kalshi hasn't caught up.
  - *Model* uses our own volatility estimate (median absolute deviation of 1-minute returns).
- **Trading rules:** each strategy buys YES or NO when its probability beats Kalshi's price by 4¢+ after fees. 10 contracts, capped by the size offered; up to 5 positions per event; no new entries in the last 2 minutes. Positions are held to Kalshi's actual result.
- **Also measured:**
  - how fast Kalshi's at-the-money price catches up after sharp moves (≥ 15 bps in 10 seconds);
  - accuracy (Brier score) of the model against Kalshi's own odds 5 minutes before each close.

`.github/workflows/crypto-bot.yml` runs it for about 5h40m every 6 hours. While running it pushes a snapshot to the `live-crypto` branch every 2 minutes, which the app's **Crypto Bot** tab shows next to live Coinbase prices. Each session is committed to `site/crypto/`. Settings: `EDGE`, `QTY`, `MAX_PER_EVENT`, `JUMP_BPS`, `ASSETS`.

## HMM Regime Bot
**PAPER TRADING ONLY: no broker connection, no real orders, no real returns.** `scripts/hmm-bot.mjs` (crypto) and `scripts/hmm-stocks.mjs` (stocks) use a 4-state **hidden Markov model** to sort the market into one of four regimes:

| Regime | What the bot does |
|---|---|
| **TREND UP** | Looks for longs: enters when the regime is confirmed and price is above its 20-bar EMA. |
| **TREND DOWN** | Looks for shorts (crypto only): enters when the regime is confirmed and price is below its 20-bar EMA. For stocks it means stay in cash. |
| **CHOP** | Sideways market: no new entries, and any open trade is closed. |
| **SQUEEZE** | Volatility compression: arms a breakout trade. If price closes beyond the prior 20-bar high or low within 5 bars, it enters in that direction. |

- **Model:** a Gaussian HMM with diagonal covariances, fitted by Baum–Welch with k-means++ starts and several restarts (`scripts/hmm/hmm.mjs`). It reads five features: 20-bar momentum, 5-bar momentum, efficiency ratio, Bollinger bandwidth against its 120-bar median, and volatility against its 120-bar median. Hidden states are named by matching their mean features to the regimes.
- **80% confidence gate:** a regime can open or close a trade only when its *filtered* probability is ≥ 80%. Filtered probability uses only data up to the current bar.

### Risk rules (enforced in code, `scripts/hmm/bot.mjs`)
| Rule | What it does | Default |
|---|---|---|
| **SIZER** | Risk per trade = min(Half-Kelly, **1%** of equity). Notional = equity × risk ÷ (stop distance + fees + slippage + stop gap). Each ticker is also capped at its equal share of equity. Half-Kelly is f* ÷ 2, where f* = p − (1 − p)/b, from the setup's last 100 closed trades, shrunk toward break-even. A setup with no proven edge gets size 0 and is tracked as a *shadow* trade. | 1% |
| **GUARD** | **Daily loss shutdown:** no new entries once equity falls 3% in a day. **Kill switch:** manual, or automatic at a 20% drawdown from peak; it closes everything at the next open and blocks all entries. Entries with a missing stop or ATR are rejected. | 3% / 20% |
| **CHIEF** | **Market monitor:** a drop of ≥ 2.5% in one bar (SPY for stocks, the coin itself for crypto) vetoes new entries for 3 bars. | −2.5% |
| **Costs** | Fees plus adverse slippage on every fill. Stop fills pay an extra gap, and a stop that gaps through fills at the open, so a stop never guarantees the planned loss. | 10 / 5 / 25 bps (crypto); 2 / 5 / 25 bps (stocks) |
| **Positions** | At most one position per ticker. | |

Every entry signal is logged as **ACCEPTED**, **SKIPPED** (no edge yet) or **VETOED** (with the rule that blocked it), and every exit is logged too. Fills happen at the next bar's open, and the HMM is refit every 50 bars on the last 750. A test checks that a shorter history gives identical readings and trades.

```sh
node scripts/hmm-bot.mjs                                   # crypto: current regime + next action, BTC-USD daily (Coinbase)
node scripts/hmm-bot.mjs --mode backtest --out report.json # walk-forward backtest with signal / veto counts
node scripts/hmm-bot.mjs --csv prices.csv --no-short       # any market: time,open,high,low,close
node scripts/hmm-bot.mjs --synthetic --mode backtest       # offline demo on a simulated market
#   rule settings: --max-risk 0.01  --daily-loss 0.03  --macro-drop 0.025  --threshold 0.8
```

### Paper stock account
`scripts/hmm-stocks.mjs` runs a forward **paper** account on **SPY, QQQ, IWM, AAPL, MSFT, NVDA, AMZN, GOOGL, META and TSLA** (change with `--tickers`), using daily prices from Yahoo Finance. It's long-only, with one position per ticker.

```sh
node scripts/hmm-stocks.mjs                    # first run opens a $10,000 paper account (--balance), then run it daily
node scripts/hmm-stocks.mjs --kill             # emergency kill switch: flatten at the next open, stop trading
node scripts/hmm-stocks.mjs --csv-dir data/    # offline: data/SPY.csv, data/QQQ.csv, ...
```
- **When it trades:** the account trades only on days after it was created. Earlier history trains the HMM and builds each setup's Half-Kelly record.
- **Each run prints:** paper equity, open positions with their stops, what happens at the next open, and today's alerts and vetoes. It also prints a full-history backtest of the same rules, labelled SIMULATED.
- **Files in `paper/`** (not committed):
  - `account.json` (start date, balance, kill switch)
  - `ledger.jsonl` (every new decision and alert, appended each run)
  - `report.json`

Run it once a day after the US close, around 4:30pm ET.

> Simulated results are not live results. Paper fills ignore queue position, partial fills and real liquidity. Nothing here is financial advice.

## 12 Desk Lab (paper-trading research desk)
`desk/` is a separate, local **Python/Streamlit** app built from the guide's five rules: **COPY WATCHER, HOLDER WATCH, SIZER, GUARD, CHIEF**. Twelve deterministic research roles screen crypto wallet-activity alerts, and the paper trades start from a $64 virtual balance.
- **Paper only:** no exchange, wallet or order code. Every result is SIMULATED.
- **Includes:** a labelled synthetic demo dataset, a rejected-versus-approved walk-through, a BTC crash alarm that needs operator acknowledgement, a kill switch, a decision trace for every candidate, a copy-everything baseline, and CSV/JSON exports.
- **Docs and screenshot:** setup, rules and tests are in [`desk/README.md`](desk/README.md); a screenshot is in `desk/docs/dashboard.png`.

```sh
cd desk && pip install -r requirements.txt && python -m pytest -q && streamlit run app.py
```

## Deploy
`.github/workflows/pages.yml` fetches fresh data every 3 hours (and on every push to `main`) and publishes `site/` to GitHub Pages.
One-time setup: **Settings → Pages → Build and deployment → Source: GitHub Actions**.

## Run locally
```sh
node --test                        # parser tests
node scripts/fetch-data.mjs        # writes site/data.json (Node 22+)
cd site && python3 -m http.server  # open http://localhost:8000
```
