import { ApiError } from "./errors.js";
import { json, now, tx, type DB } from "./db.js";

/**
 * Double-entry ledger. Every movement of value is a transaction whose legs sum to zero per asset,
 * so money can only move between accounts, never appear or vanish. Account keys:
 *   u:<user>:<ASSET>          a user's spendable balance
 *   esc:<kind>:<id>:<ASSET>   funds held for an order, trade, withdrawal...
 *   sys:<name>:<ASSET>        platform revenue and treasury
 *   ext:<name>:<ASSET>        the outside world (payment processor, bank payouts); the only accounts allowed below zero
 * Amounts are bigint minor units (kobo for NGN, e8 for coins). `ref` makes every post idempotent.
 */
export type Leg = { account: string; asset: string; delta: bigint };

export const userAcct = (userId: string, asset: string) => `u:${userId}:${asset}`;
export const escrowAcct = (kind: string, id: string, asset: string) => `esc:${kind}:${id}:${asset}`;
export const sysAcct = (name: string, asset: string) => `sys:${name}:${asset}`;
export const extAcct = (name: string, asset: string) => `ext:${name}:${asset}`;
const allowsNegative = (key: string) => key.startsWith("ext:");

export class InsufficientFunds extends ApiError {
  constructor(public account?: string) {
    super(409, "insufficient_funds", "Insufficient balance.");
  }
}

function accountId(db: DB, key: string, asset: string): number {
  const row = db.prepare("select id, asset from ledger_accounts where key = ?").get(key) as { id: number; asset: string } | undefined;
  if (row) {
    if (row.asset !== asset) throw new Error(`ledger: account ${key} holds ${row.asset}, not ${asset}`);
    return row.id;
  }
  return Number(db.prepare("insert into ledger_accounts (key, asset, allow_negative) values (?, ?, ?)").run(key, asset, allowsNegative(key) ? 1 : 0).lastInsertRowid);
}

/** Post a balanced transaction. Returns duplicate=true (and changes nothing) if `ref` was already posted. */
export function post(db: DB, p: { ref: string; kind: string; legs: Leg[]; meta?: unknown }): { id: number; duplicate: boolean } {
  return tx(db, () => {
    const prior = db.prepare("select id from ledger_txns where ref = ?").get(p.ref) as { id: number } | undefined;
    if (prior) return { id: prior.id, duplicate: true };

    if (p.legs.length < 2) throw new Error("ledger: a transaction needs at least two legs");
    const sums = new Map<string, bigint>();
    for (const l of p.legs) {
      if (l.delta === 0n) throw new Error("ledger: zero-value leg");
      sums.set(l.asset, (sums.get(l.asset) ?? 0n) + l.delta);
    }
    for (const [asset, s] of sums) if (s !== 0n) throw new Error(`ledger: ${p.ref} is unbalanced by ${s} ${asset}`);

    const id = Number(db.prepare("insert into ledger_txns (ref, kind, at, meta) values (?, ?, ?, ?)").run(p.ref, p.kind, now(), p.meta === undefined ? null : json(p.meta)).lastInsertRowid);
    const addEntry = db.prepare("insert into ledger_entries (txn_id, account_id, delta) values (?, ?, ?)");
    const bump = db.prepare("update ledger_accounts set balance = balance + ? where id = ?");
    for (const l of p.legs) {
      const acct = accountId(db, l.account, l.asset);
      try {
        bump.run(l.delta, acct);
      } catch (e) {
        if ((e as { code?: string }).code === "SQLITE_CONSTRAINT_CHECK") throw new InsufficientFunds(l.account);
        throw e;
      }
      addEntry.run(id, acct, l.delta);
    }
    return { id, duplicate: false };
  });
}

/** Shorthand for the common single-asset transfer. */
export function transfer(db: DB, p: { ref: string; kind: string; asset: string; from: string; to: string; amount: bigint; meta?: unknown }) {
  if (p.amount <= 0n) throw new Error("ledger: transfer amount must be positive");
  return post(db, { ref: p.ref, kind: p.kind, meta: p.meta, legs: [{ account: p.from, asset: p.asset, delta: -p.amount }, { account: p.to, asset: p.asset, delta: p.amount }] });
}

export function balance(db: DB, key: string): bigint {
  const r = db.prepare("select balance from ledger_accounts where key = ?").safeIntegers(true).get(key) as { balance: bigint } | undefined;
  return r?.balance ?? 0n;
}

export type HistoryRow = { id: number; ref: string; kind: string; delta: bigint; at: number; meta: unknown };

export function history(db: DB, key: string, limit = 50, beforeId?: number): HistoryRow[] {
  const rows = db.prepare(
    `select e.id, t.ref, t.kind, e.delta, t.at, t.meta from ledger_entries e
       join ledger_accounts a on a.id = e.account_id join ledger_txns t on t.id = e.txn_id
      where a.key = ? and (? is null or e.id < ?) order by e.id desc limit ?`,
  ).safeIntegers(true).all(key, beforeId ?? null, beforeId ?? null, limit) as { id: bigint; ref: string; kind: string; delta: bigint; at: bigint; meta: string | null }[];
  return rows.map((r) => ({ id: Number(r.id), ref: r.ref, kind: r.kind, delta: r.delta, at: Number(r.at), meta: r.meta ? JSON.parse(r.meta) : null }));
}

/** Integrity check: per asset everything nets to zero, and each cached balance equals its entries. */
export function reconcile(db: DB) {
  const perAsset = db.prepare("select asset, sum(balance) as total from ledger_accounts group by asset").safeIntegers(true).all() as { asset: string; total: bigint }[];
  const drift = db.prepare(
    `select a.key, a.balance as cached, coalesce((select sum(delta) from ledger_entries where account_id = a.id), 0) as actual
       from ledger_accounts a`,
  ).safeIntegers(true).all() as { key: string; cached: bigint; actual: bigint }[];
  const mismatches = drift.filter((d) => d.cached !== d.actual).map((d) => d.key);
  const unbalanced = perAsset.filter((a) => a.total !== 0n).map((a) => a.asset);
  return { ok: mismatches.length === 0 && unbalanced.length === 0, unbalanced, mismatches };
}
