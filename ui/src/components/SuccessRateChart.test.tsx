// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { HeartbeatRun } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SuccessRateChart } from "./ActivityCharts";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-04-20T12:00:00.000Z"));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const render = (ui: ReactNode) => flushSync(() => root.render(ui));
const run = (fields: Partial<HeartbeatRun>) =>
  ({ createdAt: new Date("2026-04-20T11:58:00.000Z"), errorCode: null, ...fields }) as HeartbeatRun;

describe("SuccessRateChart", () => {
  it("leaves runs handed off by a reassignment out of the success rate", () => {
    render(<SuccessRateChart activity={[{ date: "2026-04-20", succeeded: 9, failed: 1, recovered: 0, other: 10,
      handedOff: 10, total: 20, failedByErrorCode: { provider_quota: 1 } }]} />);

    expect(container.querySelector("[title='2026-04-20: 90% (9/10)']")).not.toBeNull();
  });

  it("leaves a raw run cancelled for a reassignment out of the success rate", () => {
    render(<SuccessRateChart runs={[
      run({ id: "run-success", status: "succeeded" }),
      run({ id: "run-handoff", status: "cancelled", errorCode: "issue_reassigned" }),
    ]} />);

    expect(container.querySelector("[title='2026-04-20: 100% (1/1)']")).not.toBeNull();
  });
});
