import { expect, it } from "vitest";
import { continuesAutomatically } from "../continuation-cause.js";
import { classifyAdapterFailureForRecovery, classifyContinuationFailure } from "./service.js";

it("does not retry a claude spend limit", () => {
  const run = { errorCode: "claude_spend_limit", error: "You've hit your monthly spend limit", resultJson: null };
  expect(classifyAdapterFailureForRecovery(run)).toBeNull();
  expect(classifyContinuationFailure(run as never)).toMatchObject({ kind: "non_retryable", maxAttempts: 0 });
  // Also when the failed run was itself a recovery run, which the assigned-work sweep would continue.
  const recoveryRun = { ...run, status: "failed", retryOfRunId: "previous", scheduledRetryReason: null, contextSnapshot: null };
  expect(continuesAutomatically({ ...recoveryRun, errorCode: "claude_transient_upstream" })).toBe(true);
  expect(continuesAutomatically(recoveryRun)).toBe(false);
});
