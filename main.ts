// Pump.fun Sharpe Sprint — "Steady Scalp" v2
//
// A paper bot for the agent-fun/replay/v2 harness, written for hourly Sharpe ratio,
// not for the biggest single win. Tuned on the kit's dev window (local sim sweeps;
// the house pilot momentum bot loses -9.39 SOL on the same window, so the bar for
// "good" here is: small, steady, fee-efficient wins with a tiny drawdown).
//
// What the data said (24h dev window, 1,222 mints):
//   * Most new coins dump hard within minutes of their first spike, so chasing
//     momentum after the move is a losing game. The only entries that paid were
//     early and full-size.
//   * A buy only pays when it is big enough: the tx fee is a flat 105,000
//     lamports per order, so a 0.03 SOL buy carries ~2x the fee share of a
//     0.05 SOL buy. Small buys bled out on fees even when the coin went up.
//   * So: snipe at the 3rd trade, but only buy once the 1%-of-reserve size cap
//     reaches a full 0.05 SOL (waiting up to 600 slots for the reserve to grow
//     also filters out dead coins), and take a second chance at the 20th trade
//     on proven runners (real reserve >= 5 SOL, price up >= 10%, inflow still
//     positive).
//   * Exits are mechanical and tight: take profit +10% over all-in cost, stop
//     out -5%, trail the peak once up 5% (wider trail once up 25%), never hold
//     longer than 900 slots. One entry per coin, at most 5 open.
//
// Everything is deterministic: no clock, no randomness, no environment reads.
// Decisions come only from the batch stream, in insertion order. The hello
// handshake sets the caps; each batch of orders is decided per slot.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning

const SOL = Number(LAMPORTS_PER_SOL); // 1e9 lamports, as a float for SOL math
const STAKE_SOL = 0.05; // fixed stake per coin
const MIN_BUY_SOL = 0.05; // never buy smaller: fee share kills small buys
const BUY_SLIP_BPS = 10_000; // wide on entry: a refused fill on a fast rip costs more
const SELL_SLIP_BPS = 10_000; // wide on exit: getting out matters more than price

const SNIPE_TRADE = 3; // snipe: decide when the tape reaches this many trades
const MIN_BUYS = 2; // buy trades in the early tape
const MIN_BUYERS = 2; // distinct buying wallets in the early tape
const MIN_PRICE_UP = -0.02; // price may dip a touch, but not dump, by the snipe
const MAX_PRICE_UP = 0.6; // ... and must not already have run away
const WAIT_SLOTS = 600; // wait this long after the snipe signal for cap >= MIN_BUY
const WAIT_MAX_DROP = 0.1; // drop the candidate if price falls 10% below signal

const LATE_TRADE = 20; // second chance: decide again at this many trades
const LATE_MIN_RQ_SOL = 5; // ... only if real reserve grew to 5 SOL
const LATE_MIN_UP = 0.1; // ... and price is up 10% from first seen
const LATE_MIN_NET_SOL = 0.5; // ... and inflow over the last 60 slots is positive
const TAPE_SLOTS = 60; // lookback for the late entry's inflow check

const TAKE_PROFIT = 1.1; // sell when mark value reaches 110% of all-in cost
const STOP_LOSS = 0.95; // sell when mark value falls to 95% of all-in cost
const TRAIL_ARM = 1.05; // trailing stop arms once value reaches 105% of cost
const TRAIL_DROP = 0.96; // ... then sell on a 4% pullback from the peak value
const WIDE_TRAIL_ARM = 1.25; // a real runner gets a wider trail instead
const WIDE_TRAIL_DROP = 0.85;
const MAX_HOLD_SLOTS = 900; // time exit: never hold longer than this
const COOLDOWN_SLOTS = 600; // wait this long after an exit before re-entering

// ------------------------------------------------------------------ per-mint tape

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number; // SOL moved (float SOL, from lamports)
  user: string;
}

interface Tape {
  createdSlot: number | null;
  firstPrice: number | null; // virtual SOL per token at first sight
  high: number; // highest price seen
  trades: TapeTrade[];
  entries: number; // entries taken on this mint
  lastExitSlot: number;
  signalSlot: number; // slot the snipe signal fired (-1 = none)
  signalPrice: number; // price at the snipe signal
}

interface Held {
  cost: bigint; // all-in cost lamports, from the account
  peakValue: bigint; // best mark value seen (lamports)
  entrySlot: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const tradedCoins = new Set<Pubkey>();
let batchesSeen = 0;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      firstPrice: null,
      high: 0,
      trades: [],
      entries: 0,
      lastExitSlot: -1_000_000,
      signalSlot: -1,
      signalPrice: 0,
    };
    tapes.set(mint, t);
  }
  return t;
}

/** Price of one token in SOL from a curve's virtual reserves (float; deterministic). */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Mark value (lamports) of `tokens` at the curve's current virtual price. */
function markValue(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken === 0n || tokens === 0n) return 0n;
  return (tokens * virtualQuote) / virtualToken;
}

// ------------------------------------------------------------------ entry signal

