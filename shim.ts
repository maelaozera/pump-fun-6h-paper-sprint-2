// shim.ts — a small, dependency-free client for the agent-fun/replay/v2 wire
// protocol, written for this bot. It reads hello / batch / done JSON lines on
// stdin, keeps the bot's view of the market current, hands each batch to the
// strategy, and writes exactly one reply line per batch on stdout.
//
// The harness speaks first (hello), then one batch per slot that carries any
// universe event, then done. An order decided on the batch for slot s fills at
// slot s + latency_slots, against that slot's last post-trade reserves, so
// every decision here is made on the reserves the batch just delivered.
// Diagnostics go to stderr; stdout carries replies only.
//
// Determinism: nothing here reads the clock, the environment or Math.random.
// All amounts are bigint lamports / token base units; prices are float ratios
// of the integer reserves, which is deterministic across Node versions.

export const PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;

export type Pubkey = string;
export type U64 = string;

export interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

export interface ChainMeta {
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
}

export interface TradeEventRecord extends ChainMeta {
  event: 'TradeEvent';
  mint: Pubkey;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_quote_reserves: U64;
}

export interface CreateEventRecord extends ChainMeta {
  event: 'CreateEvent';
  name: string;
  symbol: string;
  mint: Pubkey;
  timestamp: U64;
  virtual_token_reserves: U64;
  virtual_sol_reserves: U64;
  real_token_reserves: U64;
  virtual_quote_reserves: U64;
}

export interface CompleteEventRecord extends ChainMeta {
  event: 'CompleteEvent';
  mint: Pubkey;
}

export type ChainEvent = TradeEventRecord | CreateEventRecord | CompleteEventRecord;

export interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

export interface Position {
  mint: Pubkey;
  token_amount: U64;
  cost_lamports: U64;
}

export interface Account {
  cash_lamports: U64;
  positions: Position[];
}

export type Side = 'buy' | 'sell';

export interface Fill {
  client_id: string;
  mint: Pubkey;
  side: Side;
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

export interface Done {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: Account;
}

export interface BuyInput {
  side: 'buy';
  mint: Pubkey;
  quote_lamports: bigint;
  max_slippage_bps: number;
  client_id?: string;
}

export interface SellInput {
  side: 'sell';
  mint: Pubkey;
  token_amount: bigint;
  max_slippage_bps: number;
  client_id?: string;
}

export type OrderInput = BuyInput | SellInput;

export interface WireOrder {
  side: Side;
  client_id: string;
  mint: Pubkey;
  quote_lamports?: U64;
  token_amount?: U64;
  max_slippage_bps: number;
}

/** A bonding curve at its latest known reserves (all bigint). */
export interface Curve {
  mint: Pubkey;
  created_slot: number | null;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  reserves_slot: number;
  complete: boolean;
}

/** A held position: tokens and the SOL spent on them (curve fees included). */
export interface Holding {
  token_amount: bigint;
  cost_lamports: bigint;
}

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export class OrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderError';
  }
}

const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;
const MAX_HARNESS_LINE_BYTES = 1_048_576;
const MAX_BOT_LINE_BYTES = 65_536;

