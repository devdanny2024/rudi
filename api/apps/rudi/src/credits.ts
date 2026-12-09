import { balance, envInt, extAcct, now, sysAcct, transfer, userAcct, env, type DB } from "@platform/core";
import type { Home } from "./homes.js";

/**
 * Credits are whole units on the shared ledger (asset RCR), held by the account that owns the home.
 *  - Monthly allowance: ext:rudi_allowance -> u:<owner>   (once per home per calendar month)
 *  - Top-ups (later, Flutterwave):  ext:rudi_topup -> u:<owner>
 *  - Use:  u:<owner> -> sys:credits_used
 * Simple commands that the rule engine understands are free. Only AI turns spend credits:
 *   credits = ceil(Claude cost in USD x RUDI_MARKUP / RUDI_CREDIT_USD), at least 1.
 * Markup and credit value are internal and never shown publicly.
 */
export const RCR = "RCR";
export const WELCOME_CREDITS = () => envInt("RUDI_WELCOME_CREDITS", 50);

export const creditBalance = (db: DB, ownerId: string) => Number(balance(db, userAcct(ownerId, RCR)));

export function grant(db: DB, ownerId: string, credits: number, ref: string, kind = "allowance") {
  if (credits <= 0) return;
  transfer(db, { ref, kind: `rudi_${kind}`, asset: RCR, from: extAcct(`rudi_${kind}`, RCR), to: userAcct(ownerId, RCR), amount: BigInt(credits) });
}

/** Give each home its monthly credits once per month (idempotent through the ledger ref). */
export function topUpMonthly(db: DB, home: Home, at = now()) {
  if (home.monthlyCredits <= 0) return false;
  const d = new Date(at);
  const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const r = transfer(db, {
    ref: `allowance:${home.id}:${month}`, kind: "rudi_allowance", asset: RCR,
    from: extAcct("rudi_allowance", RCR), to: userAcct(home.ownerId, RCR), amount: BigInt(home.monthlyCredits),
  });
  if (!r.duplicate) db.prepare("update homes set credits_reset_at = ? where id = ?").run(at, home.id);
  return !r.duplicate;
}

/** Charge up to what's there (never below zero); returns what was charged. */
export function spend(db: DB, ownerId: string, credits: number, ref: string) {
  const amount = Math.min(credits, creditBalance(db, ownerId));
  if (amount > 0) transfer(db, { ref, kind: "rudi_usage", asset: RCR, from: userAcct(ownerId, RCR), to: sysAcct("credits_used", RCR), amount: BigInt(amount) });
  return amount;
}

/** USD per million tokens: [input, output]. Cache reads cost 0.1x input, cache writes 1.25x input. */
const PRICES: Record<string, [number, number]> = {
  "claude-opus-5-5": [4, 20],
  "claude-haiku-5-5": [0.1, 0.5],
};
export type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };

export function costMicros(model: string, u: Usage) {
  const [i, o] = PRICES[model] ?? PRICES["claude-opus-5-5"];
  const usd = (u.input_tokens * i + u.output_tokens * o + (u.cache_read_input_tokens ?? 0) * i * 0.1 + (u.cache_creation_input_tokens ?? 0) * i * 1.25) / 1e6;
  return Math.round(usd * 1e6);
}

export function creditsFor(costUsdMicros: number) {
  const markup = Number(env("RUDI_MARKUP", "1"));
  const creditUsd = Number(env("RUDI_CREDIT_USD", "0.01"));
  return Math.max(1, Math.ceil((costUsdMicros / 1e6) * markup / creditUsd));
}
