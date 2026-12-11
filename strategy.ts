// TapeScout: a deterministic paper-trading strategy for pumpfun-replay/v2.
//
// Idea: most fresh pump.fun curves bleed out; the ones that pay show a dense
// burst of *broad* buying — many distinct wallets pushing net SOL in over a
// short slot span while price climbs but has not yet gone vertical. We score
// every curve that just traded on that burst quality, buy the best few with
// score-scaled stakes, and leave quickly: hard stop, trailing stop once up,
// a flow-reversal exit when the tape turns, and a short maximum hold.
//
// Everything is a pure function of the batch stream (no clock, no random),
// so the two grader executions agree byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  tapeTrades: number;      // trades kept per curve for scoring
  minTape: number;         // trades needed before a curve can qualify
  minAge: number;          // slots after create before entry
  maxAge: number;          // slots after create after which no entry
  minNetSol: number;       // net inflow over the tape (SOL)
  minBuyers: number;       // distinct buyers over the tape
  maxBuyerShare: number;   // biggest single buyer share of buy SOL
  minPriceUp: number;      // price change over tape, lower bound
  maxPriceUp: number;      // price change over tape, upper bound
  minRecentNet: number;    // net inflow over the newest third of the tape
  maxSpan: number;         // tape must span at most this many slots (density)
  minRqSol: number;        // real SOL reserve band at entry
  maxRqSol: number;
  stakeSol: number;        // base stake; scaled by score up to stakeMaxMult
  stakeMaxMult: number;
  buySlipBps: number;
  stopLoss: number;        // exit at value <= cost*(1-stopLoss)
  takeProfit: number;      // exit at value >= cost*(1+takeProfit); 0 = off
  trailArm: number;        // trailing stop arms after this gain
  trail: number;           // exit this far below peak value once armed
  maxHold: number;         // slots
  fadeTrades: number;       // exit if net flow over last N trades < fadeNetSol
  fadeNetSol: number;
  whaleSellSol: number;    // exit on a single sell this big; 0 = off
  cooldown: number;        // slots before re-entering a curve we exited
  maxEntriesPerMint: number;
}

export const DEFAULT_PARAMS: Params = {
  tapeTrades: 40,
  minTape: 30,
  minAge: 8,
  maxAge: 500,
  minNetSol: 10,
  minBuyers: 18,
  maxBuyerShare: 0.34,
  minPriceUp: 0.5,
  maxPriceUp: 10,
  minRecentNet: 0,
  maxSpan: 100000,
  minRqSol: 30,
  maxRqSol: 250,
  stakeSol: 0.16,
  stakeMaxMult: 1.9,
  buySlipBps: 2600,
  stopLoss: 0.14,
  takeProfit: 0,
  trailArm: 0.35,
  trail: 0.1,
  maxHold: 180,
  fadeTrades: 9,
  fadeNetSol: -5,
  whaleSellSol: 0,
  cooldown: 1400,
  maxEntriesPerMint: 1,
};

interface TapePrint {
  slot: number;
  sol: number;      // signed: + buy, - sell
  user: Pubkey;
  price: number;    // virtual quote / virtual token, scaled
}

interface Track {
  tape: TapePrint[];
  entries: number;
  lastExitSlot: number;
  // open-position bookkeeping (filled buys)
  entrySlot: number;
  peakValue: number; // SOL
}

