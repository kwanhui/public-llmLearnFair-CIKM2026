// Spend guard for the public demo endpoints.
//
// Every LLM route on this deployment is unauthenticated, and a guarded turn
// fans out to fourteen model calls, so an unattended scripted caller is a
// billing problem long before it is a load problem. The limiter therefore
// budgets *model calls*, not requests: a counterfactual swap costs one unit
// and a full guarded turn costs fourteen, so one budget bounds spend no
// matter which endpoint is hit.
//
// Two deliberate limits on what this can promise:
//
//   1. State is per instance and in memory. Serverless spreads traffic across
//      instances, so a determined caller gets roughly (limit x instances).
//      That is enough to stop casual abuse and accidental loops, and it is
//      not a substitute for a hard ceiling. Set a monthly budget on the
//      provider API key; that is the only guarantee. To make this durable,
//      swap the Map for Upstash Redis and keep the same call sites.
//   2. Nothing is persisted. Client keys are a hash of the forwarded IP with
//      a per-process salt, held in memory and evicted on expiry, so the
//      demo's "no learner data is persisted" promise still holds.
import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";

/** Model calls each endpoint costs, used to weight the budget. */
export const COST = {
  /** classifier + reply + twelve audit probes, plus a possible rectifier. */
  guardedTurn: 14,
  /** twelve probes plus a possible rectifier. */
  audit: 13,
  /** a single generation. */
  single: 1,
} as const;

const WINDOW_MS = 60_000;

// 0 disables the limiter, which is what local development and the screencast
// recorder want. Defaults are generous: a human clicking through the demo
// spends well under 60 units a minute.
const PER_CLIENT = num(process.env.RATE_LIMIT_UNITS_PER_MINUTE, 60);
const GLOBAL = num(process.env.RATE_LIMIT_GLOBAL_UNITS_PER_MINUTE, 400);

function num(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

interface Bucket {
  spent: number;
  resetAt: number;
}

const clients = new Map<string, Bucket>();
let globalBucket: Bucket = { spent: 0, resetAt: 0 };

// Per process, so a key cannot be correlated across deployments or rebuilt
// from an IP by anyone reading this code.
const SALT = randomBytes(16).toString("hex");

function clientKey(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for") ?? "";
  const ip = fwd.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "unknown";
  return createHash("sha256").update(SALT).update(ip).digest("hex").slice(0, 16);
}

function take(bucket: Bucket, cost: number, limit: number, now: number): boolean {
  if (now >= bucket.resetAt) {
    bucket.spent = 0;
    bucket.resetAt = now + WINDOW_MS;
  }
  if (bucket.spent + cost > limit) return false;
  bucket.spent += cost;
  return true;
}

// Expiry is lazy, so a burst of unique clients would otherwise grow the map
// for the life of the instance.
function evictExpired(now: number): void {
  if (clients.size < 5_000) return;
  for (const [key, bucket] of clients) {
    if (now >= bucket.resetAt) clients.delete(key);
  }
}

/**
 * Charges `cost` model calls against the per-client and per-instance budgets.
 * Returns a 429 response when either is exhausted, or null to proceed.
 */
export function enforceRateLimit(req: Request, cost: number): NextResponse | null {
  if (PER_CLIENT === 0 && GLOBAL === 0) return null;
  const now = Date.now();
  evictExpired(now);

  if (GLOBAL > 0 && !take(globalBucket, cost, GLOBAL, now)) {
    return tooMany(globalBucket, now, "the demo is busy");
  }
  if (PER_CLIENT > 0) {
    const key = clientKey(req);
    const bucket = clients.get(key) ?? { spent: 0, resetAt: 0 };
    clients.set(key, bucket);
    if (!take(bucket, cost, PER_CLIENT, now)) {
      // Refund the global charge: this request never reaches the model, so
      // holding it against the shared budget would penalise everyone else.
      globalBucket.spent = Math.max(0, globalBucket.spent - cost);
      return tooMany(bucket, now, "too many requests from this client");
    }
  }
  return null;
}

function tooMany(bucket: Bucket, now: number, reason: string): NextResponse {
  const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  return NextResponse.json(
    { error: `Rate limit reached: ${reason}. Try again shortly.` },
    { status: 429, headers: { "retry-after": String(retryAfter) } },
  );
}

/** Test seam: drops all counters. */
export function resetRateLimit(): void {
  clients.clear();
  globalBucket = { spent: 0, resetAt: 0 };
}