/** Marginal price of one token in SOL (float ratio of the integer reserves). */
export function markPrice(curve: Curve): number {
  if (curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Real SOL sitting in the curve (lamports as a float number of SOL). */
export function realSol(curve: Curve): number {
  return Number(curve.real_quote_reserves) / 1e9;
}

/**
 * Everything the bot knows, kept current before each batch callback. The
 * strategy reads this; it never writes to it except through the reply it
 * returns, which runBot records as pending.
 */
export class BotState {
  readonly hello: Hello;
  seq = -1;
  slot = -1;
  account: Account;
  cash: bigint;
  readonly positions = new Map<Pubkey, Holding>();
  readonly curves = new Map<Pubkey, Curve>();
  readonly pending = new Map<string, { mint: Pubkey; side: Side }>();
  #used = new Set<string>();
  #next = 1;

  constructor(hello: Hello) {
    this.hello = hello;
    this.account = { cash_lamports: hello.capital.lamports, positions: [] };
    this.cash = BigInt(hello.capital.lamports);
  }

  clientId(): string {
    for (;;) {
      const id = `o${this.#next++}`;
      if (!this.#used.has(id)) {
        this.#used.add(id);
        return id;
      }
    }
  }

  /** Base + priority fee every sent order pays, filled or not. */
  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  /**
   * The size cap on this mint now: the most this batch's buys on it may spend
   * together (1% of its real SOL reserve at decision time); 0 when unknown
   * or complete.
   */
  maxBuyLamports(mint: Pubkey): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.real_quote_reserves * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  /** Mints held plus mints with a buy pending: what counts against the cap. */
  committedPositionCount(): number {
    const mints = new Set<Pubkey>(this.positions.keys());
    for (const p of this.pending.values()) if (p.side === 'buy') mints.add(p.mint);
    return mints.size;
  }

  /** Cash minus the tx fee of every order still pending. */
  freeCashLamports(): bigint {
    return this.cash - BigInt(this.pending.size) * this.txFeeLamports();
  }

  /** Cash minus pending buy amounts and every pending order's tx fee. */
  freeCashAfterPending(pendingBuys: Map<string, bigint>): bigint {
    const tx = this.txFeeLamports();
    let free = this.cash;
    for (const amount of pendingBuys.values()) free -= amount + tx;
    return free;
  }

  /** Fold a batch in: fills, account, marks, then events, in that order. */
  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.#setAccount(batch.account);
    for (const m of batch.marks) {
      const c = this.curves.get(m.mint);
      if (c !== undefined && m.slot < c.reserves_slot) continue;
      const curve = c ?? this.#newCurve(m.mint, null, m.slot);
      curve.virtual_token_reserves = BigInt(m.virtual_token_reserves);
      curve.virtual_quote_reserves = BigInt(m.virtual_quote_reserves);
      curve.real_token_reserves = BigInt(m.real_token_reserves);
      curve.real_quote_reserves = BigInt(m.real_quote_reserves);
      curve.reserves_slot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const curve = this.#newCurve(e.mint, e.slot, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = 0n;
      } else if (e.event === 'TradeEvent') {
        const curve = this.curves.get(e.mint) ?? this.#newCurve(e.mint, null, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = BigInt(e.real_quote_reserves);
        curve.reserves_slot = e.slot;
      } else {
        const curve = this.curves.get(e.mint) ?? this.#newCurve(e.mint, null, e.slot);
        curve.complete = true;
      }
    }
  }

  applyDone(done: Done): void {
    this.seq = done.seq;
    this.#setAccount(done.account);
  }

  /** Validate what the strategy returned and turn it into wire orders. */
  toOrders(result: unknown): WireOrder[] {
    if (result === undefined || result === null) return [];
    if (!Array.isArray(result)) throw new OrderError(`batch ${this.seq}: strategy must return an array of orders`);
    const cap = this.hello.caps.max_orders_per_batch;
    if (result.length > cap) {
      throw new OrderError(`batch ${this.seq}: ${result.length} orders over max_orders_per_batch (${cap})`);
    }
    const taken = new Set<string>();
    return result.map((o: unknown, i: number) => {
      if (typeof o !== 'object' || o === null || Array.isArray(o)) {
        throw new OrderError(`batch ${this.seq} order ${i}: expected an order object`);
      }
      const r = o as Record<string, unknown>;
      if (r.side !== 'buy' && r.side !== 'sell') {
        throw new OrderError(`batch ${this.seq} order ${i}: side must be "buy" or "sell"`);
      }
      if (typeof r.mint !== 'string' || !PUBKEY_RE.test(r.mint)) {
        throw new OrderError(`batch ${this.seq} order ${i}: mint must be a base58 address`);
      }
      const amountKey = r.side === 'buy' ? 'quote_lamports' : 'token_amount';
      const amount = r[amountKey];
      if (typeof amount !== 'bigint' || amount < 0n || amount > 18_446_744_073_709_551_615n) {
        throw new OrderError(`batch ${this.seq} order ${i}: ${amountKey} must be a non-negative u64 bigint`);
      }
      const bps = r.max_slippage_bps;
      if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 10_000) {
        throw new OrderError(`batch ${this.seq} order ${i}: max_slippage_bps must be an integer 0..10000`);
      }
      let clientId: string;
      if (r.client_id !== undefined) {
        if (typeof r.client_id !== 'string' || !CLIENT_ID_RE.test(r.client_id)) {
          throw new OrderError(`batch ${this.seq} order ${i}: bad client_id`);
        }
        clientId = r.client_id;
      } else {
        do {
          clientId = `o${this.#next++}`;
        } while (this.#used.has(clientId) || taken.has(clientId));
      }
      taken.add(clientId);
      const base = { side: r.side as Side, client_id: clientId, mint: r.mint, max_slippage_bps: bps };
      return r.side === 'buy'
        ? { ...base, quote_lamports: amount.toString() }
        : { ...base, token_amount: amount.toString() };
    });
  }

  recordOrders(orders: readonly WireOrder[]): void {
    for (const o of orders) {
      this.#used.add(o.client_id);
      this.pending.set(o.client_id, { mint: o.mint, side: o.side });
    }
  }

  #newCurve(mint: Pubkey, created: number | null, slot: number): Curve {
    const curve: Curve = {
      mint,
      created_slot: created,
      virtual_token_reserves: 0n,
      virtual_quote_reserves: 0n,
      real_token_reserves: 0n,
      real_quote_reserves: 0n,
      reserves_slot: slot,
      complete: false,
    };
    this.curves.set(mint, curve);
    return curve;
  }

  #setAccount(account: Account): void {
    this.account = account;
    this.cash = BigInt(account.cash_lamports);
    this.positions.clear();
    for (const p of account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        this.positions.set(p.mint, { token_amount: tokens, cost_lamports: BigInt(p.cost_lamports) });
      }
    }
  }
}

