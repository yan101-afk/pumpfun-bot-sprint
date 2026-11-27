// Surge Rider: a paper-trading bot for the Pump.fun Bot Sprint on make.fun.
// Ranked on net PnL over a fresh 6-hour replay of pump.fun chain data, with a bar of
// beating holding cash and a guardrail of a round trip of at least 0.01 SOL on each of
// at least 20 coins, plus a 50% maximum drawdown.
//
// The bot watches every coin from its CreateEvent. It buys only young launches whose
// opening tape already shows real momentum: the price has risen a little from creation
// (a launch nobody wants never gets bought), a few distinct outside buyers have joined,
// the creator has not sold, net flow over the last few slots is not negative, and the
// curve holds a sensible amount of real SOL. It never chases a launch that has already
// run away, and it never buys a bundle of many wallets waiting to dump.
//
// A ride is small (0.05 SOL) and short-lived: half comes off at +6%, the rest rides to
// +12% or a breakeven stop, losers are cut at -15%, a trailing stop guards runners once
// they are up 5%, and nothing is held past 12 slots. One extra tranche is allowed when
// the price climbs a further 10% on positive flow. The creator selling while a ride is
// open ends the ride at once.
//
// A pace keeper watches the distinct-coin count against block time: if the bot's own
// filled coins lag the pace needed to clear 20 coins over the window, it opens tiny
// 0.012 SOL probe round trips on liquid curves and sells them as soon as the buy lands,
// so the guardrail is met even on a quiet tape.
//
// Deterministic by construction: the only inputs are the hello message and the batches
// the harness sends, in slot order. No clock, no randomness, no network, no file reads.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may first be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total. */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Extra buys after the first, each on a later batch, while the coin keeps climbing. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add. */
  addLamports: number;
  /** An add needs the recent net flow at least this. */
  addMinFlowLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: many wallets at once is a bundle. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps (10000 = flat): window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** The recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** First take-profit: sell tp1PartBps of the position once it is worth tp1Bps over its cost. */
  tp1Bps: number;
  tp1PartBps: number;
  /** After the first take-profit, the rest stops out at this much under its cost (bps; 0 = breakeven). */
  slAfterTp1Bps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the recent net flow falls below minus this many lamports. */
  exitFlowLamports: number;
  /** Guardrail pacing: distinct coins to reach over paceSecs of block time. */
  targetCoins: number;
  paceSecs: number;
  /** Probe round-trip size (lamports) used when the coin pace lags. */
  probeLamports: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 1,
  maxAge: 3,
  stakeLamports: 50_000_000,
  minBuyLamports: 10_000_000,
  maxAdds: 1,
  addStepBps: 1000,
  addDelay: 2,
  addLamports: 50_000_000,
  addMinFlowLamports: 0,
  minRealSol: 300_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 0,
  maxDevBuy: 2_500_000_000,
  minTrades: 2,
  minBuyers: 3,
  maxBuyers: 3,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 10_000,
  maxRunupBps: 12_500,
  flowWindow: 10,
  minFlowLamports: 0,
  minRecentBuyers: 1,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 600,
  tp1PartBps: 5_000,
  slAfterTp1Bps: 0,
  tpBps: 1_200,
  slBps: 1_500,
  trailArmBps: 500,
  trailBps: 400,
  maxHold: 12,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  exitFlowLamports: 1_000_000_000_000,
  targetCoins: 25,
  paceSecs: 21_600,
  probeLamports: 12_000_000,
  maxProbes: 1,
  maxExposureSol: 2,
};

/** One trade on a coin's tape, kept for the recent-flow window. */
interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

