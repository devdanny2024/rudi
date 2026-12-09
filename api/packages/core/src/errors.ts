import { ZodError, type ZodTypeAny, type z } from "zod";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export const badRequest = (msg: string, code = "bad_request", details?: unknown) => new ApiError(400, code, msg, details);
export const unauthorized = (msg = "Please log in.") => new ApiError(401, "unauthorized", msg);
export const forbidden = (msg = "You can't do that.", code = "forbidden") => new ApiError(403, code, msg);
export const notFound = (what = "Not found") => new ApiError(404, "not_found", what);
export const conflict = (msg: string, code = "conflict") => new ApiError(409, code, msg);
export const tooMany = (retryAfter: number) => new ApiError(429, "rate_limited", `Too many attempts. Try again in ${retryAfter}s.`, { retryAfter });

/** Validate untrusted input; the message names the first bad field. */
export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  throw validationError(r.error);
}

export function validationError(e: ZodError) {
  const first = e.issues[0];
  const where = first?.path.join(".") || "request";
  return new ApiError(400, "validation", `${where}: ${first?.message ?? "invalid"}`, e.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
}
