// Pump.fun 6H Paper Sprint (Dec 17) — deterministic flow momentum bot
// Zero imports; speaks agent-fun/replay/v2 NDJSON over stdin/stdout.

// === Types & Constants ===
type PricePt = { slot: number; price: number };
type TradePt = { isBuy: boolean; sol: number };
type MintState = {
  vToken: bigint;
  vQuote: bigint;
  rQuote: bigint;
  complete: boolean;
  createdSlot: number | null;
  prices: PricePt[];
  trades: TradePt[];
};
type Pos = { mint: string; amount: bigint; cost: bigint };
type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

const TICKET = 150_000_000n;
const PROBE_AMT = 10_000_000n;
const MIN_BUY = 10_000_000n;
const MIN_REAL_RES = 5_000_000_000n;

// === State ===
let maxOpenPos = 10;
let maxOrderBps = 10000;
let maxOrdersBatch = 10;
let txFee = 0n;
let cash = 0n;

const positions = new Map<string, Pos>();
const mints = new Map<string, MintState>();
const pendingBuys = new Map<string, boolean>(); // mint -> isProbe
const pendingSells = new Set<string>();
const enteredMints = new Set<string>();
const boughtMints = new Set<string>();
const probeMints = new Set<string>();
const entryTime = new Map<string, number>();

let nowSec = 0;
let startTime: number | null = null;
let currentSlot = 0;
let orderSeq = 0;

// === Helpers ===
function bi(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return Number.isFinite(v) ? BigInt(Math.trunc(v)) : 0n;
  if (typeof v === "string" && v.length > 0) return BigInt(v);
  return 0n;
}

function nextId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function updateClock(raw: unknown): void {
  if (raw == null) return;
  let t = Number(raw);
  if (!Number.isFinite(t) || t <= 0) return;
  if (t > 1e11) t = t / 1000;
  if (startTime === null) startTime = t;
  if (t > nowSec) nowSec = t;
}

function getMint(mint: string): MintState {
  let st = mints.get(mint);
  if (!st) {
    st = {
      vToken: 0n,
      vQuote: 0n,
      rQuote: 0n,
      complete: false,
      createdSlot: null,
      prices: [],
      trades: [],
    };
    mints.set(mint, st);
  }
  return st;
}

function recordPrice(st: MintState, slot: number): void {
  if (st.vToken <= 0n || st.vQuote <= 0n) return;
  const price = Number(st.vQuote) / Number(st.vToken);
  if (!Number.isFinite(price) || price <= 0) return;
  const arr = st.prices;
  if (arr.length > 0 && arr[arr.length - 1].slot === slot) {
    arr[arr.length - 1].price = price;
  } else {
    arr.push({ slot, price });
    if (arr.length > 400) arr.shift();
  }
}

// === Event & Mark Handling ===
function onEvent(e: any, traded: Set<string>): void {
  const mint = e?.mint;
  if (typeof mint !== "string" || !mint) return;
  const slot = e.slot != null ? Number(e.slot) : currentSlot;
  if (Number.isFinite(slot) && slot > currentSlot) currentSlot = slot;
  if (e.block_time != null) updateClock(e.block_time);
  const st = getMint(mint);
  const kind = String(e.type ?? e.event ?? e.kind ?? "");
  if (kind === "CompleteEvent" || kind === "complete") {
    st.complete = true;
    return;
  }
  if (e.virtual_token_reserves != null) st.vToken = bi(e.virtual_token_reserves);
  if (e.virtual_quote_reserves != null) st.vQuote = bi(e.virtual_quote_reserves);
  if (e.real_quote_reserves != null) st.rQuote = bi(e.real_quote_reserves);
  recordPrice(st, slot);
  if (kind === "CreateEvent" || kind === "create") {
    if (st.createdSlot === null) st.createdSlot = slot;
    return;
  }
  if (kind === "TradeEvent" || kind === "trade" || e.is_buy !== undefined) {
    traded.add(mint);
    const sol = Number(e.quote_amount ?? 0) / 1e9;
    st.trades.push({ isBuy: Boolean(e.is_buy), sol });
    if (st.trades.length > 40) st.trades.shift();
  }
}