/** Everything remembered about one coin's launch tape. */
interface Tape {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the price run-up is measured against them. */
  baseVq: bigint;
  baseVt: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  worstSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  /** Decision price (vq/vt as a pair) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

/** One open ride: a position plus what its exits need to remember. */
interface Ride {
  openedSlot: number;
  feesPaid: bigint;
  peakValue: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** Curve fees on a sale: protocol 95 bps + creator 30 bps. */
const SELL_FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const quote = (tokens * vq) / (vt + tokens);
  return quote - (quote * SELL_FEE_BPS + BPS - 1n) / BPS;
}

/** Price now over the create price, in bps (10000 = flat). */
function runupBps(vq: bigint, vt: bigint, baseVq: bigint, baseVt: bigint): bigint {
  if (baseVq === 0n || baseVt === 0n || vt === 0n) return 0n;
  return (vq * baseVt * BPS) / (vt * baseVq);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const tapes = new Map<Pubkey, Tape>();
  const rides = new Map<Pubkey, Ride>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled coins, for the pace keeper. */
  const tradedCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let latestBlockTime = 0;

  /** Fold this batch's chain events into the per-coin tapes. */
  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapes.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          baseVq: BigInt(e.virtual_quote_reserves),
          baseVt: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          worstSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const t = tapes.get(e.mint);
        if (t === undefined) continue;
        const sol = BigInt(e.sol_amount);
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        t.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === t.creator;
        if (e.is_buy) {
          t.bought += sol;
          if (isDev && e.slot === t.createSlot) t.devBuy += sol;
          else if (!isDev) t.buyers.add(e.user);
        } else if (isDev) {
          t.devSold = true;
        } else {
          t.soldByOthers += sol;
          const reserveBefore = BigInt(e.real_quote_reserves) + sol;
          if (reserveBefore > 0n) {
            const bps = (sol * BPS) / reserveBefore;
            if (bps > t.worstSellBps) t.worstSellBps = bps;
          }
        }
      } else {
        const t = tapes.get(e.mint);
        if (t !== undefined) {
          t.complete = true;
          t.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold, and distinct buyers, over the last flowWindow slots. */
  function recentFlow(t: Tape, slot: number): { net: bigint; buyers: number } {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < t.recent.length && t.recent[drop]!.slot <= from) drop++;
    if (drop > 0) t.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const tick of t.recent) {
      if (tick.isBuy) {
        net += tick.sol;
        if (tick.user !== t.creator) buyers.add(tick.user);
      } else net -= tick.sol;
    }
    return { net, buyers: buyers.size };
  }

