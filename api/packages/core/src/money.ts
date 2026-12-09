// NGN is handled in kobo (integer minor units). Coin amounts are decimals with 8 places, stored as integers (e8).
export const KOBO = 100n;

export const naira = (n: number | bigint) => BigInt(Math.round(Number(n))) * KOBO;
export const formatNaira = (kobo: bigint | number) => "₦" + (Number(kobo) / 100).toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 });

/** "0.00125" -> 125000n (scale 8). Rejects more precision than the scale, negatives and junk. */
export function parseDecimal(s: string, scale = 8): bigint {
  if (!/^\d{1,18}(\.\d{1,18})?$/.test(s)) throw new Error("invalid amount");
  const [i, f = ""] = s.split(".");
  if (f.length > scale) throw new Error("too many decimal places");
  return BigInt(i! + f.padEnd(scale, "0"));
}

/** 125000n -> "0.00125000" (fixed scale, so clients can display it directly). */
export function formatDecimal(v: bigint, scale = 8): string {
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(scale + 1, "0");
  return `${neg ? "-" : ""}${s.slice(0, -scale)}.${s.slice(-scale)}`;
}

/** Integer percentage/basis-point math, rounded half up. bps: 200 = 2%. */
export const bps = (amount: bigint, basis: number) => (amount * BigInt(basis) + 5000n) / 10000n;
