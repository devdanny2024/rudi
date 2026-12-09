import type { Hono } from "hono";
import { z } from "zod";
import { audit, notify } from "./audit.js";
import { BANKS, nameMatches } from "./banks.js";
import { randomId } from "./crypto.js";
import { now, tx, type DB } from "./db.js";
import { badRequest, conflict, forbidden, notFound } from "./errors.js";
import { body, query, type AppEnv, type AuthUser } from "./http.js";
import { authMiddleware } from "./auth.js";
import { balance, extAcct, escrowAcct, history, post, sysAcct, transfer, userAcct } from "./ledger.js";
import { startTopup, requireOwnTopup, type PaymentProvider } from "./payments.js";
import { formatNaira } from "./money.js";

export type WalletConfig = {
  provider: PaymentProvider;
  /** Where the processor sends customers after paying (our /payments/callback). */
  callbackUrl: string;
  title: string;
  minTopupKobo?: number; maxTopupKobo?: number;
  minWithdrawKobo?: number; dailyWithdrawCapKobo?: number;
  /** Flat fee charged on top of each withdrawal, in kobo. Read per request so staff can change it. */
  withdrawFeeKobo?: () => number;
  /** Throw to refuse a withdrawal (KYC tier, daily limits...). Runs before any money moves. */
  beforeWithdraw?: (user: AuthUser, amountKobo: number) => void;
  /** Runs inside the same transaction that holds the money. */
  onWithdrawRequested?: (user: AuthUser, amountKobo: number) => void;
};

type WithdrawalRow = { id: string; user_id: string; amount: number; fee: number; bank_account_id: string; status: string; note: string | null; payout_ref: string | null; created_at: number; reviewed_at: number | null };

