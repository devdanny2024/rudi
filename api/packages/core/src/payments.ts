import type { Hono } from "hono";
import { audit, notify } from "./audit.js";
import { env, isProd } from "./config.js";
import { safeEqual, randomId } from "./crypto.js";
import { now, tx, type DB } from "./db.js";
import { ApiError, conflict, notFound } from "./errors.js";
import type { AppEnv } from "./http.js";
import { extAcct, transfer, userAcct } from "./ledger.js";

export type Verification = { status: "successful" | "failed" | "pending"; amountKobo: number; currency: string; providerRef: string };

export interface PaymentProvider {
  name: "flutterwave" | "mock" | "none";
  createCheckout(p: { txRef: string; amountKobo: number; email: string; name: string; redirectUrl: string; title: string; meta?: Record<string, unknown> }): Promise<{ url: string }>;
  /** Ask the processor itself. The only source of truth: never trust redirect query strings or webhook bodies. */
  verify(p: { txRef: string; providerId?: string }): Promise<Verification | null>;
  webhookValid(headers: Headers): boolean;
}

export type Topup = {
  id: string; user_id: string; tx_ref: string; amount: number; status: "pending" | "settled" | "failed" | "mismatch";
  provider: string; provider_ref: string | null; purpose: string; order_id: string | null; created_at: number; settled_at: number | null;
};

export type PaymentHooks = {
  /** Runs once, after the wallet has been credited. Errors are logged, never undo the credit. */
  onSettled?: (db: DB, topup: Topup) => void | Promise<void>;
};

// ---------- Flutterwave "Standard": they host the page (card, bank transfer, USSD), so card data never reaches us.

