import assert from "node:assert/strict";
import { test } from "node:test";
import { authRoutes, clientIp, createApp, noPayments, ensureAdmin, mockProvider, outbox, paymentRoutes, walletRoutes, balance, post, reconcile, transfer, userAcct, extAcct, InsufficientFunds, totpAt, newTotpSecret, seal, open, parseDecimal, formatDecimal, nameMatches } from "../src/index.js";
import { client, testDb } from "../src/testing.js";

function setup() {
  const db = testDb();
  const app = createApp();
  const provider = mockProvider();
  authRoutes(app, db, { appName: "Test" });
  paymentRoutes(app, db, { provider, returnUrl: "http://app.test/done" });
  walletRoutes(app, db, { provider, callbackUrl: "http://api.test/payments/callback", title: "Test" });
  return { db, app, provider, api: client(app) };
}

async function signup(api: ReturnType<typeof client>, email = "ada@example.com", name = "Ada Okafor") {
  const r = await api.post("/auth/signup", { email, password: "correct horse 9", name });
  assert.equal(r.status, 201);
  const code = outbox.at(-1)!.text.match(/\b(\d{6})\b/)![1];
  assert.equal((await api.post("/auth/verify-email", { code }, r.data.token)).status, 200);
  return { token: r.data.token as string, id: r.data.user.id as string };
}

test("ledger: balanced, idempotent, never overdraws", () => {
  const { db } = setup();
  const a = userAcct("a", "NGN"), b = userAcct("b", "NGN");
  transfer(db, { ref: "fund", kind: "t", asset: "NGN", from: extAcct("psp", "NGN"), to: a, amount: 1000n });
  assert.equal(balance(db, a), 1000n);
  assert.equal(transfer(db, { ref: "fund", kind: "t", asset: "NGN", from: extAcct("psp", "NGN"), to: a, amount: 1000n }).duplicate, true);
  assert.equal(balance(db, a), 1000n, "replayed ref must not double-credit");
  assert.throws(() => transfer(db, { ref: "over", kind: "t", asset: "NGN", from: a, to: b, amount: 1001n }), InsufficientFunds);
  assert.equal(balance(db, a), 1000n, "failed post leaves nothing behind");
  assert.throws(() => post(db, { ref: "bad", kind: "t", legs: [{ account: a, asset: "NGN", delta: -5n }, { account: b, asset: "NGN", delta: 4n }] }), /unbalanced/);
  // multi-asset swap in one atomic transaction
  transfer(db, { ref: "fundbtc", kind: "t", asset: "BTC", from: extAcct("chain", "BTC"), to: userAcct("b", "BTC"), amount: 50n });
  post(db, { ref: "swap", kind: "swap", legs: [
    { account: a, asset: "NGN", delta: -400n }, { account: b, asset: "NGN", delta: 400n },
    { account: userAcct("b", "BTC"), asset: "BTC", delta: -10n }, { account: userAcct("a", "BTC"), asset: "BTC", delta: 10n },
  ] });
  assert.equal(balance(db, a), 600n);
  assert.equal(balance(db, userAcct("a", "BTC")), 10n);
  assert.throws(() => transfer(db, { ref: "mix", kind: "t", asset: "BTC", from: userAcct("b", "BTC"), to: a, amount: 1n }), /holds NGN/, "an account holds one asset only");
  assert.deepEqual(reconcile(db), { ok: true, unbalanced: [], mismatches: [] });
});

test("money, crypto and name helpers", () => {
  assert.equal(parseDecimal("0.00125"), 125000n);
  assert.equal(formatDecimal(125000n), "0.00125000");
  assert.throws(() => parseDecimal("1.123456789"));
  assert.throws(() => parseDecimal("-1"));
  assert.equal(open(seal("secret login")), "secret login");
  assert.notEqual(seal("x"), seal("x"));
  assert.equal(nameMatches("Ada Okafor", "OKAFOR ADA CHIOMA"), true);
  assert.equal(nameMatches("Ada Okafor", "John Bello"), false);
  assert.equal(totpAt("JBSWY3DPEHPK3PXP", 59_000).length, 6);
});

