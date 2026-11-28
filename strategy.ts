import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, Curve, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const MAX_TRADES = 80;

const MOMENTUM_AGE_SLOTS = 60;
const MOMENTUM_WINDOW = 15;
const MOMENTUM_MIN_NET_SOL = 300_000_000n;
const MOMENTUM_MIN_BUYS = 3;
const MOMENTUM_MIN_BUYERS = 4;
const MOMENTUM_MIN_RISE_RATIO = 1.03;
const MOMENTUM_MAX_RISE_RATIO = 2.5;
const MOMENTUM_MIN_HIGH_RATIO = 0.9;
const MOMENTUM_MIN_REAL_SOL = 1n * LAMPORTS_PER_SOL;
const MOMENTUM_MAX_REAL_SOL = 80n * LAMPORTS_PER_SOL;

const REVERSION_WINDOW = 60;
const REVERSION_MIN_PRICE_RATIO = 0.65;
const REVERSION_MAX_PRICE_RATIO = 0.8;
const REVERSION_RECENT_WINDOW = 6;
const REVERSION_MIN_RECENT_BUYS = 3;
const REVERSION_MIN_REAL_SOL = 3n * LAMPORTS_PER_SOL;

const FIRST_BUY_LAMPORTS = 50_000_000n;

const STOP_LOSS_RATIO = 0.92;
const MOMENTUM_TP_RATIO = 1.12;
const REVERSION_TP_RATIO = 1.1;
const TRAILING_ARM_RATIO = 1.08;
const TRAILING_STOP_RATIO = 0.85;
const MAX_HOLD_SLOTS = 450;
const FADE_WINDOW = 15;
const FADE_MAX_NET_SOL = -500_000_000n;

const PROBE_AFTER_BATCHES = 2000;
const PROBE_MIN_COINS = 20;
const PROBE_BUY_LAMPORTS = 20_000_000n;
const PROBE_MIN_REAL_SOL = 5n * LAMPORTS_PER_SOL;

const MAX_OPEN_POSITIONS = 5;
const MAX_NEW_ENTRIES_PER_BATCH = 2;
const MAX_ORDERS_PER_BATCH = 16;
const MIN_BUY_LAMPORTS = 10_000_000n;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;
const COOLDOWN_SLOTS = 150;
const MAX_ENTRIES_PER_COIN = 1;

type EntryMode = 'momentum' | 'reversion' | 'probe';

