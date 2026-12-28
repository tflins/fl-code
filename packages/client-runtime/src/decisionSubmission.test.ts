import { describe, expect, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import {
  DecisionDraft,
  prepareDecisionSubmission,
  replaceRejectedDecisionAttempt,
  updateDecisionDraft,
} from "./decisionSubmission.ts";

const decodeDraft = Schema.decodeSync(Schema.fromJsonString(DecisionDraft));

describe("decision submissions", () => {
  it.each(["confirm", "cancel", "reopen"] as const)(
    "keeps an uncertain %s attempt across persistence and renews a rejected attempt",
    (action) => {
      const draft = updateDecisionDraft({
        draft: null,
        answer: "Keep for 30 days.",
        newCommandId: CommandId.make("draft:first"),
      });
      const first = prepareDecisionSubmission({
        action,
        draft,
        newCommandId: CommandId.make("attempt:first"),
      });
      const persisted = decodeDraft(JSON.stringify(first.draft));
      const uncertainRetry = prepareDecisionSubmission({
        action,
        draft: persisted,
        newCommandId: CommandId.make("attempt:unused"),
      });
      expect(uncertainRetry.commandId).toEqual(first.commandId);
      const rejected = replaceRejectedDecisionAttempt({
        action,
        draft: persisted,
        commandId: CommandId.make("attempt:retry"),
      });
      const recovered = prepareDecisionSubmission({
        action,
        draft: rejected,
        newCommandId: CommandId.make("attempt:also-unused"),
      });
      expect(recovered.commandId).toEqual("attempt:retry");
      expect(recovered.draft.answer).toEqual(first.draft.answer);
    },
  );

  it("gives a changed answer a new confirmation identity", () => {
    const draft = updateDecisionDraft({
      draft: { commandId: CommandId.make("answer:old"), answer: "Keep." },
      answer: "Delete.",
      newCommandId: CommandId.make("answer:new"),
    });
    const submission = prepareDecisionSubmission({
      action: "confirm",
      draft: updateDecisionDraft({
        draft,
        answer: "Delete.",
        newCommandId: CommandId.make("answer:unchanged"),
      }),
      newCommandId: CommandId.make("attempt:new"),
    });
    expect(submission.commandId).toEqual("answer:new");
    expect(submission.draft.answer).toEqual("Delete.");
  });
});