export function flutterwave(): PaymentProvider {
  const base = env("FLW_BASE_URL", "https://api.flutterwave.com").replace(/\/$/, "");
  const call = async <T>(path: string, init?: RequestInit) => {
    const res = await fetch(base + path, {
      ...init,
      headers: { authorization: `Bearer ${env("FLW_SECRET_KEY")}`, "content-type": "application/json", ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(20_000),
    });
    const j = (await res.json().catch(() => null)) as { status: string; message: string; data: T } | null;
    if (!j) throw new Error(`Flutterwave returned ${res.status} with no JSON body`);
    return j;
  };
  return {
    name: "flutterwave",
    async createCheckout(p) {
      const r = await call<{ link: string }>("/v3/payments", {
        method: "POST",
        body: JSON.stringify({
          tx_ref: p.txRef, amount: p.amountKobo / 100, currency: "NGN", redirect_url: p.redirectUrl,
          customer: { email: p.email, name: p.name }, customizations: { title: p.title },
          payment_options: "card,banktransfer,ussd", meta: p.meta,
        }),
      });
      if (r.status !== "success" || !r.data?.link) throw new Error(r.message || "Flutterwave refused to create the payment link");
      return { url: r.data.link };
    },
    async verify({ txRef, providerId }) {
      type Tx = { id: number | string; amount: number; currency: string; status: string };
      const r = providerId
        ? await call<Tx | null>(`/v3/transactions/${encodeURIComponent(providerId)}/verify`)
        : await call<Tx | null>(`/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`);
      if (r.status !== "success" || !r.data) return null;
      const t = r.data;
      return { status: t.status === "successful" ? "successful" : t.status === "failed" ? "failed" : "pending", amountKobo: Math.round(t.amount * 100), currency: t.currency, providerRef: String(t.id) };
    },
    webhookValid: (h) => !!env("FLW_SECRET_HASH") && !!h.get("verif-hash") && safeEqual(h.get("verif-hash")!, env("FLW_SECRET_HASH")),
  };
}

/** Production with no processor configured yet: signing up and browsing work, taking payment doesn't (and nothing is faked). */
export const noPayments: PaymentProvider = {
  name: "none",
  async createCheckout() { throw new Error("no payment processor configured"); },
  async verify() { return null; },
  webhookValid: () => false,
};

// ---------- Mock: development and tests only. Refuses to exist in production.

export function mockProvider(publicUrl = "http://localhost:4000") {
  if (isProd()) throw new Error("The mock payment provider cannot be used in production");
  const paid = new Map<string, number>();
  const amounts = new Map<string, number>();
  const p: PaymentProvider & { markPaid(txRef: string, amountKobo?: number): void; amounts: Map<string, number> } = {
    name: "mock",
    amounts,
    async createCheckout({ txRef, amountKobo }) {
      amounts.set(txRef, amountKobo);
      return { url: `${publicUrl}/dev/pay/${txRef}` };
    },
    async verify({ txRef }) {
      const amount = paid.get(txRef);
      return amount === undefined ? { status: "pending", amountKobo: amounts.get(txRef) ?? 0, currency: "NGN", providerRef: `mock-${txRef}` } : { status: "successful", amountKobo: amount, currency: "NGN", providerRef: `mock-${txRef}` };
    },
    webhookValid: (h) => h.get("verif-hash") === "mock-hash",
    markPaid(txRef, amountKobo) {
      paid.set(txRef, amountKobo ?? amounts.get(txRef) ?? 0);
    },
  };
  return p;
}

export function providerFromEnv(publicUrl: string): PaymentProvider {
  const want = env("PAYMENT_PROVIDER") || (env("FLW_SECRET_KEY") ? "flutterwave" : isProd() ? "none" : "mock");
  if (want === "none") return noPayments;
  if (want === "flutterwave") {
    if (!env("FLW_SECRET_KEY")) throw new Error("PAYMENT_PROVIDER=flutterwave needs FLW_SECRET_KEY");
    if (isProd() && !env("FLW_SECRET_HASH")) throw new Error("FLW_SECRET_HASH is required in production (webhook signature)");
    return flutterwave();
  }
  return mockProvider(publicUrl);
}

// ---------- top-ups

export async function startTopup(db: DB, provider: PaymentProvider, p: {
  user: { id: string; email: string; name: string }; amountKobo: number; redirectUrl: string; purpose?: string; orderId?: string; title: string;
}) {
  const id = randomId("tpu");
  const txRef = `tx_${id.slice(4)}`;
  db.prepare("insert into topups (id, user_id, tx_ref, amount, provider, purpose, order_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, p.user.id, txRef, p.amountKobo, provider.name, p.purpose ?? "wallet", p.orderId ?? null, now());
  try {
    const { url } = await provider.createCheckout({ txRef, amountKobo: p.amountKobo, email: p.user.email, name: p.user.name, redirectUrl: p.redirectUrl, title: p.title, meta: { user_id: p.user.id, purpose: p.purpose ?? "wallet" } });
    return { id, txRef, url };
  } catch (e) {
    db.prepare("update topups set status = 'failed' where id = ?").run(id);
    console.error("[payments] checkout creation failed", String(e));
    throw new ApiError(502, "payment_unavailable", "We couldn't start the payment. Try again in a moment.");
  }
}

export const getTopup = (db: DB, txRef: string) => db.prepare("select * from topups where tx_ref = ?").get(txRef) as Topup | undefined;

/** Idempotent: webhook, redirect and polling can all call this for the same payment. */
export async function settleTopup(db: DB, provider: PaymentProvider, hooks: PaymentHooks, txRef: string, providerId?: string): Promise<Topup | undefined> {
  const t = getTopup(db, txRef);
  if (!t || t.status === "settled") return t;
  const v = await provider.verify({ txRef, providerId });
  if (!v || v.status === "pending") return t;
  if (v.status === "failed") {
    db.prepare("update topups set status = 'failed', provider_ref = ? where tx_ref = ? and status = 'pending'").run(v.providerRef, txRef);
    return getTopup(db, txRef);
  }
  if (v.currency !== "NGN" || v.amountKobo < t.amount) {
    db.prepare("update topups set status = 'mismatch', provider_ref = ? where tx_ref = ? and status = 'pending'").run(v.providerRef, txRef);
    audit(db, null, "payment.mismatch", txRef, { expected: t.amount, got: v.amountKobo, currency: v.currency });
    return getTopup(db, txRef);
  }
  const credited = tx(db, () => {
    const done = db.prepare("update topups set status = 'settled', provider_ref = ?, settled_at = ? where tx_ref = ? and status = 'pending'").run(v.providerRef, now(), txRef);
    if (!done.changes) return false;
    transfer(db, { ref: `topup:${txRef}`, kind: "topup", asset: "NGN", from: extAcct("psp", "NGN"), to: userAcct(t.user_id, "NGN"), amount: BigInt(t.amount), meta: { label: "Wallet top-up", txRef } });
    return true;
  });
  const settled = getTopup(db, txRef)!;
  if (credited) {
    notify(db, t.user_id, "wallet.credited", "Payment received", `₦${(t.amount / 100).toLocaleString("en-NG")} was added to your wallet.`, { txRef });
    try { await hooks.onSettled?.(db, settled); } catch (e) { console.error("[payments] onSettled hook failed", e); }
  }
  return settled;
}

export function paymentRoutes(app: Hono<AppEnv>, db: DB, o: { provider: PaymentProvider; hooks?: PaymentHooks; returnUrl: string }) {
  const hooks = o.hooks ?? {};

  app.post("/webhooks/flutterwave", async (c) => {
    if (!o.provider.webhookValid(c.req.raw.headers)) return c.json({ error: { code: "bad_signature", message: "Bad signature." } }, 401);
    const evt = (await c.req.json().catch(() => null)) as { data?: { tx_ref?: string; id?: number | string } } | null;
    const ref = evt?.data?.tx_ref;
    if (ref) await settleTopup(db, o.provider, hooks, ref, evt?.data?.id !== undefined ? String(evt.data.id) : undefined);
    return c.json({ ok: true });
  });

  // Where the processor sends the customer back to. We re-verify before saying anything, then bounce to the app/site.
  app.get("/payments/callback", async (c) => {
    const ref = c.req.query("tx_ref") ?? "";
    const t = await settleTopup(db, o.provider, hooks, ref, c.req.query("transaction_id"));
    const status = !t ? "unknown" : t.status === "settled" ? "ok" : t.status === "pending" ? "pending" : "failed";
    const u = new URL(o.returnUrl);
    u.searchParams.set("ref", ref);
    u.searchParams.set("status", status);
    return c.redirect(u.toString());
  });

  if (o.provider.name === "mock") {
    const mock = o.provider as ReturnType<typeof mockProvider>;
    app.get("/dev/pay/:ref", (c) => {
      const t = getTopup(db, c.req.param("ref"));
      if (!t) throw notFound();
      return c.html(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="font-family:system-ui;max-width:420px;margin:15vh auto;padding:0 20px">
        <h2>Test payment</h2><p>Pay ₦${(t.amount / 100).toLocaleString()} (no real money moves).</p>
        <form method=post action="/dev/pay/${t.tx_ref}"><button style="font-size:18px;padding:12px 24px">Pay now</button></form></body>`);
    });
    app.post("/dev/pay/:ref", async (c) => {
      const t = getTopup(db, c.req.param("ref"));
      if (!t) throw notFound();
      mock.markPaid(t.tx_ref);
      return c.redirect(`/payments/callback?tx_ref=${t.tx_ref}&status=successful`, 303);
    });
  }
}

export const requireOwnTopup = (db: DB, txRef: string, userId: string) => {
  const t = getTopup(db, txRef);
  if (!t || t.user_id !== userId) throw notFound("No such payment.");
  return t;
};
export { conflict };