test("auth: signup, verify, login, lockout, reset, 2fa", async () => {
  const { api } = setup();
  const s = await signup(api);
  assert.equal((await api.get("/auth/me", s.token)).data.user.emailVerified, true);
  assert.equal((await api.post("/auth/signup", { email: "ADA@example.com", password: "another pass 1", name: "Dup" })).data.error.code, "email_taken");
  assert.equal((await api.post("/auth/signup", { email: "x@example.com", password: "password", name: "Weak" })).status, 400);

  const ok = await api.post("/auth/login", { email: "ada@example.com", password: "correct horse 9" });
  assert.equal(ok.status, 200);
  assert.equal((await api.post("/auth/login", { email: "nobody@example.com", password: "whatever12" })).status, 401);
  for (let i = 0; i < 5; i++) await api.post("/auth/login", { email: "ada@example.com", password: "wrong-password" });
  assert.equal((await api.post("/auth/login", { email: "ada@example.com", password: "correct horse 9" })).status, 423, "locked after 5 failures");

  // reset flow also unlocks and logs out other sessions
  await api.post("/auth/forgot", { email: "ada@example.com" });
  const code = outbox.at(-1)!.text.match(/\b(\d{6})\b/)![1];
  assert.equal((await api.post("/auth/reset", { email: "ada@example.com", code: "000000", password: "brand new pass 2" })).status, 400);
  assert.equal((await api.post("/auth/reset", { email: "ada@example.com", code, password: "brand new pass 2" })).status, 200);
  assert.equal((await api.get("/auth/me", s.token)).status, 401, "old sessions are revoked");
  assert.equal((await api.post("/auth/reset", { email: "ada@example.com", code, password: "reuse the code 3" })).status, 400, "codes are single use");

  const login = await api.post("/auth/login", { email: "ada@example.com", password: "brand new pass 2" });
  const tok = login.data.token;
  const setup2 = await api.post("/auth/2fa/setup", {}, tok);
  assert.equal((await api.post("/auth/2fa/enable", { code: totpAt(setup2.data.secret, Date.now()) }, tok)).status, 200);
  assert.equal((await api.post("/auth/login", { email: "ada@example.com", password: "brand new pass 2" })).data.error.code, "2fa_required");
  assert.equal((await api.post("/auth/login", { email: "ada@example.com", password: "brand new pass 2", code: "123456" })).data.error.code, "2fa_invalid");
  assert.equal((await api.post("/auth/login", { email: "ada@example.com", password: "brand new pass 2", code: totpAt(setup2.data.secret, Date.now()) })).status, 200);
});

test("verification code has a limited number of guesses", async () => {
  const { api } = setup();
  const r = await api.post("/auth/signup", { email: "g@example.com", password: "correct horse 9", name: "Guess Er" });
  const real = outbox.at(-1)!.text.match(/\b(\d{6})\b/)![1];
  for (let i = 0; i < 5; i++) await api.post("/auth/verify-email", { code: real === "111111" ? "222222" : "111111" }, r.data.token);
  assert.equal((await api.post("/auth/verify-email", { code: real }, r.data.token)).status, 400, "correct code rejected after the attempt budget is spent");
});

test("top-up: verified with the processor, idempotent, amount-checked", async () => {
  const { api, provider, db } = setup();
  const u = await signup(api);
  const t = await api.post("/wallet/topups", { amountKobo: 500_000 }, u.token);
  assert.equal(t.status, 201);
  const ref = t.data.ref as string;
  assert.equal((await api.get(`/wallet/topups/${ref}`, u.token)).data.status, "pending");

  // a webhook with a bad signature, or for an unpaid ref, credits nothing
  assert.equal((await api.post("/webhooks/flutterwave", { data: { tx_ref: ref } }, undefined, { "verif-hash": "nope" })).status, 401);
  await api.post("/webhooks/flutterwave", { data: { tx_ref: ref, status: "successful" } }, undefined, { "verif-hash": "mock-hash" });
  assert.equal(balance(db, userAcct(u.id, "NGN")), 0n, "webhook body alone is never trusted");

  provider.markPaid(ref);
  for (let i = 0; i < 3; i++) await api.post("/webhooks/flutterwave", { data: { tx_ref: ref } }, undefined, { "verif-hash": "mock-hash" });
  assert.equal(balance(db, userAcct(u.id, "NGN")), 500_000n, "credited exactly once despite replays");
  assert.equal((await api.get("/wallet", u.token)).data.balanceKobo, 500_000);

  // underpayment is flagged, not credited
  const t2 = await api.post("/wallet/topups", { amountKobo: 900_000 }, u.token);
  provider.markPaid(t2.data.ref, 100);
  await api.get(`/payments/callback?tx_ref=${t2.data.ref}`);
  assert.equal((await api.get(`/wallet/topups/${t2.data.ref}`, u.token)).data.status, "mismatch");
  assert.equal(balance(db, userAcct(u.id, "NGN")), 500_000n);

  // another user can't read my payment
  const other = await signup(api, "bob@example.com", "Bob Smith");
  assert.equal((await api.get(`/wallet/topups/${ref}`, other.token)).status, 404);
  assert.equal(reconcile(db).ok, true);
});

