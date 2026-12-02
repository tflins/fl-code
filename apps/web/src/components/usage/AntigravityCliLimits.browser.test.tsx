import { EnvironmentId, type AntigravityCliUsageResult } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

const { readUsage } = vi.hoisted(() => ({ readUsage: vi.fn() }));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: () => readUsage,
}));

import { AntigravityCliLimits } from "./AntigravityCliLimits";

it("checks quota only when asked and clears the prior reading when signed out", async () => {
  const checkedAt = "2026-12-02T10:00:00.000Z";
  const environmentId = EnvironmentId.make("desk");
  readUsage
    .mockReset()
    .mockResolvedValueOnce(
      AsyncResult.success<AntigravityCliUsageResult>({
        status: "ready",
        limits: {
          checkedAt,
          windows: [
            { id: "gemini-weekly", kind: "weekly", label: "Gemini · Weekly", usedPercent: 25 },
          ],
        },
      }),
    )
    .mockResolvedValueOnce(
      AsyncResult.success<AntigravityCliUsageResult>({ status: "signInRequired" }),
    );
  await using screen = await render(
    <AntigravityCliLimits environmentId={environmentId} now={Date.parse(checkedAt)} />,
  );
  const refresh = screen.getByRole("button", { name: "Refresh Antigravity quota" });
  await expect.element(refresh).toBeVisible();
  expect(readUsage).not.toHaveBeenCalled();
  await refresh.click();
  await expect
    .element(screen.getByRole("img", { name: "Gemini · Weekly: 75% left" }))
    .toBeVisible();
  expect(readUsage).toHaveBeenCalledExactlyOnceWith({ environmentId, input: {} });
  await refresh.click();
  await expect
    .element(screen.getByText("Open agy in Terminal and sign in, then refresh here."))
    .toBeVisible();
  await expect.element(screen.getByRole("img", { name: /Gemini/ })).not.toBeInTheDocument();
});