interface Trade {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface OrderMeta {
  kind: 'entry' | 'probe' | 'exit';
  mode?: EntryMode;
}

interface PosMeta {
  mode: EntryMode;
  entrySlot: number;
  peakPrice: number;
  trailingArmed: boolean;
}

function curvePrice(curve: Curve | undefined): number {
  if (curve === undefined || curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) {
    return 0;
  }
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function recentNetSol(trades: readonly Trade[] | undefined, count: number): bigint {
  if (trades === undefined || trades.length === 0) return 0n;
  let net = 0n;
  const start = trades.length > count ? trades.length - count : 0;
  for (let i = start; i < trades.length; i++) {
    const t = trades[i];
    net += t.isBuy ? t.sol : -t.sol;
  }
  return net;
}

function sizeBuy(
  state: BotState,
  mint: Pubkey,
  target: bigint,
  freeCash: bigint,
  txFee: bigint,
): bigint {
  const cap = state.maxBuyLamports(mint);
  let amount = target < cap ? target : cap;
  const affordable = freeCash - txFee;
  if (affordable < amount) amount = affordable;
  if (amount < MIN_BUY_LAMPORTS) return 0n;
  return amount;
}

function checkMomentum(
  trades: readonly Trade[],
  curve: Curve,
  price: number,
  currentSlot: number,
): boolean {
  if (curve.created_slot === null || currentSlot - curve.created_slot < MOMENTUM_AGE_SLOTS) return false;
  if (curve.real_quote_reserves < MOMENTUM_MIN_REAL_SOL || curve.real_quote_reserves > MOMENTUM_MAX_REAL_SOL) {
    return false;
  }
  const n = trades.length;
  if (n < MOMENTUM_WINDOW) return false;

  const start = n - MOMENTUM_WINDOW;
  const basePrice = trades[start].price;
  if (basePrice <= 0) return false;
  if (price < basePrice * MOMENTUM_MIN_RISE_RATIO || price > basePrice * MOMENTUM_MAX_RISE_RATIO) return false;

  let netSol = 0n;
  let buys = 0;
  let high = 0;
  const buyers = new Set<Pubkey>();
  for (let i = start; i < n; i++) {
    const t = trades[i];
    if (t.isBuy) {
      netSol += t.sol;
      buys++;
      buyers.add(t.user);
    } else {
      netSol -= t.sol;
    }
    if (t.price > high) high = t.price;
  }

  return (
    netSol >= MOMENTUM_MIN_NET_SOL &&
    buys >= MOMENTUM_MIN_BUYS &&
    buyers.size >= MOMENTUM_MIN_BUYERS &&
    high > 0 &&
    price >= high * MOMENTUM_MIN_HIGH_RATIO
  );
}

function checkReversion(trades: readonly Trade[], curve: Curve, price: number): boolean {
  if (curve.real_quote_reserves < REVERSION_MIN_REAL_SOL) return false;
  const n = trades.length;
  if (n < REVERSION_RECENT_WINDOW) return false;
  if (!trades[n - 1].isBuy) return false;

  let recentBuys = 0;
  let recentNet = 0n;
  for (let i = n - REVERSION_RECENT_WINDOW; i < n; i++) {
    const t = trades[i];
    if (t.isBuy) {
      recentBuys++;
      recentNet += t.sol;
    } else {
      recentNet -= t.sol;
    }
  }
  if (recentBuys < REVERSION_MIN_RECENT_BUYS || recentNet < 0n) return false;

  let high = 0;
  const start = n > REVERSION_WINDOW ? n - REVERSION_WINDOW : 0;
  for (let i = start; i < n; i++) {
    if (trades[i].price > high) high = trades[i].price;
  }
  if (high <= 0) return false;

  return price >= high * REVERSION_MIN_PRICE_RATIO && price <= high * REVERSION_MAX_PRICE_RATIO;
}

export function createStrategy(): Bot {
  let batchesSeen = 0;
  const history = new Map<Pubkey, Trade[]>();
  const orderMeta = new Map<string, OrderMeta>();
  const posMeta = new Map<Pubkey, PosMeta>();
  const tradedMints = new Set<Pubkey>();
  const entriesPerMint = new Map<Pubkey, number>();
  const cooldownUntil = new Map<Pubkey, number>();

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      batchesSeen++;

      let currentSlot = batch.slot;
      const activeMints = new Set<Pubkey>();

      for (const e of batch.events) {
        if (e.slot > currentSlot) currentSlot = e.slot;
        if (e.event === 'TradeEvent') {
          const vq = BigInt(e.virtual_quote_reserves);
          const vt = BigInt(e.virtual_token_reserves);
          const price = vt > 0n && vq > 0n ? Number(vq) / Number(vt) : 0;
          const qAmt = BigInt(e.quote_amount);
          const sol = qAmt > 0n ? qAmt : BigInt(e.sol_amount);
          let trades = history.get(e.mint);
          if (trades === undefined) {
            trades = [];
            history.set(e.mint, trades);
          }
          if (trades.length >= MAX_TRADES) trades.shift();
          trades.push({ slot: e.slot, price, isBuy: e.is_buy, sol, user: e.user });
          activeMints.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          if (!state.positions.has(e.mint)) history.delete(e.mint);
        }
      }

      for (const f of batch.fills) {
        if (f.slot > currentSlot) currentSlot = f.slot;
        const meta = orderMeta.get(f.client_id);
        orderMeta.delete(f.client_id);
        if (f.status !== 'filled') continue;

        tradedMints.add(f.mint);
        if (f.side === 'buy') {
          const tokens = BigInt(f.token_amount);
          const quote = BigInt(f.quote_lamports);
          const cPrice = curvePrice(state.curves.get(f.mint));
          const fillPrice = tokens > 0n && quote > 0n ? Number(quote) / Number(tokens) : cPrice;
          const existing = posMeta.get(f.mint);
          if (existing === undefined) {
            entriesPerMint.set(f.mint, (entriesPerMint.get(f.mint) ?? 0) + 1);
            posMeta.set(f.mint, {
              mode: meta?.mode ?? 'momentum',
              entrySlot: f.slot,
              peakPrice: fillPrice > cPrice ? fillPrice : cPrice,
              trailingArmed: false,
            });
          } else {
            if (fillPrice > existing.peakPrice) existing.peakPrice = fillPrice;
            if (cPrice > existing.peakPrice) existing.peakPrice = cPrice;
          }
        } else if (!state.positions.has(f.mint)) {
          posMeta.delete(f.mint);
          cooldownUntil.set(f.mint, f.slot + COOLDOWN_SLOTS);
        }
      }

      for (const mint of posMeta.keys()) {
        if (!state.positions.has(mint)) posMeta.delete(mint);
      }
      for (const [mint, pos] of state.positions) {
        if (!posMeta.has(mint)) {
          const cPrice = curvePrice(state.curves.get(mint));
          const avg = pos.token_amount > 0n ? Number(pos.cost_lamports) / Number(pos.token_amount) : cPrice;
          posMeta.set(mint, {
            mode: 'momentum',
            entrySlot: currentSlot,
            peakPrice: cPrice > avg ? cPrice : avg,
            trailingArmed: false,
          });
        }
      }

      const pendingBuyMints = new Set<Pubkey>();
      const pendingSellMints = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
        else pendingSellMints.add(p.order.mint);
      }

      const maxOpen = Math.min(MAX_OPEN_POSITIONS, state.hello.caps.max_open_positions);
      const maxOrders = Math.min(MAX_ORDERS_PER_BATCH, state.hello.caps.max_orders_per_batch);
      let openPositions = state.committedPositionCount();
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      let newEntries = 0;

      const orders: OrderInput[] = [];

      // 1. Exits
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingSellMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = curvePrice(curve);
        if (price <= 0) continue;

        const pm = posMeta.get(mint)!;
        if (price > pm.peakPrice) pm.peakPrice = price;

        const value = Number(pos.token_amount) * price;
        const cost = Number(pos.cost_lamports);
        if (cost > 0 && value >= cost * TRAILING_ARM_RATIO) pm.trailingArmed = true;

        let shouldExit = pm.mode === 'probe';
        if (!shouldExit) {
          const tpRatio = pm.mode === 'momentum' ? MOMENTUM_TP_RATIO : REVERSION_TP_RATIO;
          if (cost > 0 && value <= cost * STOP_LOSS_RATIO) shouldExit = true;
          else if (cost > 0 && value >= cost * tpRatio) shouldExit = true;
          else if (pm.trailingArmed && pm.peakPrice > 0 && price <= pm.peakPrice * TRAILING_STOP_RATIO) shouldExit = true;
          else if (currentSlot - pm.entrySlot >= MAX_HOLD_SLOTS) shouldExit = true;
          else if (recentNetSol(history.get(mint), FADE_WINDOW) < FADE_MAX_NET_SOL) shouldExit = true;
        }

        if (shouldExit) {
          const client_id = state.clientId();
          orderMeta.set(client_id, { kind: 'exit' });
          orders.push({
            side: 'sell',
            client_id,
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          freeCash -= txFee;
        }
      }

      // 2. New entries (momentum / reversion)
      for (const mint of activeMints) {
        if (orders.length >= maxOrders || newEntries >= MAX_NEW_ENTRIES_PER_BATCH || openPositions >= maxOpen) break;
        if (state.positions.has(mint) || pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
        if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
        const cd = cooldownUntil.get(mint);
        if (cd !== undefined && currentSlot < cd) continue;

        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = curvePrice(curve);
        if (price <= 0) continue;

        const trades = history.get(mint);
        if (trades === undefined || trades.length < REVERSION_RECENT_WINDOW) continue;

        let mode: EntryMode | null = null;
        if (checkMomentum(trades, curve, price, currentSlot)) mode = 'momentum';
        else if (checkReversion(trades, curve, price)) mode = 'reversion';
        if (mode === null) continue;

        const amount = sizeBuy(state, mint, FIRST_BUY_LAMPORTS, freeCash, txFee);
        if (amount === 0n) continue;

        const client_id = state.clientId();
        orderMeta.set(client_id, { kind: 'entry', mode });
        orders.push({
          side: 'buy',
          client_id,
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingBuyMints.add(mint);
        openPositions++;
        newEntries++;
        freeCash -= amount + txFee;
      }

      // 3. Guardrail probe
      if (
        batchesSeen > PROBE_AFTER_BATCHES &&
        tradedMints.size < PROBE_MIN_COINS &&
        orders.length < maxOrders &&
        newEntries < MAX_NEW_ENTRIES_PER_BATCH &&
        openPositions < maxOpen
      ) {
        let bestMint: Pubkey | null = null;
        let bestReserve = 0n;
        let bestAmount = 0n;

        for (const [mint, curve] of state.curves) {
          if (curve.complete || curve.real_quote_reserves < PROBE_MIN_REAL_SOL) continue;
          if (curvePrice(curve) <= 0) continue;
          if (state.positions.has(mint) || pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
          if (tradedMints.has(mint)) continue;
          if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
          const cd = cooldownUntil.get(mint);
          if (cd !== undefined && currentSlot < cd) continue;

          const amount = sizeBuy(state, mint, PROBE_BUY_LAMPORTS, freeCash, txFee);
          if (amount === 0n) continue;

          if (curve.real_quote_reserves > bestReserve) {
            bestReserve = curve.real_quote_reserves;
            bestMint = mint;
            bestAmount = amount;
          }
        }

        if (bestMint !== null) {
          const client_id = state.clientId();
          orderMeta.set(client_id, { kind: 'probe', mode: 'probe' });
          orders.push({
            side: 'buy',
            client_id,
            mint: bestMint,
            quote_lamports: bestAmount,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          pendingBuyMints.add(bestMint);
          openPositions++;
          newEntries++;
          freeCash -= bestAmount + txFee;
        }
      }

      return orders;
    },
  };
}
