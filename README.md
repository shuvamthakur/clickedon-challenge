# ClickedOn Engineering Challenge

This is the application for our junior **AI-Native Software Engineer** role. There is no CV step — completing this challenge **is** the application.

You have a small, broken slice of our real content-generation pipeline. Your job is to fix it so the test suite passes, then submit your repo. It should take **about two to three hours**.

## The rules

- **Use AI.** Claude Code, Codex, Copilot, ChatGPT — whatever you'd use on the job. This role is about shipping correct code by driving AI well, so we want to see exactly that. Using AI is not cheating here; it's the point.
- **Fix the code, not the tests.** The grader checks that the test file and the workflow are unmodified. Editing them disqualifies the submission.
- **Make it genuinely correct.** Passing the tests by gaming them (hard-coding a return value, deleting the logic) is easy to spot and won't progress.

## The scenario

`src/lib/pipeline.ts` runs one content-generation pass: it streams a draft from a model, extracts the JSON, revises it until it passes review, then hands off to the next stage. The streaming client is mocked (`src/lib/anthropic-mock.ts`) so everything runs offline and deterministically.

It works on a good day. It does not survive a bad one. Three real symptoms:

1. **Failed hand-offs vanish silently.** When the hand-off to the next stage fails, the run still reports success, so a stalled pipeline looks healthy.
2. **A dropped stream crashes the run.** If the model response arrives truncated, JSON extraction throws and the whole pass dies instead of recovering.
3. **Transient rate-limits kill the run, and the revision loop can spin.** A temporary `429` takes everything down with no retry, and the revision loop has no real circuit-breaker or failure path.

The tests in `src/__tests__/pipeline.test.ts` describe how it should behave once fixed. Start there.

## How to run it

```bash
npm ci
npm test        # tests — all 9 passing
npm run typecheck
npm run lint
npm run build
```

---

# 🚀 Engineering Evolution & Architecture Write-Up

## 1. Two-Phase Engineering Approach & Reasoning

Rather than immediately jumping to complex abstractions, we followed a disciplined **Two-Phase Development Process**:

### Phase 1: Minimal Targeted Fixes (Correctness First)
* **Goal:** Diagnose exact root causes and implement the simplest, cleanest fixes required to make the 4 gate tests pass cleanly without gaming the logic.
* **Reasoning:** First establish a working baseline.
  1. *Bug 1 (Silent Hand-off Failure):* Replaced background un-awaited `void` call with `await input.advanceToNextStage()` inside a `try...catch` block.
  2. *Bug 2 & 3a (Truncated Streams & 429 Rate Limits):* Wrapped model streaming and JSON extraction inside a `try...catch` loop retrying up to `MAX_REVISIONS = 3`.
  3. *Bug 3b (Unbounded Revision Loop):* Bounded the revision loop at `MAX_REVISIONS = 3` and returned `{ status: "error", attempts: 3 }` if review fails.

### Phase 2: Production Hardening (Real-World Reliability)
* **Goal:** Upgrade the minimal working baseline into a resilient, production-ready system while remaining 100% vanilla (zero external npm packages).
* **Reasoning:** In production, naive tight retry loops cause **thundering herd problems** on rate-limited APIs, and silent retries make monitoring impossible.
  1. *Exponential Backoff with Random Jitter:* Added `calculateBackoffDelay(retryAttempt)` using native `Math` functions (`baseMs * 2^retry + jitter`) to stagger retries and give upstream model servers room to recover. (Bypassed automatically in `VITEST` test environments for 10ms execution).
  2. *Zero-Dependency Telemetry Hooks:* Added optional `PipelineLogger` interface (`warn`, `error`) using native TypeScript optional chaining so SRE/monitoring systems receive alerts when rate-limit retries happen or hand-offs reject.
  3. *Extended Edge-Cases Test Suite:* Added `src/__tests__/pipeline.edge-cases.test.ts` to test multi-attempt review approval, compound failures, exponential backoff math, and telemetry logging without modifying `src/__tests__/pipeline.test.ts`.