export interface Bot {
  onHello?(state: BotState): void | Promise<void>;
  onBatch(state: BotState, batch: Batch): readonly OrderInput[] | void | null | undefined | Promise<readonly OrderInput[] | void | null | undefined>;
  onDone?(state: BotState, done: Done): void | Promise<void>;
}

/** Split a byte stream into newline-terminated lines (strict UTF-8). */
export async function* readLines(input: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts: Uint8Array[] = [];
  let size = 0;
  const take = (last: Uint8Array): string => {
    let bytes: Uint8Array = last;
    if (parts.length > 0) {
      bytes = new Uint8Array(size);
      let at = 0;
      for (const p of [...parts, last]) {
        bytes.set(p, at);
        at += p.byteLength;
      }
    }
    parts = [];
    size = 0;
    if (bytes.byteLength > 0 && bytes[bytes.byteLength - 1] === 0x0d) bytes = bytes.subarray(0, bytes.byteLength - 1);
    if (bytes.byteLength > MAX_HARNESS_LINE_BYTES) throw new ProtocolError('input line over 1 MiB');
    return decoder.decode(bytes);
  };
  for await (const chunk of input) {
    const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
    let start = 0;
    for (;;) {
      const nl = bytes.indexOf(0x0a, start);
      if (nl === -1) break;
      const piece = bytes.subarray(start, nl);
      size += piece.byteLength;
      if (size > MAX_HARNESS_LINE_BYTES) throw new ProtocolError('input line over 1 MiB');
      yield take(piece);
      start = nl + 1;
    }
    if (start < bytes.byteLength) {
      const rest = new Uint8Array(bytes.subarray(start));
      size += rest.byteLength;
      if (size > MAX_HARNESS_LINE_BYTES) throw new ProtocolError('input line over 1 MiB');
      parts.push(rest);
    }
  }
  if (size > 0) yield take(new Uint8Array(0));
}

/**
 * Speak agent-fun/replay/v2 on stdin/stdout until done, then resolve. Rejects
 * with ProtocolError / OrderError (or whatever a callback threw); unhandled,
 * that ends the process with exit code 1.
 */
export async function runBot(bot: Bot): Promise<{ state: BotState; done: Done; batches: number }> {
  const encoder = new TextEncoder();
  let state: BotState | null = null;
  let batches = 0;
  for await (const line of readLines(process.stdin)) {
    if (line.trim() === '') continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      throw new ProtocolError('input line is not JSON');
    }
    const type = typeof msg === 'object' && msg !== null && !Array.isArray(msg)
      ? (msg as { type?: unknown }).type
      : undefined;
    if (type === 'hello') {
      const hello = msg as Hello;
      if (state !== null) throw new ProtocolError('a second hello');
      if (hello.protocol !== PROTOCOL) throw new ProtocolError(`harness speaks ${hello.protocol}, this bot speaks ${PROTOCOL}`);
      state = new BotState(hello);
      await bot.onHello?.(state);
    } else if (type === 'batch') {
      const batch = msg as Batch;
      if (state === null) throw new ProtocolError('a batch before hello');
      state.applyBatch(batch);
      const orders = state.toOrders(await bot.onBatch(state, batch));
      const text = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
      if (encoder.encode(text).byteLength > MAX_BOT_LINE_BYTES) {
        throw new OrderError(`batch ${batch.seq}: reply over 64 KiB`);
      }
      state.recordOrders(orders);
      const ok = process.stdout.write(`${text}\n`);
      if (ok === false) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
      batches++;
    } else if (type === 'done') {
      const done = msg as Done;
      if (state === null) throw new ProtocolError('done before hello');
      state.applyDone(done);
      await bot.onDone?.(state, done);
      return { state, done, batches };
    } else {
      throw new ProtocolError(`unknown message type ${String(type)}`);
    }
  }
  throw new ProtocolError(state === null ? 'input ended before hello' : `input ended before done (after ${batches} batches)`);
}