function onMark(m: any): void {
  const mint = m?.mint;
  if (typeof mint !== "string" || !mint) return;
  const slot = m.slot != null ? Number(m.slot) : currentSlot;
  if (Number.isFinite(slot) && slot > currentSlot) currentSlot = slot;
  if (m.block_time != null) updateClock(m.block_time);
  const st = getMint(mint);
  if (m.virtual_token_reserves != null) st.vToken = bi(m.virtual_token_reserves);
  if (m.virtual_quote_reserves != null) st.vQuote = bi(m.virtual_quote_reserves);
  if (m.real_quote_reserves != null) st.rQuote = bi(m.real_quote_reserves);
  recordPrice(st, slot);
}

// === Fill & Account Handling ===
function onFill(f: any): void {
  const mint = f?.mint;
  if (typeof mint !== "string" || !mint) return;
  const ok = f.status === "filled";
  if (f.side === "buy") {
    const isProbe = pendingBuys.get(mint);
    pendingBuys.delete(mint);
    if (ok) {
      boughtMints.add(mint);
      entryTime.set(mint, nowSec);
    } else {
      entryTime.delete(mint);
      probeMints.delete(mint);
      if (!isProbe) enteredMints.delete(mint);
    }
  } else if (f.side === "sell") {
    pendingSells.delete(mint);
    if (ok) {
      entryTime.delete(mint);
      probeMints.delete(mint);
    }
  }
}

function onAccount(acc: any): void {
  if (!acc) return;
  if (acc.cash_lamports != null) cash = bi(acc.cash_lamports);
  positions.clear();
  if (Array.isArray(acc.positions)) {
    for (const p of acc.positions) {
      if (!p || typeof p.mint !== "string") continue;
      const amount = bi(p.token_amount);
      if (amount > 0n) {
        positions.set(p.mint, { mint: p.mint, amount, cost: bi(p.cost_lamports) });
      }
    }
  }
}

// === Strategy ===
function freeCash(): bigint {
  return cash - BigInt(pendingBuys.size) * (TICKET + txFee);
}

function momentum1000(st: MintState): number | null {
  const arr = st.prices;
  if (arr.length < 2) return null;
  const cur = arr[arr.length - 1];
  const target = currentSlot - 1000;
  let base: PricePt | null = null;
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i].slot <= target) {
      base = arr[i];
      break;
    }
  }
  if (!base || base.price <= 0) return null;
  return cur.price / base.price - 1;
}

function netFlow20(st: MintState): number {
  const tr = st.trades;
  const start = Math.max(0, tr.length - 20);
  let sum = 0;
  for (let i = start; i < tr.length; i++) {
    sum += tr[i].isBuy ? tr[i].sol : -tr[i].sol;
  }
  return sum;
}

function addExits(orders: Order[]): void {
  const held = Array.from(positions.keys()).sort(cmpStr);
  for (const mint of held) {
    if (orders.length >= maxOrdersBatch) break;
    if (pendingSells.has(mint)) continue;
    const st = mints.get(mint);
    if (st?.complete) continue;
    const pos = positions.get(mint)!;
    let sell = probeMints.has(mint);
    if (!sell && st && st.vToken > 0n && st.vQuote > 0n && pos.cost > 0n) {
      const est = (Number(st.vQuote) * Number(pos.amount)) / (Number(st.vToken) + Number(pos.amount)) * 0.987;
      const ratio = est / Number(pos.cost);
      if (ratio >= 1.25 || ratio <= 0.88) sell = true;
    }
    if (!sell) {
      const et = entryTime.get(mint);
      if (et !== undefined && nowSec - et >= 1800) sell = true;
    }
    if (sell) {
      pendingSells.add(mint);
      orders.push({
        side: "sell",
        client_id: nextId(),
        mint,
        token_amount: pos.amount.toString(),
        max_slippage_bps: 5000,
      });
    }
  }
}