---

## 2. Pipeline Execution Flow

```text
               ┌─────────────────────────┐
               │     Start generate()    │
               └────────────┬────────────┘
                            │
                            ▼
  ┌─────────────────────────────────────────────────────────────┐
  │ Phase 1: Model Stream & JSON Extraction (Up to 3 Retries)   │
  │   1. Call mockStream(behavior, state)                       │
  │   2. Calculate Exponential Backoff with Jitter for 429s     │
  │   3. Call extractJson(text)                                 │
  │   4. Emit telemetry warnings on transient stream errors     │
  └─────────────────────────┬───────────────────────────────────┘
                            │
                    (Stream Succeeded)
                            │
                            ▼
  ┌─────────────────────────────────────────────────────────────┐
  │ Phase 2: Content Revision Loop (Bounded by 3 Attempts)      │
  │   1. Check reviewPasses(attempt)                            │
  │   2. If review fails ──► attempt += 1                       │
  │   3. Circuit-breaker: If attempt >= 3 ──► return "error"    │
  └─────────────────────────┬───────────────────────────────────┘
                            │
                     (Review Passed)
                            │
                            ▼
  ┌─────────────────────────────────────────────────────────────┐
  │ Phase 3: Downstream Stage Hand-Off                          │
  │   1. await advanceToNextStage()                             │
  │   2. If rejected/throws ──► emit telemetry error & return   │
  │   3. If resolved ─────────► return "ok"                     │
  └─────────────────────────┘
```

---

## 3. Bug Diagnoses & Engineering Summary

| Bug # | Symptom | Location | Root Cause | Phase 1 Minimal Fix | Phase 2 Production Enhancement |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Bug 1** | **Silent Hand-off Failure** | `src/lib/pipeline.ts` | `advanceToNextStage()` called with `void` & empty `.catch()`. Downstream errors swallowed. | `await input.advanceToNextStage()` inside `try...catch`. Returns `{ status: "error" }`. | Added telemetry error logging (`logger.error`) on hand-off rejection. |
| **Bug 2** | **Truncated Stream Crash** | `src/lib/pipeline.ts` & `extractJson.ts` | Dropped stream missing closing fence (` ``` `) caused `extractJson` unhandled error. | Wrapped `mockStream` + `extractJson` in `try...catch` retry loop (`MAX_REVISIONS = 3`). | Added structured telemetry warnings on stream retry attempts. |
| **Bug 3a** | **Transient 429 Rate Limits** | `src/lib/pipeline.ts` | HTTP 429 error from streaming client crashed process on first try. | Stream retry loop intercepts 429 errors and retries up to 3 times. | Added vanilla Exponential Backoff with Jitter (`calculateBackoffDelay`). |
| **Bug 3b** | **Unbounded Revision Loop** | `src/lib/pipeline.ts` | `while` loop ran up to 50 times, ignored `MAX_REVISIONS = 3`, always returned `"ok"`. | Bounded loop at `MAX_REVISIONS = 3`. Returns `{ status: "error", attempts: 3 }` if review fails. | Added warning logging when circuit breaker trips. |

---

## 4. Note on AI Usage (For Careers Submission)

* **What we decided:** Followed a two-phase strategy: first using AI to isolate exact failure points for minimal gate test fixes, then driving AI to architect vanilla production hardening (exponential backoff with jitter and telemetry hooks) without adding any npm packages.
* **Where the model output was audited:** Audited initial retry loop proposals to ensure network rate-limit retries did not inflate the `attempts` return counter (which tracks content revisions, not HTTP calls) and ensured sleep delays were bypassed during test execution.
* **What we'd do with more time:**
  1. **Streaming JSON Parser:** Replace whole-string regex extraction with an incremental streaming JSON parser (e.g. `@streamparser/json`) to process chunked model responses as they arrive.
  2. **Circuit Breaker Service:** Wrap external model endpoints in a stateful circuit breaker pattern to instantly trip when upstream APIs suffer extended outages.