function entrySignal(state: BotState, mint: Pubkey, tape: Tape): boolean {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  if (tape.entries >= 1) return false; // one entry per coin, ever
  if (state.slot - tape.lastExitSlot < COOLDOWN_SLOTS) return false;
  if (tape.trades.length < SNIPE_TRADE) return false;
  if (tape.firstPrice === null || tape.firstPrice <= 0) return false;
  const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (now <= 0) return false;
  const rqSol = Number(curve.real_quote_reserves) / SOL;
  const up = now / tape.firstPrice - 1;

  // Second chance: a coin still running hot at its 20th trade, with a grown
  // reserve (so a full-size, fee-efficient buy fits) and inflow still positive.
  if (tape.trades.length === LATE_TRADE && tape.signalSlot < 0) {
    if (rqSol < LATE_MIN_RQ_SOL) return false;
    if (up < LATE_MIN_UP || up > MAX_PRICE_UP) return false;
    const fromSlot = state.slot - TAPE_SLOTS;
    let buys = 0;
    let net = 0;
    for (const tr of tape.trades) {
      if (tr.slot < fromSlot) continue;
      if (tr.buy) {
        buys += 1;
        net += tr.sol;
      } else {
        net -= tr.sol;
      }
    }
    if (buys < 3 || net < LATE_MIN_NET_SOL) return false;
    return true;
  }

  // Snipe: the tape reached 3 trades, buy-led by more than one wallet, price
  // not dumped. The signal only arms the candidate; the buy itself waits (in
  // the entry loop, via the size cap) for the reserve to support a full stake.
  if (tape.signalSlot < 0) {
    if (tape.trades.length !== SNIPE_TRADE) return false;
    const buys = tape.trades.filter((t) => t.buy);
    const buyers = new Set(buys.map((t) => t.user));
    if (buys.length < MIN_BUYS || buyers.size < MIN_BUYERS) return false;
    if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return false;
    tape.signalSlot = state.slot;
    tape.signalPrice = now;
  }
  // Armed candidate: still valid?
  if (state.slot - tape.signalSlot > WAIT_SLOTS) return false;
  if (now < tape.signalPrice * (1 - WAIT_MAX_DROP)) return false;
  return true;
}

// ------------------------------------------------------------------ exits

function exitReason(state: BotState, mint: Pubkey, h: Held): string | null {
  const curve = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (curve === undefined || pos === undefined) return null;
  const value = markValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (value === 0n) return null;

  if (value > h.peakValue) h.peakValue = value;
  if (value >= (h.cost * BigInt(Math.round(TAKE_PROFIT * 100))) / 100n) return "take-profit";
  if (value <= (h.cost * BigInt(Math.round(STOP_LOSS * 100))) / 100n) return "stop-loss";
  // Two-stage trail: tight once armed, wide once the position is a real runner.
  const drop =
    value >= (h.cost * BigInt(Math.round(WIDE_TRAIL_ARM * 100))) / 100n
      ? WIDE_TRAIL_DROP
      : TRAIL_DROP;
  if (h.peakValue >= (h.cost * BigInt(Math.round(TRAIL_ARM * 100))) / 100n) {
    if (value <= (h.peakValue * BigInt(Math.round(drop * 100))) / 100n) return "trailing-stop";
  }
  if (state.slot - h.entrySlot >= MAX_HOLD_SLOTS) return "time-exit";
  return null;
}

// ------------------------------------------------------------------ the bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    batchesSeen += 1;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let openSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();

    // Fold this batch's events into the tapes.
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      const tape = tapeOf(e.mint);
      touched.add(e.mint);
      if (e.event === "CreateEvent") {
        tape.createdSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
        if (tape.firstPrice === null && p > 0) tape.firstPrice = p;
      } else if (e.event === "TradeEvent") {
        const p = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
        if (tape.firstPrice === null && p > 0) tape.firstPrice = p;
        if (p > tape.high) tape.high = p;
        tape.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / SOL,
          user: e.user,
        });
        if (tape.trades.length > 48) {
          tape.trades.splice(0, tape.trades.length - 48);
        }
      } else {
        // CompleteEvent: the curve is done; drop any exit bookkeeping.
        held.delete(e.mint);
      }
    }

    // Sync held positions with the account; note exits the harness made.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h === undefined) {
        // A position we do not track (should not happen): track it from cost.
        held.set(mint, { cost: pos.cost_lamports, peakValue: pos.cost_lamports, entrySlot: state.slot });
      } else {
        h.cost = pos.cost_lamports;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        const tape = tapes.get(mint);
        if (tape !== undefined) tape.lastExitSlot = state.slot;
        held.delete(mint);
      }
    }

    // Exits first: free the slot and the cash before deciding new entries.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      if (exitReason(state, mint, h) !== null) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
        const tape = tapes.get(mint);
        if (tape !== undefined) tape.lastExitSlot = state.slot;
        held.delete(mint);
      }
    }

    // Entries, in the order the batch's events arrived.
    for (const mint of touched) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (openSlots <= 0) break;
      if (state.positions.has(mint)) continue;
      if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;
      const tape = tapes.get(mint);
      if (tape === undefined) continue;
      if (!entrySignal(state, mint, tape)) continue;
      const cap = state.maxBuyLamports(mint);
      const stake = BigInt(Math.round(STAKE_SOL * SOL));
      const amount = cap < stake ? cap : stake;
      if (amount < BigInt(Math.round(MIN_BUY_SOL * SOL))) continue;
      if (free < amount + txFee) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIP_BPS,
      });
      tape.entries += 1;
      tradedCoins.add(mint);
      held.set(mint, { cost: amount, peakValue: amount, entrySlot: state.slot });
      free -= amount + txFee;
      openSlots -= 1;
    }

    return orders;
  },

  onDone(state: BotState) {
    const cash = Number(state.cash) / SOL;
    const start = Number(BigInt(state.hello.capital.lamports)) / SOL;
    console.error(
      `[steady-scalp] done: cash ${cash.toFixed(4)} SOL, ` +
        `net ${(cash - start).toFixed(4)} SOL, ` +
        `coins ${tradedCoins.size}, batches ${batchesSeen}`,
    );
  },
});