function addEntries(traded: Set<string>, orders: Order[]): void {
  if (orders.length >= maxOrdersBatch) return;
  const cands: Array<{ mint: string; mom: number; st: MintState }> = [];
  for (const mint of traded) {
    if (positions.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
    if (enteredMints.has(mint)) continue;
    const st = mints.get(mint);
    if (!st || st.complete || st.rQuote < MIN_REAL_RES) continue;
    if (st.createdSlot !== null && currentSlot - st.createdSlot < 500) continue;
    const mom = momentum1000(st);
    if (mom === null || mom < 0.15 || mom > 0.5) continue;
    if (netFlow20(st) < 3) continue;
    cands.push({ mint, mom, st });
  }
  cands.sort((a, b) => (b.mom !== a.mom ? b.mom - a.mom : cmpStr(a.mint, b.mint)));
  for (const c of cands) {
    if (orders.length >= maxOrdersBatch) break;
    if (positions.size + pendingBuys.size >= maxOpenPos) break;
    const cap = (c.st.rQuote * BigInt(maxOrderBps)) / 10000n;
    const quote = TICKET < cap ? TICKET : cap;
    if (quote < MIN_BUY) continue;
    if (freeCash() < quote + txFee) continue;
    pendingBuys.set(c.mint, false);
    enteredMints.add(c.mint);
    orders.push({
      side: "buy",
      client_id: nextId(),
      mint: c.mint,
      quote_lamports: quote.toString(),
      max_slippage_bps: 1500,
    });
  }
}

function addProbes(traded: Set<string>, orders: Order[]): void {
  if (orders.length >= maxOrdersBatch) return;
  if (positions.size + pendingBuys.size >= maxOpenPos) return;
  const elapsed = startTime !== null ? Math.max(0, nowSec - startTime) : 0;
  const target = Math.min(24, 4 + Math.floor(elapsed / 900));
  let count = boughtMints.size;
  for (const m of pendingBuys.keys()) {
    if (!boughtMints.has(m)) count += 1;
  }
  if (count >= target) return;
  if (freeCash() < PROBE_AMT + txFee) return;
  for (const mint of traded) {
    if (positions.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
    if (boughtMints.has(mint)) continue;
    const st = mints.get(mint);
    if (!st || st.complete || st.rQuote < MIN_REAL_RES) continue;
    const cap = (st.rQuote * BigInt(maxOrderBps)) / 10000n;
    if (PROBE_AMT > cap) continue;
    probeMints.add(mint);
    pendingBuys.set(mint, true);
    orders.push({
      side: "buy",
      client_id: nextId(),
      mint,
      quote_lamports: PROBE_AMT.toString(),
      max_slippage_bps: 1500,
    });
    break;
  }
}

function buildOrders(traded: Set<string>): Order[] {
  const orders: Order[] = [];
  addExits(orders);
  addEntries(traded, orders);
  addProbes(traded, orders);
  return orders;
}

// === Protocol Shell ===
function onHello(msg: any): void {
  if (msg.caps) {
    if (msg.caps.max_open_positions != null) maxOpenPos = Number(msg.caps.max_open_positions);
    if (msg.caps.max_order_bps_of_real_reserve != null) {
      maxOrderBps = Number(msg.caps.max_order_bps_of_real_reserve);
    }
    if (msg.caps.max_orders_per_batch != null) maxOrdersBatch = Number(msg.caps.max_orders_per_batch);
  }
  if (msg.capital?.lamports != null) cash = bi(msg.capital.lamports);
  if (msg.fees) {
    txFee = bi(msg.fees.base_fee_lamports) + bi(msg.fees.priority_fee_lamports);
  }
}

function onBatch(msg: any): void {
  if (msg.slot != null) {
    const s = Number(msg.slot);
    if (Number.isFinite(s) && s > currentSlot) currentSlot = s;
  }
  const traded = new Set<string>();
  if (Array.isArray(msg.events)) {
    for (const e of msg.events) onEvent(e, traded);
  }
  if (Array.isArray(msg.marks)) {
    for (const m of msg.marks) onMark(m);
  }
  if (Array.isArray(msg.fills)) {
    for (const f of msg.fills) onFill(f);
  }
  onAccount(msg.account);
  const orders = buildOrders(traded);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
}

function handleLine(line: string): void {
  const s = line.trim();
  if (!s) return;
  const msg = JSON.parse(s);
  if (msg.type === "hello") onHello(msg);
  else if (msg.type === "batch") onBatch(msg);
  else if (msg.type === "done") process.exit(0);
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl: number;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    handleLine(line);
  }
});
process.stdin.on("end", () => {
  if (buf.trim()) handleLine(buf);
});