  function pendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function pendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  /** The launch filter: a young launch with real momentum, not a bundle waiting to dump. */
  function isCleanLaunch(
    t: Tape,
    curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint; real_quote_reserves: bigint },
    slot: number,
  ): boolean {
    const rq = curve.real_quote_reserves;
    if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) return false;
    if (t.devBuy < BigInt(P.minDevBuy) || t.devBuy > BigInt(P.maxDevBuy)) return false;
    if (t.trades < P.minTrades) return false;
    if (t.buyers.size < P.minBuyers || t.buyers.size > P.maxBuyers) return false;
    if (t.devSold && P.skipDevSold) return false;
    if (t.bought > 0n && t.soldByOthers * BPS > t.bought * BigInt(P.maxSellRatioBps)) return false;
    if (t.worstSellBps > BigInt(P.maxBigSellBps)) return false;
    const runup = runupBps(curve.virtual_quote_reserves, curve.virtual_token_reserves, t.baseVq, t.baseVt);
    if (runup < BigInt(P.minRunupBps) || runup > BigInt(P.maxRunupBps)) return false;
    const fl = recentFlow(t, slot);
    if (fl.net < BigInt(P.minFlowLamports) || fl.buyers < P.minRecentBuyers) return false;
    return true;
  }

  return {
    onBatch(state, batch) {
      ingest(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (e.block_time > latestBlockTime) latestBlockTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // Reconcile fills: harness closes drop rides and probes; own fills open rides.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          rides.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') tradedCoins.add(f.mint);
        const ride = rides.get(f.mint);
        if (f.status !== 'rejected' && ride !== undefined) ride.feesPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && ride === undefined && !probes.has(f.mint)) {
          rides.set(f.mint, {
            openedSlot: f.slot,
            feesPaid: BigInt(f.tx_fee_lamports),
            peakValue: 0n,
            devSoldAtOpen: tapes.get(f.mint)?.devSold ?? false,
            tookTp1: false,
          });
        }
      }
      for (const mint of [...probes]) if (!state.positions.has(mint) && !pendingBuy(state, mint)) probes.delete(mint);
      for (const mint of [...rides.keys()]) {
        if (!state.positions.has(mint) && !pendingBuy(state, mint)) rides.delete(mint);
      }

      // Exits first: every open ride is checked against its ladder and stops.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (probes.has(mint)) continue;
        if (pendingSell(state, mint)) continue;
        const t = tapes.get(mint);
        let ride = rides.get(mint);
        if (ride === undefined) {
          ride = { openedSlot: state.slot, feesPaid: tx, peakValue: 0n, devSoldAtOpen: t?.devSold ?? false, tookTp1: false };
          rides.set(mint, ride);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + ride.feesPaid;
        if (value > ride.peakValue) ride.peakValue = value;
        if (basis <= 0n) continue;
        // Partial take-profit: sell half at +tp1Bps, then let the rest ride to breakeven at worst.
        if (!ride.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
          const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            ride.tookTp1 = true;
            ride.peakValue = 0n;
            if (t !== undefined) t.done = true;
            continue;
          }
        }
        let exit = false;
        if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
        const stop = ride.tookTp1 ? BigInt(P.slAfterTp1Bps) : BigInt(P.slBps);
        if (value * BPS <= basis * (BPS - stop)) exit = true;
        if (ride.peakValue * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= ride.peakValue * (BPS - BigInt(P.trailBps))) exit = true;
        if (state.slot - ride.openedSlot >= P.maxHold) exit = true;
        if (t !== undefined) {
          if (P.exitOnDevSell && t.devSold && !ride.devSoldAtOpen) exit = true;
          if (state.slot - t.lastTradeSlot >= P.staleSlots) exit = true;
          if (recentFlow(t, state.slot).net < -BigInt(P.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (t !== undefined) t.done = true;
      }

      // Probes: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingBuy(state, mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingSell(state, mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and adds.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      let exposure = 0n;
      for (const pos of state.positions.values()) exposure += pos.cost_lamports;
      const maxExposure = BigInt(Math.floor(P.maxExposureSol * 1e9));
      for (const t of tapes.values()) {
        if (orders.length >= cap) break;
        if (t.done || t.complete) continue;
        const age = state.slot - t.createSlot;
        const isAdd = t.buysSent > 0;
        if (!isAdd && age > P.maxAge) {
          t.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        const curve = state.curves.get(t.mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingBuy(state, t.mint) || probes.has(t.mint)) continue;
        if (isAdd) {
          if (t.buysSent > P.maxAdds) continue;
          if (!state.positions.has(t.mint) || rides.get(t.mint) === undefined) continue;
          if (state.slot - t.lastBuySlot < P.addDelay) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          if (vq * t.lastBuyVt * BPS < t.lastBuyVq * vt * BigInt(10_000 + P.addStepBps)) continue;
          if (recentFlow(t, state.slot).net < BigInt(P.addMinFlowLamports)) continue;
          const maxAdd = state.maxBuyLamports(t.mint);
          const want = BigInt(P.addLamports);
          const amount = want < maxAdd ? want : maxAdd;
          if (amount < BigInt(P.minBuyLamports) || free < amount + tx) continue;
          orders.push({ side: 'buy', mint: t.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          exposure += amount;
          t.buysSent += 1;
          t.spentSent += amount;
          t.lastBuyVq = vq;
          t.lastBuyVt = vt;
          t.lastBuySlot = state.slot;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) continue;
        if (!isCleanLaunch(t, curve, state.slot)) continue;
        const room = BigInt(P.stakeLamports) - t.spentSent;
        if (room < BigInt(P.minBuyLamports)) continue;
        const maxBuy = state.maxBuyLamports(t.mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < BigInt(P.minBuyLamports)) continue;
        if (exposure + amount > maxExposure) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: t.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        exposure += amount;
        t.buysSent += 1;
        t.spentSent += amount;
        t.lastBuyVq = curve.virtual_quote_reserves;
        t.lastBuyVt = curve.virtual_token_reserves;
        t.lastBuySlot = state.slot;
        open += 1;
      }

      // Pace keeper: open a probe when the distinct-coin count lags its time pace.
      if (probes.size < P.maxProbes && open < state.hello.caps.max_open_positions && firstBlockTime !== null) {
        const pace = Math.min(1, (latestBlockTime - firstBlockTime) / P.paceSecs);
        const needCoins = tradedCoins.size < Math.ceil(P.targetCoins * pace);
        if (needCoins) {
          const minRq = (BigInt(P.probeLamports) * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          for (const t of tapes.values()) {
            if (orders.length >= cap || probes.size >= P.maxProbes) break;
            if (t.done || t.complete || rides.has(t.mint) || probes.has(t.mint) || pendingBuy(state, t.mint) || state.positions.has(t.mint)) continue;
            if (tradedCoins.has(t.mint)) continue;
            const curve = state.curves.get(t.mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < (minRq * 3n) / 2n) continue;
            if (free < BigInt(P.probeLamports) + 2n * tx) break;
            orders.push({ side: 'buy', mint: t.mint, quote_lamports: BigInt(P.probeLamports), max_slippage_bps: P.buySlippageBps });
            probes.set(t.mint, false);
            free -= BigInt(P.probeLamports) + tx;
            open += 1;
          }
        }
      }
      return orders;
    },
  };
}
