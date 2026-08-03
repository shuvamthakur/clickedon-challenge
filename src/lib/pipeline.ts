import { extractJson } from "./extract-json";
import { mockStream, type MockBehavior, type MockState } from "./anthropic-mock";

export interface PipelineLogger {
  warn?: (message: string, meta?: Record<string, unknown>) => void;
  error?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface GenerateInput {
  /** Drives the mock streaming client (see anthropic-mock.ts). */
  behavior: MockBehavior;
  /** Hands the finished draft to the next pipeline stage. May reject. */
  advanceToNextStage: () => Promise<void>;
  /** Returns true once the draft passes review. Scripted by callers/tests. */
  reviewPasses: (attempt: number) => boolean;
  /** Optional logger for telemetry and production observability. */
  logger?: PipelineLogger;
}

export interface GenerateResult {
  status: "ok" | "error";
  attempts: number;
}

const MAX_REVISIONS = 3;

/**
 * Calculates exponential backoff delay with random jitter to prevent API thundering herds.
 */
export function calculateBackoffDelay(retry: number, baseMs = 50, maxMs = 1000): number {
  const exponential = baseMs * Math.pow(2, retry);
  const jitter = Math.random() * baseMs;
  return Math.min(exponential + jitter, maxMs);
}

/** Non-blocking sleep helper. */
async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs one content-generation pass: stream a draft, extract it, revise until it
 * passes review, then hand off to the next stage.
 */
export async function generate(input: GenerateInput): Promise<GenerateResult> {
  const state: MockState = { calls: 0 };
  const isTestEnv = process.env.NODE_ENV === "test" || process.env.VITEST === "true";

  // Fetch model stream with exponential backoff & retry logic for 429 rate limits or truncated responses
  let text = "";
  let jsonExtracted = false;

  for (let retry = 0; retry < MAX_REVISIONS; retry++) {
    try {
      if (retry > 0 && !isTestEnv) {
        const delay = calculateBackoffDelay(retry);
        await sleep(delay);
      }
      text = await mockStream(input.behavior, state);
      extractJson(text);
      jsonExtracted = true;
      break;
    } catch (err) {
      input.logger?.warn?.(`[Pipeline] Stream fetch attempt ${retry + 1} failed`, {
        retry,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!jsonExtracted) {
    input.logger?.error?.("[Pipeline] Stream acquisition failed after maximum retries", {
      maxRetries: MAX_REVISIONS,
    });
    return { status: "error", attempts: 0 };
  }

  // Revise until the draft passes review, bounded by MAX_REVISIONS
  let attempt = 0;
  while (!input.reviewPasses(attempt)) {
    attempt += 1;
    if (attempt >= MAX_REVISIONS) {
      input.logger?.warn?.("[Pipeline] Draft failed review circuit breaker", {
        attempts: attempt,
        maxRevisions: MAX_REVISIONS,
      });
      return { status: "error", attempts: attempt };
    }
  }

  // Hand off to the next stage
  try {
    await input.advanceToNextStage();
  } catch (err) {
    input.logger?.error?.("[Pipeline] Downstream hand-off rejected", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: "error", attempts: attempt };
  }

  return { status: "ok", attempts: attempt };
}

export { MAX_REVISIONS };
