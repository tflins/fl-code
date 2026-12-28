import { expect, it } from "@effect/vitest";
import * as Tool from "effect/ai/Tool";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("accepts recommendations and withdrawals but no agent confirmation path", () => {
  const tool = OrchestratorToolkit.tools.t3_decision;
  const decode = Schema.decodeUnknownExit(tool.parametersSchema);
  expect(Exit.isSuccess(decode({ action: "read" }))).toBe(true);
  expect(
    Exit.isSuccess(
      decode({
        action: "create",
        question: "Should deleted usage stay cached?",
        context: "Only the reader and retention job depend on it.",
      }),
    ),
  ).toBe(true);
  expect(
    Exit.isSuccess(
      decode({ action: "recommend", recommendation: { answer: null, reason: "New constraints." } }),
    ),
  ).toBe(true);
  expect(
    Exit.isFailure(decode({ action: "recommend", recommendation: { answer: "Keep it." } })),
  ).toBe(true);
  expect(Exit.isFailure(decode({ action: "confirm", answer: "Keep it." }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "cancel" }))).toBe(true);

  const schema = Tool.getJsonSchema(tool) as {
    readonly properties: Readonly<Record<string, unknown>>;
  };
  expect(schema.properties).not.toHaveProperty("confirmed");
  expect(schema.properties).not.toHaveProperty("createdBy");
  expect(tool.description).toContain("Only the user can confirm");
});
