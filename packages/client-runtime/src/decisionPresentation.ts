import type { OrchestrationV2Decision } from "@t3tools/contracts/orchestrationV2";
import { mSource, msg, type M } from "gt-i18n";

export const decisionStatusLabels = {
  discussing: msg("Awaiting you"),
  completed: msg("Returned"),
  cancelled: msg("Cancelled"),
} as const;

export function decisionAnswerOptions(
  decision: Pick<OrchestrationV2Decision, "options" | "recommendation">,
): ReadonlyArray<string> {
  if (decision.recommendation === undefined) return decision.options ?? [];
  return decision.recommendation.answer === null ? [] : [decision.recommendation.answer];
}

export function decisionComposerPlaceholder(
  decision: Pick<OrchestrationV2Decision, "status"> | undefined,
  resolve: M = mSource,
): string | undefined {
  if (!decision) return undefined;
  return decision.status === "discussing"
    ? resolve(msg("Discuss this decision…"))
    : resolve(msg("Continue this discussion; reopen to revise the decision…"));
}
