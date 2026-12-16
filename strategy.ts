// Harborlight: a harbour-light scalper for the pump.fun 6-hour paper sprint.
//
// Ranking here is plain net PnL over a forward 6h window, and a prize needs
// PnL above zero after every fee, so the design goal is many small, quick,
// positive-expectancy round trips rather than one heroic hold. Fresh
// bonding curves usually pop on their first wave of buyers and then bleed
// back toward launch price; Harborlight only steps in once that first wave
// is visible on the tape, stakes a capped amount sized by signal strength,
// and leaves on the first of take-profit, stop-loss, trailing give-back,
// dead-money stall, time limit, or the creator dumping.
//
// Two lessons from earlier pump sprints are baked in. First, the window is
// a regime lottery, so position size is damped by the clock: at each hour
// boundary the realised PnL of the hour just ended is locked in, and a
// profitable hour shrinks the next hour's stakes and raises the entry bar
// (profit-lock), while a losing hour shrinks stakes and pauses entries
// briefly (damping). Second, a hard global brake stops regular entries
// after a deep realised loss, and stakes shrink again once a solid profit
// is banked, so the bot cannot hand a winning window back at the end.
//
// Guardrail: the template wants at least 20 distinct mints with a round
// trip whose buy is at least 0.01 SOL. Harborlight tracks its completed
// round trips against elapsed block time and, only when it falls behind
// pace, fires minimum-size probe round trips on liquid curves (buy, then
// sell as soon as the fill lands). Each probe costs roughly the 1.25%
// curve fee twice plus two transaction fees on 0.01 SOL — cheap insurance
// that normally never triggers if regular entries are flowing.
//
// Everything is deterministic: decisions depend only on the batch stream,
// iteration follows insertion order, and there is no clock, randomness,
// network, or file access. Two graded runs therefore agree byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const CURVE_FEE_FRACTION = 0.0125; // protocol + creator fallback, both sides
const WINDOW_SECONDS = 6 * 3600;

// ---- entry window and tape quality -------------------------------------
const YOUNGEST_ENTRY_SLOT = 2; // age since create, in slots
const OLDEST_ENTRY_SLOT = 150; // tuned on the dev kit: later entries chase
const MIN_DISTINCT_BUYERS = 1; // non-creator wallets that have bought
const MIN_NET_INFLOW_SOL = 0.1; // buys minus sells on the opening tape
const MIN_RUNUP = 0; // price vs launch price, minus one
const MAX_RUNUP = 0.18; // beyond this the pop is already spent
const MAX_TOP_BUYER_SHARE = 0.8; // one wallet may not dominate buy SOL
const MAX_SELL_RATIO = 0.5; // sell SOL may not exceed this share of buy SOL
const MAX_PULLBACK_FROM_PEAK = 0.25; // tape peak to latest price
const MIN_REAL_RESERVE_SOL = 0.3; // real SOL sitting in the curve
const RECENT_FLOW_SLOTS = 60; // fresh net inflow must still be positive

// ---- sizing -------------------------------------------------------------
const BASE_STAKE_SOL = 0.03; // small: the 1%-of-reserve cap binds anyway
const MAX_STAKE_SOL = 0.06;
const MIN_WORTHWHILE_BUY_SOL = 0.01; // below this, fees eat the trade
const MAX_TOTAL_EXPOSURE_SOL = 0.9; // summed cost of open positions
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10_000; // exits always go through

// ---- exits ---------------------------------------------------------------
const TAKE_PROFIT = 0.14; // bank the pop, do not wait for the moon
const STOP_LOSS = 0.04;
const TRAIL_ARM = 0.05; // trailing exit arms above this gain
const TRAIL_GIVEBACK = 0.12; // ...and fires on this fall from the peak
const MAX_HOLD_SLOTS = 200;
const STALL_SLOTS = 120; // held this long without progress = dead money
const STALL_MIN_GAIN = 0.01;

// ---- hourly profit-lock / damping ---------------------------------------
const LOCK_HOUR_PROFIT_SOL = 0.04; // hour PnL above this locks in
const DAMP_HOUR_LOSS_SOL = -0.025; // hour PnL below this damps down
const LOCK_STAKE_FACTOR = 0.55;
const DAMP_STAKE_FACTOR = 0.5;
const DAMP_PAUSE_SLOTS = 150;
const BANKED_PROFIT_SOL = 0.22; // cumulative profit that triggers defence
const BANKED_STAKE_FACTOR = 0.45;
const HARD_LOSS_BRAKE_SOL = -0.16; // cumulative loss that halts entries
const LATE_ENTRY_CUTOFF_SECONDS = 5.5 * 3600; // no fresh regular entries

