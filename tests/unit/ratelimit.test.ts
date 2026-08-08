import { describe, it, expect, beforeEach, vi } from "vitest";

// The limiter reads its budgets at module load, so the env has to be set
// before the import and the module re-imported per configuration.
async function load(env: Record<string, string>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  return import("@/lib/ratelimit");
}

function reqFrom(ip: string): Request {
  return new Request("https://example.test/api/chat", {
    method: "POST",
    headers: { "x-forwarded-for": ip },
  });
}

describe("enforceRateLimit", () => {
  beforeEach(() => {
    delete process.env.RATE_LIMIT_UNITS_PER_MINUTE;
    delete process.env.RATE_LIMIT_GLOBAL_UNITS_PER_MINUTE;
  });

  it("passes traffic under the budget", async () => {
    const { enforceRateLimit, COST, resetRateLimit } = await load({
      RATE_LIMIT_UNITS_PER_MINUTE: "60",
      RATE_LIMIT_GLOBAL_UNITS_PER_MINUTE: "400",
    });
    resetRateLimit();
    expect(enforceRateLimit(reqFrom("1.1.1.1"), COST.guardedTurn)).toBeNull();
  });

  it("budgets model calls rather than requests", async () => {
    const { enforceRateLimit, COST, resetRateLimit } = await load({
      RATE_LIMIT_UNITS_PER_MINUTE: "28",
      RATE_LIMIT_GLOBAL_UNITS_PER_MINUTE: "0",
    });
    resetRateLimit();
    // Two guarded turns is 28 units and fits exactly; the third does not,
    // even though three requests is a trivial request count.
    expect(enforceRateLimit(reqFrom("2.2.2.2"), COST.guardedTurn)).toBeNull();
    expect(enforceRateLimit(reqFrom("2.2.2.2"), COST.guardedTurn)).toBeNull();
    const blocked = enforceRateLimit(reqFrom("2.2.2.2"), COST.guardedTurn);
    expect(blocked?.status).toBe(429);
    expect(blocked?.headers.get("retry-after")).toBeTruthy();
    // The budget is spent, so even a one-call request is refused.
    expect(enforceRateLimit(reqFrom("2.2.2.2"), COST.single)?.status).toBe(429);
  });

  it("lets many cheap calls through where one expensive call is refused", async () => {
    const { enforceRateLimit, COST, resetRateLimit } = await load({
      RATE_LIMIT_UNITS_PER_MINUTE: "13",
      RATE_LIMIT_GLOBAL_UNITS_PER_MINUTE: "0",
    });
    resetRateLimit();
    // A guarded turn costs 14 and cannot fit in a 13-unit budget at all.
    expect(enforceRateLimit(reqFrom("8.8.8.8"), COST.guardedTurn)?.status).toBe(429);
    // The same budget still affords thirteen single-call requests, which is
    // the point of weighting by model calls instead of counting requests.
    for (let i = 0; i < 13; i++) {
      expect(enforceRateLimit(reqFrom("8.8.8.8"), COST.single)).toBeNull();
    }
    expect(enforceRateLimit(reqFrom("8.8.8.8"), COST.single)?.status).toBe(429);
  });

  it("keeps clients independent", async () => {
    const { enforceRateLimit, COST, resetRateLimit } = await load({
      RATE_LIMIT_UNITS_PER_MINUTE: "14",
      RATE_LIMIT_GLOBAL_UNITS_PER_MINUTE: "0",
    });
    resetRateLimit();
    expect(enforceRateLimit(reqFrom("3.3.3.3"), COST.guardedTurn)).toBeNull();
    expect(enforceRateLimit(reqFrom("3.3.3.3"), COST.guardedTurn)?.status).toBe(429);
    // A different caller is unaffected by the first one's spend.
    expect(enforceRateLimit(reqFrom("4.4.4.4"), COST.guardedTurn)).toBeNull();
  });

  it("caps total instance spend even across many clients", async () => {
    const { enforceRateLimit, COST, resetRateLimit } = await load({
      RATE_LIMIT_UNITS_PER_MINUTE: "1000",
      RATE_LIMIT_GLOBAL_UNITS_PER_MINUTE: "28",
    });
    resetRateLimit();
    expect(enforceRateLimit(reqFrom("5.0.0.1"), COST.guardedTurn)).toBeNull();
    expect(enforceRateLimit(reqFrom("5.0.0.2"), COST.guardedTurn)).toBeNull();
    expect(enforceRateLimit(reqFrom("5.0.0.3"), COST.guardedTurn)?.status).toBe(429);
  });

  it("does not charge the shared budget for a client-limited request", async () => {
    const { enforceRateLimit, COST, resetRateLimit } = await load({
      RATE_LIMIT_UNITS_PER_MINUTE: "14",
      RATE_LIMIT_GLOBAL_UNITS_PER_MINUTE: "28",
    });
    resetRateLimit();
    expect(enforceRateLimit(reqFrom("6.0.0.1"), COST.guardedTurn)).toBeNull();
    // Same client, now over its own budget: refused without spending shared
    // budget, so a second caller still gets its full turn.
    expect(enforceRateLimit(reqFrom("6.0.0.1"), COST.guardedTurn)?.status).toBe(429);
    expect(enforceRateLimit(reqFrom("6.0.0.2"), COST.guardedTurn)).toBeNull();
  });

  it("is off when both budgets are zero, for local runs and the recorder", async () => {
    const { enforceRateLimit, COST, resetRateLimit } = await load({
      RATE_LIMIT_UNITS_PER_MINUTE: "0",
      RATE_LIMIT_GLOBAL_UNITS_PER_MINUTE: "0",
    });
    resetRateLimit();
    for (let i = 0; i < 50; i++) {
      expect(enforceRateLimit(reqFrom("7.7.7.7"), COST.guardedTurn)).toBeNull();
    }
  });
});
