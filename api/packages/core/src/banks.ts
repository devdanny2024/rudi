// Major Nigerian banks and fintechs (Flutterwave bank codes). Confirm against the processor's live bank list before launch.
export const BANKS: { code: string; name: string }[] = [
  { code: "044", name: "Access Bank" }, { code: "058", name: "Guaranty Trust Bank" }, { code: "033", name: "United Bank for Africa" },
  { code: "057", name: "Zenith Bank" }, { code: "011", name: "First Bank of Nigeria" }, { code: "070", name: "Fidelity Bank" },
  { code: "032", name: "Union Bank" }, { code: "232", name: "Sterling Bank" }, { code: "221", name: "Stanbic IBTC Bank" },
  { code: "035", name: "Wema Bank" }, { code: "076", name: "Polaris Bank" }, { code: "214", name: "FCMB" },
  { code: "050", name: "Ecobank Nigeria" }, { code: "082", name: "Keystone Bank" }, { code: "999992", name: "OPay" },
  { code: "999991", name: "PalmPay" }, { code: "50211", name: "Kuda Bank" }, { code: "50515", name: "Moniepoint MFB" },
];

const tokens = (s: string) => s.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter((t) => t.length > 1);

/** Does the bank account holder look like the same person as the user? Needs two shared name parts (one if the name has one). */
export function nameMatches(userName: string, accountName: string) {
  const a = tokens(userName), b = new Set(tokens(accountName));
  if (!a.length || !b.size) return false;
  const shared = a.filter((t) => b.has(t)).length;
  return shared >= Math.min(2, a.length);
}
