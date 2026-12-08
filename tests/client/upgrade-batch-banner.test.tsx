import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { UpgradeBatchBanner } from "../../client/components/dashboard/UpgradeBatchBanner";
import type { UpgradeBatchProgress } from "../../client/lib/updates";

function render(progress: Parameters<typeof UpgradeBatchBanner>[0]["progress"], running = false) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <UpgradeBatchBanner progress={progress} running={running} unavailable={false} />
    </MemoryRouter>,
  );
}

const systems = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, name: `host-${i + 1}`, status: i === 0 ? "failed" : "success" }));

const finished: UpgradeBatchProgress = {
  total: 9,
  finished: 9,
  failed: 1,
  startedAt: "2026-01-01 10:00:00",
  completedAt: "2026-01-01 10:15:30.000",
  systems,
};

describe("UpgradeBatchBanner", () => {
  test("shows the first systems with their status and folds the rest into a count", () => {
    const html = render(finished);
    expect(html).toContain("host-1");
    expect(html).toContain("host-6");
    expect(html).not.toContain("host-7");
    expect(html).toContain("+3 more");
    expect(html).toContain('href="/systems/1"');
    expect(html).toContain("host-1: Failed");
  });

  test("shows when the batch started, ended, and how long it took", () => {
    const html = render(finished);
    expect(html).toContain("Started ");
    expect(html).toContain("Ended ");
    expect(html).toContain("took 15m 30s");
  });

  test("shows only the start while the batch runs", () => {
    const html = render({ ...finished, finished: 4, completedAt: null }, true);
    expect(html).toContain("Started ");
    expect(html).not.toContain("Ended ");
    expect(html).not.toContain("took ");
  });

  test("shows only the counts while Upgrade All is being sent", () => {
    const html = render({ total: 3, finished: 0, failed: 0 }, true);
    expect(html).toContain("0 of 3 finished");
    expect(html).not.toContain("Started ");
    expect(html).not.toContain("<ul");
  });
});
