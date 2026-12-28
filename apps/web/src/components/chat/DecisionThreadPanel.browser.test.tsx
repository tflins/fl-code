import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2Decision } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { DecisionThreadPanel } from "./DecisionThreadPanel";

vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const source = Atom.make(null);
  const deletedSource = Atom.make({ title: "Deleted source", deletedAt: "2026-11-13T00:00:00Z" });
  const command = { permissionAtom: () => allowed };
  return {
    environmentThreadShells: {
      threadShellAtom: (ref: ScopedThreadRef) =>
        ref.threadId === "thread-source-deleted" ? deletedSource : source,
    },
    threadEnvironment: {
      confirmDecision: command,
      cancelDecision: command,
      reopenDecision: command,
    },
  };
});
const submitDecision = vi.hoisted(() =>
  vi.fn(async (_input: unknown) => ({ _tag: "Success", value: {} })),
);
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => submitDecision }));

const threadRef = {
  environmentId: EnvironmentId.make("environment-decision-panel"),
  threadId: ThreadId.make("thread-decision-panel"),
};
const now = DateTime.makeUnsafe("2026-11-13T00:00:00Z");

function panel(
  status: OrchestrationV2Decision["status"],
  {
    cancellationNotified = true,
    sourceDeleted = false,
    options,
    recommendation,
  }: Pick<OrchestrationV2Decision, "cancellationNotified" | "options" | "recommendation"> & {
    readonly sourceDeleted?: boolean;
  } = {},
) {
  return (
    <AppAtomRegistryProvider>
      <DecisionThreadPanel
        threadRef={threadRef}
        decision={{
          sourceThreadId: ThreadId.make(sourceDeleted ? "thread-source-deleted" : "thread-source"),
          question: "How long should usage records be retained?",
          status,
          revision: 2,
          createdAt: now,
          updatedAt: now,
          finalAnswer: "Keep records for 30 days.",
          cancellationNotified,
          ...(options === undefined ? {} : { options }),
          ...(recommendation === undefined ? {} : { recommendation }),
        }}
      />
    </AppAtomRegistryProvider>
  );
}

it("wraps long options inside the panel and sends the edited option only after confirmation", async () => {
  submitDecision.mockClear();
  const optionText = `保留记录，使用以下规则完成归档。${"ArchivePolicy".repeat(20)}`;
  const container = document.createElement("div");
  container.style.width = "360px";
  await using screen = await render(panel("discussing", { options: [optionText] }), { container });
  const option = screen.getByRole("button", { name: optionText });
  const panelBounds = screen
    .getByRole("region", { name: "Decision" })
    .element()
    .getBoundingClientRect();
  expect(option.element().getBoundingClientRect().right).toBeLessThan(panelBounds.right);

  await userEvent.click(option);
  const answer = screen.getByRole("textbox", { name: "Final decision" });
  await expect.element(answer).toHaveValue(optionText);
  expect(submitDecision).not.toHaveBeenCalled();

  await userEvent.fill(answer, "Keep records for 90 days.");
  await userEvent.click(screen.getByRole("button", { name: "Confirm and return" }));
  expect(submitDecision).toHaveBeenCalledExactlyOnceWith({
    environmentId: threadRef.environmentId,
    input: expect.objectContaining({
      threadId: threadRef.threadId,
      expectedRevision: 2,
      answer: "Keep records for 90 days.",
    }),
  });
});

it("shows the current recommendation while preserving the user's draft across updates", async () => {
  submitDecision.mockClear();
  const initialOption = "Keep records for 30 days.";
  const options = [initialOption];
  await using screen = await render(panel("discussing", { options }));
  const answer = screen.getByRole("textbox", { name: "Final decision" });
  await userEvent.fill(answer, "Keep records for 60 days.");
  const recommendation = { answer: "Keep records for 90 days.", reason: "An audit needs them." };
  await screen.rerender(panel("discussing", { options, recommendation }));
  await expect.element(screen.getByText(recommendation.reason)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: initialOption })).not.toBeInTheDocument();
  await expect.element(answer).toHaveValue("Keep records for 60 days.");
  await userEvent.click(screen.getByRole("button", { name: recommendation.answer }));
  await expect.element(answer).toHaveValue(recommendation.answer);

  await screen.rerender(
    panel("discussing", {
      options,
      recommendation: { answer: null, reason: "The audit was cancelled." },
    }),
  );
  await expect.element(screen.getByText("Recommendation withdrawn")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: recommendation.answer }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: initialOption })).not.toBeInTheDocument();
  await expect.element(answer).toHaveValue(recommendation.answer);
  expect(submitDecision).not.toHaveBeenCalled();
  await userEvent.clear(answer);
});

it.each(["completed", "cancelled"] as const)(
  "collapses a %s decision while keeping history and explicit reopening accessible",
  async (status) => {
    await using screen = await render(panel(status));
    await expect
      .element(screen.getByRole("button", { name: "Details", exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Reopen discussion" }))
      .not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Details", exact: true }));
    await expect
      .element(screen.getByText("Keep records for 30 days.", { exact: false }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Reopen discussion" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Hide details" }));
    await expect
      .element(screen.getByRole("button", { name: "Reopen discussion" }))
      .not.toBeInTheDocument();
  },
);

it.each([
  { status: "cancelled", cancellationNotified: false, sourceDeleted: false },
  { status: "completed", cancellationNotified: true, sourceDeleted: true },
] as const)(
  "keeps actionable alerts visible when history is collapsed: $status",
  async (scenario) => {
    await using screen = await render(panel(scenario.status, scenario));
    await expect.element(screen.getByRole("alert")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Details", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Hide details" }));
    await expect.element(screen.getByRole("alert")).toBeVisible();
  },
);