test("unverified accounts cannot move money", async () => {
  const { api } = setup();
  const r = await api.post("/auth/signup", { email: "u@example.com", password: "correct horse 9", name: "Un Verified" });
  const t = await api.post("/wallet/topups", { amountKobo: 500_000 }, r.data.token);
  assert.equal(t.data.error.code, "email_unverified");
});

test("withdrawals: held immediately, staff approve or return", async () => {
  const { api, provider, db } = setup();
  ensureAdmin(db, "admin@example.com", "admin pass 12345");
  const admin = (await api.post("/auth/login", { email: "admin@example.com", password: "admin pass 12345" })).data.token;
  const u = await signup(api);
  const t = await api.post("/wallet/topups", { amountKobo: 5_000_000 }, u.token);
  provider.markPaid(t.data.ref);
  await api.get(`/payments/callback?tx_ref=${t.data.ref}`);

  const bank = await api.post("/bank-accounts", { bankCode: "058", accountNumber: "0123456789", accountName: "OKAFOR ADA" }, u.token);
  assert.equal(bank.data.nameMatch, true);
  assert.equal((await api.post("/withdrawals", { amountKobo: 50_000, bankAccountId: bank.data.id }, u.token)).status, 400, "below the minimum");
  assert.equal((await api.post("/withdrawals", { amountKobo: 100_000_000, bankAccountId: bank.data.id }, u.token)).data.error.code, "insufficient_funds");

  const w = await api.post("/withdrawals", { amountKobo: 2_000_000, bankAccountId: bank.data.id }, u.token);
  assert.equal(balance(db, userAcct(u.id, "NGN")), 3_000_000n);
  assert.equal((await api.get("/admin/withdrawals", u.token)).status, 403, "customers can't see the queue");
  assert.equal((await api.get("/admin/withdrawals", admin)).data.withdrawals.length, 1);
  assert.equal((await api.post(`/admin/withdrawals/${w.data.id}/approve`, { payoutRef: "FLW-TRF-1" }, admin)).status, 200);
  assert.equal((await api.post(`/admin/withdrawals/${w.data.id}/approve`, { payoutRef: "FLW-TRF-2" }, admin)).status, 409);

  const w2 = await api.post("/withdrawals", { amountKobo: 1_000_000, bankAccountId: bank.data.id }, u.token);
  await api.post(`/admin/withdrawals/${w2.data.id}/reject`, { note: "Name mismatch on the account" }, admin);
  assert.equal(balance(db, userAcct(u.id, "NGN")), 3_000_000n, "rejected withdrawal is returned in full");
  assert.equal(reconcile(db).ok, true);
});

test("no payment processor configured: top-ups refuse cleanly and credit nothing", async () => {
  const db = testDb();
  const app = createApp();
  authRoutes(app, db, { appName: "Test" });
  paymentRoutes(app, db, { provider: noPayments, returnUrl: "http://app.test/done" });
  walletRoutes(app, db, { provider: noPayments, callbackUrl: "http://api.test/payments/callback", title: "Test" });
  const api = client(app);
  const u = await signup(api);
  const t = await api.post("/wallet/topups", { amountKobo: 500_000 }, u.token);
  assert.equal(t.status, 502);
  assert.equal(t.data.error.code, "payment_unavailable");
  assert.equal(balance(db, userAcct(u.id, "NGN")), 0n);
  assert.equal((await api.post("/webhooks/flutterwave", { data: { tx_ref: "x" } }, undefined, { "verif-hash": "anything" })).status, 401);
});

test("client address: the last forwarded hop, or a visitor address proven by the shared secret", () => {
  const h = (o: Record<string, string>) => new Headers(o);
  assert.equal(clientIp(h({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" })), "203.0.113.9", "a spoofed first entry is ignored");
  assert.equal(clientIp(h({})), "unknown");
  process.env.TRUSTED_PROXY_SECRET = "s3cret-value";
  try {
    assert.equal(clientIp(h({ "x-client-ip": "41.1.1.1", "x-proxy-secret": "s3cret-value", "x-forwarded-for": "76.76.1.1" })), "41.1.1.1");
    assert.equal(clientIp(h({ "x-client-ip": "41.1.1.1", "x-proxy-secret": "wrong", "x-forwarded-for": "76.76.1.1" })), "76.76.1.1", "no proof, no trust");
  } finally { delete process.env.TRUSTED_PROXY_SECRET; }
});
