import { describe, it, expect } from "vitest";
import { generate, calculateBackoffDelay } from "../lib/pipeline";

describe("Production Edge Cases & Telemetry — Content Generation Pipeline", () => {
  it("Edge Case 1: correctly tracks multi-attempt review approval (passes on revision attempt 2)", async () => {
    let reviewCalls = 0;
    const res = await generate({
      behavior: "ok",
      advanceToNextStage: async () => {},
      reviewPasses: (attempt: number) => {
        reviewCalls++;
        return attempt === 2;
      },
    });

    expect(res.status).toBe("ok");
    expect(res.attempts).toBe(2);
    expect(reviewCalls).toBe(3);
  });

  it("Edge Case 2: handles compound failure (stream truncation recovery followed by hand-off rejection)", async () => {
    const res = await generate({
      behavior: "truncate-once",
      advanceToNextStage: async () => {
        throw new Error("Downstream CMS offline");
      },
      reviewPasses: () => true,
    });

    expect(res.status).toBe("error");
    expect(res.attempts).toBe(0);
  });

  it("Edge Case 3: surfaces hand-off error after multiple revision retries", async () => {
    const res = await generate({
      behavior: "ok",
      advanceToNextStage: async () => {
        throw new Error("Publishing queue rejected payload");
      },
      reviewPasses: (attempt: number) => attempt >= 2,
    });

    expect(res.status).toBe("error");
    expect(res.attempts).toBe(2);
  });

  it("Edge Case 4: exponential backoff delay increases with retries and respects maximum cap", () => {
    const delay0 = calculateBackoffDelay(0, 50, 1000);
    const delay1 = calculateBackoffDelay(1, 50, 1000);
    const delay10 = calculateBackoffDelay(10, 50, 1000);

    expect(delay0).toBeGreaterThanOrEqual(50); // 50ms + jitter
    expect(delay1).toBeGreaterThanOrEqual(100); // 100ms + jitter
    expect(delay10).toBeLessThanOrEqual(1000); // Capped at 1000ms max
  });

  it("Edge Case 5: logs telemetry warnings and errors when optional logger is provided", async () => {
    const warnings: string[] = [];
    const errors: string[] = [];

    const res = await generate({
      behavior: "truncate-once",
      advanceToNextStage: async () => {
        throw new Error("Next stage down");
      },
      reviewPasses: () => true,
      logger: {
        warn: (msg) => warnings.push(msg),
        error: (msg) => errors.push(msg),
      },
    });

    expect(res.status).toBe("error");
    expect(warnings.length).toBe(1); // 1 warning logged on truncated stream retry #1
    expect(errors.length).toBe(1); // 1 error logged on hand-off rejection
  });
});