// ---- guardrail probes -----------------------------------------------------
const PROBE_TARGET_MINTS = 24; // template floor is 20; keep a margin
const PROBE_SIZE_SOL = 0.01;
const PROBE_MIN_REAL_SOL = 1.5;
const PROBE_MAX_CONCURRENT = 2;
const PROBE_FINAL_PUSH_SECONDS = 5 * 3600;

interface TapePrint {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
}

interface CoinWatch {
  bornSlot: number | null;
  launchPrice: number;
  peakPrice: number;
  lastPrice: number;
  creator: string;
  creatorDumped: boolean;
  prints: TapePrint[];
  attempts: number;
}

interface OpenTrade {
  openedSlot: number;
  stakedSol: number;
  bestCloseSol: number;
  sawFill: boolean;
  isProbe: boolean;
}

export function buildHarborlight(): Bot {
  const watch = new Map<Pubkey, CoinWatch>();
  const open = new Map<Pubkey, OpenTrade>();
  const finishedMints = new Set<Pubkey>();
  const costByMint = new Map<Pubkey, number>();

  let windowStart: number | null = null;
  let latestBlockTime: number | null = null;
  let realisedSol = 0;
  let currentHour = 0;
  let realisedAtHourStart = 0;
  let stakeFactor = 1;
  let buyerBarBonus = 0;
  let entriesPausedUntilSlot = -1;

  function watchOf(mint: Pubkey): CoinWatch {
    let coin = watch.get(mint);
    if (!coin) {
      coin = {
        bornSlot: null,
        launchPrice: 0,
        peakPrice: 0,
        lastPrice: 0,
        creator: '',
        creatorDumped: false,
        prints: [],
        attempts: 0,
      };
      watch.set(mint, coin);
    }
    return coin;
  }

  // What closing a whole position right now would return, net of the curve
  // fee and one transaction fee, using the freshest reserves we have.
  function liquidationValueSol(state: BotState, batch: Batch, mint: Pubkey): number {
    const holding = state.positions.get(mint);
    if (!holding) return 0;
    const curve = state.curves.get(mint);
    if (!curve) return 0;
    const mark = batch.marks.find((m) => m.mint === mint);
    const quoteReserves = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const tokenReserves = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const tokens = Number(holding.token_amount);
    if (tokens <= 0 || tokenReserves <= 0) return 0;
    const gross = (tokens * quoteReserves) / (tokenReserves + tokens) / LAMPORTS_PER_SOL;
    const txFee = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
    return gross * (1 - CURVE_FEE_FRACTION) - txFee;
  }

  // Score the opening tape; returns a stake multiplier when the coin is
  // worth entering, or null when any quality gate fails.
  function entryStrength(coin: CoinWatch, nowSlot: number, realReserveSol: number): number | null {
    if (coin.bornSlot === null || coin.launchPrice <= 0 || coin.creatorDumped) return null;
    const age = nowSlot - coin.bornSlot;
    if (age < YOUNGEST_ENTRY_SLOT || age > OLDEST_ENTRY_SLOT) return null;
    if (realReserveSol < MIN_REAL_RESERVE_SOL) return null;
    if (coin.lastPrice <= 0) return null;
    const runup = coin.lastPrice / coin.launchPrice - 1;
    if (runup < MIN_RUNUP || runup > MAX_RUNUP) return null;
    if (coin.peakPrice > 0 && coin.lastPrice < coin.peakPrice * (1 - MAX_PULLBACK_FROM_PEAK)) return null;

    let buySol = 0;
    let sellSol = 0;
    let recentNet = 0;
    const spendByWallet = new Map<string, number>();
    for (const print of coin.prints) {
      if (print.isBuy) {
        buySol += print.sol;
        if (print.wallet !== coin.creator) {
          spendByWallet.set(print.wallet, (spendByWallet.get(print.wallet) ?? 0) + print.sol);
        }
      } else {
        sellSol += print.sol;
      }
      if (print.slot > nowSlot - RECENT_FLOW_SLOTS) {
        recentNet += print.isBuy ? print.sol : -print.sol;
      }
    }
    if (spendByWallet.size < MIN_DISTINCT_BUYERS + buyerBarBonus) return null;
    const netInflow = buySol - sellSol;
    if (netInflow < MIN_NET_INFLOW_SOL) return null;
    if (buySol <= 0 || sellSol > MAX_SELL_RATIO * buySol) return null;
    if (recentNet <= 0) return null;
    let topSpend = 0;
    for (const spend of spendByWallet.values()) if (spend > topSpend) topSpend = spend;
    if (topSpend > MAX_TOP_BUYER_SHARE * buySol) return null;

    // Stronger, broader demand earns a bigger (still capped) stake.
    const breadth = Math.min(spendByWallet.size, 6) * 0.09;
    const depth = Math.min(netInflow, 2) * 0.16;
    return Math.min(1.7, 0.72 + breadth + depth);
  }

  // Hour-boundary bookkeeping: lock in a good hour, damp a bad one.
  function rollHourIfNeeded(nowSlot: number): void {
    if (windowStart === null || latestBlockTime === null) return;
    const hour = Math.floor((latestBlockTime - windowStart) / 3600);
    if (hour <= currentHour) return;
    const hourPnl = realisedSol - realisedAtHourStart;
    currentHour = hour;
    realisedAtHourStart = realisedSol;
    if (hourPnl > LOCK_HOUR_PROFIT_SOL) {
      stakeFactor = LOCK_STAKE_FACTOR;
      buyerBarBonus = 1;
    } else if (hourPnl < DAMP_HOUR_LOSS_SOL) {
      stakeFactor = DAMP_STAKE_FACTOR;
      buyerBarBonus = 1;
      entriesPausedUntilSlot = nowSlot + DAMP_PAUSE_SLOTS;
    } else {
      stakeFactor = 1;
      buyerBarBonus = 0;
    }
  }

  function effectiveStakeFactor(): number {
    if (realisedSol >= BANKED_PROFIT_SOL) return Math.min(stakeFactor, BANKED_STAKE_FACTOR);
    return stakeFactor;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;
      const touched = new Set<Pubkey>();
      const creatorDumpedNow = new Set<Pubkey>();

      // Realised PnL from our own fills: a sell closes against the cost
      // recorded when its buy filled.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        const quoteSol = Number(fill.quote_lamports) / LAMPORTS_PER_SOL;
        if (fill.side === 'buy') {
          costByMint.set(fill.mint, (costByMint.get(fill.mint) ?? 0) + quoteSol);
        } else {
          const cost = costByMint.get(fill.mint) ?? 0;
          realisedSol += quoteSol - cost;
          costByMint.delete(fill.mint);
          finishedMints.add(fill.mint);
        }
      }

      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (windowStart === null) windowStart = event.block_time;
          if (latestBlockTime === null || event.block_time > latestBlockTime) {
            latestBlockTime = event.block_time;
          }
        }
        if (event.event === 'CreateEvent') {
          const coin = watchOf(event.mint);
          coin.bornSlot = event.slot;
          coin.creator = event.creator;
          coin.launchPrice = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
          coin.peakPrice = coin.launchPrice;
          coin.lastPrice = coin.launchPrice;
        } else if (event.event === 'TradeEvent') {
          const coin = watchOf(event.mint);
          const price = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
          coin.prints.push({
            slot: event.slot,
            isBuy: event.is_buy,
            sol: Number(event.sol_amount) / LAMPORTS_PER_SOL,
            wallet: event.user,
          });
          coin.lastPrice = price;
          if (price > coin.peakPrice) coin.peakPrice = price;
          touched.add(event.mint);
          if (!event.is_buy && event.user === coin.creator && coin.creator !== '') {
            coin.creatorDumped = true;
            creatorDumpedNow.add(event.mint);
          }
        }
      }

      rollHourIfNeeded(nowSlot);

      // Keep tapes bounded: prints older than the entry window are dead
      // weight, and stale unwatched coins can be forgotten entirely.
      for (const mint of touched) {
        const coin = watch.get(mint);
        if (!coin) continue;
        const cutoff = nowSlot - (OLDEST_ENTRY_SLOT + 60);
        let drop = 0;
        while (drop < coin.prints.length && coin.prints[drop]!.slot <= cutoff) drop++;
        if (drop > 0) coin.prints.splice(0, drop);
      }
      if (watch.size > 4000) {
        for (const [mint, coin] of watch) {
          if (open.has(mint)) continue;
          if (coin.bornSlot !== null && nowSlot - coin.bornSlot > OLDEST_ENTRY_SLOT + 600) {
            watch.delete(mint);
          }
        }
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
      const pendingMints = new Set<Pubkey>();
      const pendingSellMints = new Set<Pubkey>();
      for (const pending of state.pending.values()) {
        pendingMints.add(pending.order.mint);
        if (pending.order.side === 'sell') pendingSellMints.add(pending.order.mint);
      }

      // Exits first, always: a position leaving frees a slot and banks PnL.
      for (const [mint, trade] of open) {
        const holding = state.positions.get(mint);
        if (!holding) {
          if (!pendingMints.has(mint)) open.delete(mint);
          continue;
        }
        trade.sawFill = true;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (pendingSellMints.has(mint)) continue;
        if (orders.length >= orderCap) break;

        if (trade.isProbe) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
          continue;
        }
        const value = liquidationValueSol(state, batch, mint);
        const cost = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
        if (value > trade.bestCloseSol) trade.bestCloseSol = value;
        const heldSlots = nowSlot - trade.openedSlot;
        const shouldExit =
          value >= cost * (1 + TAKE_PROFIT) ||
          value <= cost * (1 - STOP_LOSS) ||
          (trade.bestCloseSol >= cost * (1 + TRAIL_ARM) &&
            value < trade.bestCloseSol * (1 - TRAIL_GIVEBACK)) ||
          (heldSlots > STALL_SLOTS && value < cost * (1 + STALL_MIN_GAIN)) ||
          heldSlots > MAX_HOLD_SLOTS ||
          creatorDumpedNow.has(mint);
        if (shouldExit) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }

      const elapsedSeconds =
        windowStart !== null && latestBlockTime !== null ? latestBlockTime - windowStart : 0;
      let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let positionSlotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposureSol = 0;
      for (const trade of open.values()) exposureSol += trade.stakedSol;

      // Regular entries, gated by the hourly regime and the global brakes.
      const entriesAllowed =
        nowSlot >= entriesPausedUntilSlot &&
        realisedSol > HARD_LOSS_BRAKE_SOL &&
        elapsedSeconds < LATE_ENTRY_CUTOFF_SECONDS;
      if (entriesAllowed) {
        const factor = effectiveStakeFactor();
        for (const mint of touched) {
          if (orders.length >= orderCap || positionSlotsLeft <= 0) break;
          if (open.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          const coin = watch.get(mint);
          if (!coin || coin.attempts >= 1) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          const strength = entryStrength(coin, nowSlot, realReserveSol);
          if (strength === null) continue;

          const reserveCapSol = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
          const wantedSol = Math.min(MAX_STAKE_SOL, BASE_STAKE_SOL * strength * factor);
          const amountSol = Math.min(wantedSol, reserveCapSol, freeCashSol - txFeeSol);
          if (amountSol < MIN_WORTHWHILE_BUY_SOL) continue;
          if (exposureSol + amountSol > MAX_TOTAL_EXPOSURE_SOL) continue;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS_PER_SOL)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          open.set(mint, {
            openedSlot: nowSlot,
            stakedSol: amountSol,
            bestCloseSol: 0,
            sawFill: false,
            isProbe: false,
          });
          coin.attempts++;
          freeCashSol -= amountSol + txFeeSol;
          exposureSol += amountSol;
          positionSlotsLeft--;
        }
      }

      // Guardrail probes: only when completed round trips lag the pace the
      // 20-mint floor needs, with a harder push in the final hour.
      const paceTarget = Math.ceil(PROBE_TARGET_MINTS * Math.min(1, elapsedSeconds / WINDOW_SECONDS));
      const behindPace = finishedMints.size < paceTarget;
      const finalPush = elapsedSeconds > PROBE_FINAL_PUSH_SECONDS && finishedMints.size < 22;
      if ((behindPace || finalPush) && elapsedSeconds > 300) {
        let probesOpen = 0;
        for (const trade of open.values()) if (trade.isProbe) probesOpen++;
        for (const mint of touched) {
          if (orders.length >= orderCap || positionSlotsLeft <= 0) break;
          if (probesOpen >= PROBE_MAX_CONCURRENT) break;
          if (open.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          if (finishedMints.has(mint)) continue;
          if (watch.get(mint)?.creatorDumped) continue; // never probe a rug in progress
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (realReserveSol < PROBE_MIN_REAL_SOL) continue;
          if (Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL < PROBE_SIZE_SOL) continue;
          if (freeCashSol < PROBE_SIZE_SOL + 2 * txFeeSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SIZE_SOL * LAMPORTS_PER_SOL)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          open.set(mint, {
            openedSlot: nowSlot,
            stakedSol: PROBE_SIZE_SOL,
            bestCloseSol: 0,
            sawFill: false,
            isProbe: true,
          });
          probesOpen++;
          freeCashSol -= PROBE_SIZE_SOL + txFeeSol;
          positionSlotsLeft--;
        }
      }

      return orders;
    },
  };
}
