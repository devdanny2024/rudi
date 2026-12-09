export const isProd = () => process.env.NODE_ENV === "production";
export const env = (name: string, fallback = "") => process.env[name] ?? fallback;
export const envInt = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== undefined && process.env[name] !== "" ? v : fallback;
};