export function walletRoutes(app: Hono<AppEnv>, db: DB, cfg: WalletConfig) {
  const { required, verified, role } = authMiddleware(db);
  const minTopup = cfg.minTopupKobo ?? 10_000; // ₦100
  const maxTopup = cfg.maxTopupKobo ?? 500_000_000; // ₦5m
  const minWithdraw = cfg.minWithdrawKobo ?? 100_000; // ₦1,000
  const dailyCap = cfg.dailyWithdrawCapKobo ?? 200_000_000; // ₦2m

  app.get("/wallet", required, (c) => {
    const u = c.get("user");
    const acct = userAcct(u.id, "NGN");
    const before = c.req.query("before") ? Number(c.req.query("before")) : undefined;
    return c.json({
      balanceKobo: Number(balance(db, acct)),
      history: history(db, acct, 30, before).map((h) => ({ id: h.id, kind: h.kind, amountKobo: Number(h.delta), at: h.at, label: (h.meta as { label?: string } | null)?.label ?? h.kind })),
    });
  });

  app.post("/wallet/topups", required, verified, async (c) => {
    const u = c.get("user");
    const { amountKobo } = await body(c, z.object({ amountKobo: z.number().int().min(minTopup).max(maxTopup) }));
    const t = await startTopup(db, cfg.provider, { user: u, amountKobo, redirectUrl: cfg.callbackUrl, title: cfg.title });
    return c.json({ ref: t.txRef, checkoutUrl: t.url }, 201);
  });

  app.get("/wallet/topups/:ref", required, (c) => {
    const t = requireOwnTopup(db, c.req.param("ref"), c.get("user").id);
    return c.json({ ref: t.tx_ref, status: t.status, amountKobo: t.amount, orderId: t.order_id });
  });

  // ---- bank accounts

  app.get("/banks", (c) => c.json({ banks: BANKS }));

  app.get("/bank-accounts", required, (c) => {
    const rows = db.prepare("select id, bank_code, bank_name, account_number, account_name, name_match from bank_accounts where user_id = ? order by created_at").all(c.get("user").id) as
      { id: string; bank_code: string; bank_name: string; account_number: string; account_name: string; name_match: number }[];
    return c.json({ accounts: rows.map((r) => ({ id: r.id, bankCode: r.bank_code, bankName: r.bank_name, accountNumber: r.account_number, accountName: r.account_name, nameMatch: !!r.name_match })) });
  });

  app.post("/bank-accounts", required, verified, async (c) => {
    const u = c.get("user");
    const input = await body(c, z.object({ bankCode: z.string(), accountNumber: z.string().regex(/^\d{10}$/, "account numbers have 10 digits"), accountName: z.string().trim().min(3).max(100) }));
    const bank = BANKS.find((b) => b.code === input.bankCode);
    if (!bank) throw badRequest("Pick a bank from the list.", "bad_bank");
    const count = (db.prepare("select count(*) n from bank_accounts where user_id = ?").get(u.id) as { n: number }).n;
    if (count >= 5) throw conflict("You can save up to 5 bank accounts.", "too_many_accounts");
    const id = randomId("bnk");
    try {
      db.prepare("insert into bank_accounts (id, user_id, bank_code, bank_name, account_number, account_name, name_match, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, u.id, bank.code, bank.name, input.accountNumber, input.accountName, nameMatches(u.name, input.accountName) ? 1 : 0, now());
    } catch {
      throw conflict("That bank account is already saved.", "duplicate_account");
    }
    return c.json({ id, nameMatch: nameMatches(u.name, input.accountName) }, 201);
  });

  app.delete("/bank-accounts/:id", required, (c) => {
    const u = c.get("user");
    const pending = db.prepare("select 1 from withdrawals where bank_account_id = ? and status = 'pending'").get(c.req.param("id"));
    if (pending) throw conflict("This account has a withdrawal in progress.");
    const r = db.prepare("delete from bank_accounts where id = ? and user_id = ?").run(c.req.param("id"), u.id);
    if (!r.changes) throw notFound();
    return c.json({ ok: true });
  });

  // ---- withdrawals: money leaves the wallet at request time, and staff approve the payout

  app.post("/withdrawals", required, verified, async (c) => {
    const u = c.get("user");
    const input = await body(c, z.object({ amountKobo: z.number().int().min(minWithdraw), bankAccountId: z.string() }));
    const bank = db.prepare("select id from bank_accounts where id = ? and user_id = ?").get(input.bankAccountId, u.id);
    if (!bank) throw notFound("Bank account not found.");
    cfg.beforeWithdraw?.(u, input.amountKobo);
    const fee = cfg.withdrawFeeKobo?.() ?? 0;
    const day = now() - 24 * 3600_000;
    const used = (db.prepare("select coalesce(sum(amount), 0) s from withdrawals where user_id = ? and status != 'rejected' and created_at > ?").get(u.id, day) as { s: number }).s;
    if (used + input.amountKobo > dailyCap) throw forbidden(`Daily withdrawal limit is ${formatNaira(dailyCap)}.`, "daily_limit");
    const id = randomId("wdr");
    tx(db, () => {
      db.prepare("insert into withdrawals (id, user_id, amount, fee, bank_account_id, created_at) values (?, ?, ?, ?, ?, ?)").run(id, u.id, input.amountKobo, fee, input.bankAccountId, now());
      transfer(db, { ref: `wd:${id}:hold`, kind: "withdrawal_hold", asset: "NGN", from: userAcct(u.id, "NGN"), to: escrowAcct("wd", id, "NGN"), amount: BigInt(input.amountKobo + fee), meta: { label: "Withdrawal requested" } });
      cfg.onWithdrawRequested?.(u, input.amountKobo);
    });
    return c.json({ id, status: "pending", feeKobo: fee }, 201);
  });

  app.get("/withdrawals", required, (c) => {
    const rows = db.prepare("select * from withdrawals where user_id = ? order by created_at desc limit 50").all(c.get("user").id) as WithdrawalRow[];
    return c.json({ withdrawals: rows.map((r) => ({ id: r.id, amountKobo: r.amount, feeKobo: r.fee, status: r.status, createdAt: r.created_at, note: r.note })) });
  });

  // ---- staff

  app.get("/admin/withdrawals", role("admin"), (c) => {
    const { status } = query(c, z.object({ status: z.enum(["pending", "paid", "rejected"]).default("pending") }));
    const rows = db.prepare(
      `select w.*, u.email, u.name, b.bank_name, b.account_number, b.account_name, b.name_match
         from withdrawals w join users u on u.id = w.user_id join bank_accounts b on b.id = w.bank_account_id
        where w.status = ? order by w.created_at`,
    ).all(status) as (WithdrawalRow & { email: string; name: string; bank_name: string; account_number: string; account_name: string; name_match: number })[];
    return c.json({ withdrawals: rows.map((r) => ({ id: r.id, amountKobo: r.amount, feeKobo: r.fee, status: r.status, createdAt: r.created_at, user: { email: r.email, name: r.name }, bank: { name: r.bank_name, accountNumber: r.account_number, accountName: r.account_name, nameMatch: !!r.name_match } })) });
  });

  /** Approve = staff sent the transfer (from the bank/processor dashboard) and recorded its reference. */
  app.post("/admin/withdrawals/:id/approve", role("admin"), async (c) => {
    const { payoutRef } = await body(c, z.object({ payoutRef: z.string().trim().min(3).max(100) }));
    const id = c.req.param("id");
    const w = db.prepare("select * from withdrawals where id = ?").get(id) as WithdrawalRow | undefined;
    if (!w) throw notFound();
    if (w.status !== "pending") throw conflict("Already handled.");
    tx(db, () => {
      db.prepare("update withdrawals set status = 'paid', reviewed_by = ?, reviewed_at = ?, payout_ref = ? where id = ?").run(c.get("user").id, now(), payoutRef, id);
      post(db, { ref: `wd:${id}:paid`, kind: "withdrawal_paid", meta: { label: "Withdrawal to bank", payoutRef }, legs: [
        { account: escrowAcct("wd", id, "NGN"), asset: "NGN", delta: -BigInt(w.amount + w.fee) },
        { account: extAcct("payout", "NGN"), asset: "NGN", delta: BigInt(w.amount) },
        ...(w.fee ? [{ account: sysAcct("fees", "NGN"), asset: "NGN", delta: BigInt(w.fee) }] : []),
      ] });
      audit(db, c.get("user").id, "withdrawal.approve", id, { payoutRef });
      notify(db, w.user_id, "withdrawal.paid", "Withdrawal sent", `${formatNaira(w.amount)} is on its way to your bank.`, { id });
    });
    return c.json({ ok: true });
  });

  app.post("/admin/withdrawals/:id/reject", role("admin"), async (c) => {
    const { note } = await body(c, z.object({ note: z.string().trim().min(3).max(300) }));
    const id = c.req.param("id");
    const w = db.prepare("select * from withdrawals where id = ?").get(id) as WithdrawalRow | undefined;
    if (!w) throw notFound();
    if (w.status !== "pending") throw conflict("Already handled.");
    tx(db, () => {
      db.prepare("update withdrawals set status = 'rejected', reviewed_by = ?, reviewed_at = ?, note = ? where id = ?").run(c.get("user").id, now(), note, id);
      transfer(db, { ref: `wd:${id}:refund`, kind: "withdrawal_refund", asset: "NGN", from: escrowAcct("wd", id, "NGN"), to: userAcct(w.user_id, "NGN"), amount: BigInt(w.amount + w.fee), meta: { label: "Withdrawal returned" } });
      audit(db, c.get("user").id, "withdrawal.reject", id, { note });
      notify(db, w.user_id, "withdrawal.rejected", "Withdrawal returned", note, { id });
    });
    return c.json({ ok: true });
  });
}