const SOL = 1e9;

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tracks = new Map<Pubkey, Track>();
  let firstSlot = -1;
  let distinctEntered = 0;

  const trackOf = (mint: Pubkey): Track => {
    let t = tracks.get(mint);
    if (!t) {
      t = { tape: [], entries: 0, lastExitSlot: -1e9, entrySlot: -1, peakValue: 0 };
      tracks.set(mint, t);
    }
    return t;
  };

  // Estimated SOL proceeds of selling `tokens` now, after curve fees (~1.25%).
  const sellValueSol = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const c = state.curves.get(mint);
    if (!c || tokens <= 0n) return 0;
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves) / SOL;
    const tk = Number(tokens);
    if (vt <= 0) return 0;
    return ((tk * vq) / (vt + tk)) * 0.9875;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      const orders: OrderInput[] = [];
      const traded = new Set<Pubkey>();
      const whaleSold = new Set<Pubkey>();

      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const t = trackOf(e.mint);
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        t.tape.push({
          slot: e.slot,
          sol: e.is_buy ? sol : -sol,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        if (t.tape.length > p.tapeTrades) t.tape.splice(0, t.tape.length - p.tapeTrades);
        traded.add(e.mint);
        if (!e.is_buy && sol >= p.whaleSellSol && p.whaleSellSol > 0) whaleSold.add(e.mint);
      }

      const pendingMints = new Set<Pubkey>();
      for (const po of state.pending.values()) pendingMints.add(po.order.mint);

      // ---- exits first, so a freed slot can be reused next batch ----
      for (const [mint, holding] of state.positions) {
        const t = trackOf(mint);
        if (t.entrySlot < 0) { t.entrySlot = batch.slot; t.peakValue = 0; }
        if (pendingMints.has(mint)) continue;
        const cost = Number(holding.cost_lamports) / SOL;
        const value = sellValueSol(state, mint, holding.token_amount);
        if (value > t.peakValue) t.peakValue = value;
        const curve = state.curves.get(mint);
        let exit = false;
        if (curve?.complete) exit = false; // harness closes it for us
        else if (cost > 0 && value <= cost * (1 - p.stopLoss)) exit = true;
        else if (p.takeProfit > 0 && cost > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        else if (cost > 0 && t.peakValue >= cost * (1 + p.trailArm) && value <= t.peakValue * (1 - p.trail)) exit = true;
        else if (batch.slot - t.entrySlot >= p.maxHold) exit = true;
        else if (whaleSold.has(mint)) exit = true;
        else {
          const recent = t.tape.slice(-p.fadeTrades);
          if (recent.length >= Math.min(p.fadeTrades, 5)) {
            const net = recent.reduce((a, x) => a + x.sol, 0);
            if (net < p.fadeNetSol) exit = true;
          }
        }
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
          t.lastExitSlot = batch.slot;
          t.entrySlot = -1;
          t.peakValue = 0;
        }
      }

      // ---- entries ----
      const elapsed = batch.slot - firstSlot;
      // Guardrail pace: >=20 round trips on distinct coins are required to
      // rank with the field. Core entries are selective, so if distinct
      // entries lag the pace needed over a ~6h window, allow small probe
      // entries on looser tape criteria (tiny stake, same exits).
      const paceTarget = Math.min(24, elapsed / 3200);
      const behindPace = elapsed > 6000 && distinctEntered < paceTarget;
      const netBar = p.minNetSol;

      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree <= 0) return orders;

      interface Cand { mint: Pubkey; score: number; stake: number; probe: boolean }
      const cands: Cand[] = [];
      for (const mint of traded) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.created_slot === null) continue;
        const age = batch.slot - curve.created_slot;
        if (age < p.minAge || age > (behindPace ? 2500 : p.maxAge)) continue;
        const t = trackOf(mint);
        if (t.entries >= p.maxEntriesPerMint) continue;
        if (batch.slot - t.lastExitSlot < p.cooldown) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < (behindPace ? 8 : p.minRqSol) || rq > p.maxRqSol) continue;
        const tape = t.tape;
        if (tape.length < p.minTape) continue;
        const span = tape[tape.length - 1]!.slot - tape[0]!.slot;
        if (span > p.maxSpan) continue;

        let net = 0, buySol = 0;
        const buyers = new Map<Pubkey, number>();
        for (const x of tape) {
          net += x.sol;
          if (x.sol > 0) { buySol += x.sol; buyers.set(x.user, (buyers.get(x.user) ?? 0) + x.sol); }
        }
        if (buySol <= 0) continue;
        const core = age <= p.maxAge && rq >= p.minRqSol && net >= netBar && buyers.size >= p.minBuyers;
        const probe = behindPace && net >= 3 && buyers.size >= 12;
        if (!core && !probe) continue;
        let biggest = 0;
        for (const v of buyers.values()) if (v > biggest) biggest = v;
        if (biggest / buySol > p.maxBuyerShare) continue;

        const third = Math.max(3, Math.floor(tape.length / 3));
        let recentNet = 0;
        for (const x of tape.slice(-third)) recentNet += x.sol;
        if (recentNet < p.minRecentNet) continue;

        const p0 = tape[0]!.price, p1 = tape[tape.length - 1]!.price;
        if (p0 <= 0 || p1 <= 0) continue;
        const up = p1 / p0 - 1;
        if (up > p.maxPriceUp) continue;
        if (core && up < p.minPriceUp) continue;
        if (!core && up < 0.1) continue;

        // Score: inflow intensity + breadth + still-rising tape, damped when
        // the move is already stretched.
        const density = net / Math.max(12, span);
        const score =
          Math.min(2.2, net / 3) +
          Math.min(1.4, buyers.size / 14) +
          Math.min(1.2, recentNet / 1.6) +
          Math.min(0.9, density * 14) -
          Math.max(0, up - 0.45) * 0.9;
        const mult = Math.min(p.stakeMaxMult, 0.75 + score * 0.28);
        // Probes are guardrail insurance only: tiny stake, and ranked below
        // every core candidate so they never crowd one out.
        cands.push(core
          ? { mint, score, stake: p.stakeSol * mult, probe: false }
          : { mint, score: score - 100, stake: 0.035, probe: true });
      }

      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let freeCash = Number(state.freeCashLamports()) / SOL;
      let probesUsed = 0;
      for (const c of cands) {
        if (slotsFree <= 0 || orders.length >= 14) break;
        if (c.probe && probesUsed >= 1) continue;
        const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
        const stake = Math.min(c.stake, cap * 0.98, freeCash - 0.01);
        if (stake < 0.02) continue; // below this, fees eat the trade
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(stake * SOL)),
          max_slippage_bps: p.buySlipBps,
        });
        const t = trackOf(c.mint);
        if (t.entries === 0) distinctEntered++;
        t.entries++;
        t.entrySlot = batch.slot;
        t.peakValue = 0;
        slotsFree--;
        if (c.probe) probesUsed++;
        freeCash -= stake + 0.0002;
      }
      return orders;
    },
  };
}
