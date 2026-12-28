import { useGT, useMessages } from "gt-react-native";
import {
  decisionAnswerOptions,
  decisionStatusLabels,
} from "@t3tools/client-runtime/decision-presentation";
import {
  prepareDecisionSubmission,
  replaceRejectedDecisionAttempt,
  updateDecisionDraft,
  type DecisionAction,
} from "@t3tools/client-runtime/decision-submission";
import { useAtomValue } from "@effect/atom-react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2Decision } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SymbolView } from "../../components/ui/AppSymbol";
import { uuidv4 } from "../../lib/uuid";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

export function DecisionThreadPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly decision: OrchestrationV2Decision;
}) {
  const gt = useGT();
  const m = useMessages();
  const { threadRef, decision } = props;
  const sourceRef = { environmentId: threadRef.environmentId, threadId: decision.sourceThreadId };
  const source = useAtomValue(environmentThreadShells.threadShellAtom(sourceRef));
  const canConfirm = useAtomValue(
    threadEnvironment.confirmDecision.permissionAtom(threadRef.environmentId),
  );
  const canCancel = useAtomValue(
    threadEnvironment.cancelDecision.permissionAtom(threadRef.environmentId),
  );
  const canReopen = useAtomValue(
    threadEnvironment.reopenDecision.permissionAtom(threadRef.environmentId),
  );
  const confirm = useAtomCommand(threadEnvironment.confirmDecision, { reportFailure: false });
  const cancel = useAtomCommand(threadEnvironment.cancelDecision, { reportFailure: false });
  const reopen = useAtomCommand(threadEnvironment.reopenDecision, { reportFailure: false });
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const openSource = useOpenLinkedThread();
  const draftKey = JSON.stringify([threadRef.environmentId, threadRef.threadId, decision.revision]);
  const draft = AsyncResult.isSuccess(preferences)
    ? preferences.value.decisionDrafts?.[draftKey]
    : undefined;
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const sourceDeleted = source?.deletedAt != null;
  const handled = decision.status !== "discussing";
  const showDetails = !handled || expanded;
  const options = decisionAnswerOptions(decision);

  function saveDraft(value: typeof draft) {
    void savePreferences({
      transform: (current) => {
        const drafts = { ...current.decisionDrafts };
        if (value) drafts[draftKey] = value;
        else delete drafts[draftKey];
        return { decisionDrafts: drafts };
      },
    });
  }

  function updateAnswer(answer: string) {
    saveDraft(updateDecisionDraft({ draft, answer, newCommandId: CommandId.make(uuidv4()) }));
  }

  async function submit(action: DecisionAction) {
    if (inFlight.current) return;
    const { commandId, draft: submission } = prepareDecisionSubmission({
      draft,
      action,
      newCommandId: CommandId.make(uuidv4()),
    });
    if (action === "confirm" && (!canConfirm || !submission.answer.trim())) return;
    if (action === "cancel" && !canCancel) return;
    if (action === "reopen" && !canReopen) return;
    saveDraft(submission);
    inFlight.current = true;
    setPending(true);
    setError(null);
    const attempted = await settlePromise(async () =>
      action === "confirm"
        ? await confirm({
            environmentId: threadRef.environmentId,
            input: {
              commandId,
              threadId: threadRef.threadId,
              expectedRevision: decision.revision,
              answer: submission.answer.trim(),
            },
          })
        : action === "cancel"
          ? await cancel({
              environmentId: threadRef.environmentId,
              input: {
                commandId,
                threadId: threadRef.threadId,
                expectedRevision: decision.revision,
              },
            })
          : await reopen({
              environmentId: threadRef.environmentId,
              input: {
                commandId,
                threadId: threadRef.threadId,
                expectedRevision: decision.revision,
              },
            }),
    );
    const result = attempted._tag === "Success" ? attempted.value : attempted;
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? cause.message
          : gt`Could not update the decision. Your answer is kept here.`,
      );
      if (
        typeof cause === "object" &&
        cause !== null &&
        "_tag" in cause &&
        cause._tag === "OrchestrationV2DispatchCommandError"
      ) {
        saveDraft(
          replaceRejectedDecisionAttempt({
            draft: submission,
            action,
            commandId: CommandId.make(uuidv4()),
          }),
        );
      }
    } else {
      saveDraft(undefined);
      if (action === "cancel" && "sourceNotified" in result.value && !result.value.sourceNotified) {
        setError(gt`Decision cancelled. The source task could not be notified.`);
      }
    }
    inFlight.current = false;
    setPending(false);
  }

  return (
    <View
      accessibilityLabel={gt`Decision`}
      className="mx-3 mb-2 gap-2 rounded-xl border border-input-border bg-screen p-3"
    >
      <View className="flex-row items-center gap-2">
        <SymbolView
          name="bubble.left.and.bubble.right"
          size={14}
          tintColorClassName="accent-warning-foreground"
        />
        <Text className="text-sm font-t3-medium text-warning-foreground">{gt`Decision`}</Text>
        <Text className="text-xs font-t3-medium">{m(decisionStatusLabels[decision.status])}</Text>
        <Text className="flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {!showDetails ? decision.question : null}
        </Text>
        {handled ? (
          <Button
            label={showDetails ? gt`Hide details` : gt`Details`}
            tone="text"
            size="compact"
            onPress={() => setExpanded(!expanded)}
          />
        ) : null}
      </View>
      {showDetails ? (
        <View className="gap-2">
          <Button
            label={gt`Source: ${{ title: source?.title ?? gt`Open source task` }}`}
            tone="text"
            size="compact"
            onPress={() => openSource(sourceRef)}
          />
          <Text className="text-sm">{decision.question}</Text>
          {decision.finalAnswer && decision.status !== "completed" ? (
            <Text className="text-sm text-foreground-muted">
              {gt`Previously confirmed: ${{ answer: decision.finalAnswer }}`}
            </Text>
          ) : null}
          {decision.status === "discussing" ? (
            <>
              <Text className="text-xs text-foreground-muted">
                {gt`Continue discussing in chat. Only the conclusion you confirm below is returned to the source task.`}
              </Text>
              {decision.recommendation ? (
                <View accessibilityLiveRegion="polite" className="gap-1">
                  <Text className="text-sm font-t3-medium">
                    {decision.recommendation.answer === null
                      ? gt`Recommendation withdrawn`
                      : gt`Current recommendation`}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {decision.recommendation.reason}
                  </Text>
                </View>
              ) : null}
              {options.length > 0 ? (
                <View className="gap-2">
                  {options.map((option) => (
                    <Button
                      key={option}
                      label={option}
                      size="compact"
                      fullWidth
                      disabled={pending || !canConfirm || sourceDeleted}
                      onPress={() => updateAnswer(option)}
                    />
                  ))}
                </View>
              ) : null}
              <TextInput
                accessibilityLabel={gt`Final decision`}
                placeholder={gt`Write the conclusion to return…`}
                multiline
                numberOfLines={3}
                value={draft?.answer ?? ""}
                editable={!pending && canConfirm}
                onChangeText={updateAnswer}
              />
              <View className="flex-row flex-wrap gap-2">
                <Button
                  label={gt`Confirm and return`}
                  size="compact"
                  tone="primary"
                  loading={pending}
                  disabled={!canConfirm || !draft?.answer.trim() || sourceDeleted}
                  onPress={() => void submit("confirm")}
                />
                <Button
                  label={gt`Cancel decision`}
                  size="compact"
                  tone="text"
                  disabled={pending || !canCancel}
                  onPress={() => void submit("cancel")}
                />
              </View>
            </>
          ) : (
            <>
              {decision.finalAnswer && decision.status === "completed" ? (
                <Text className="text-sm">{decision.finalAnswer}</Text>
              ) : null}
              <Text className="text-xs text-foreground-muted">
                {gt`This decision is closed. Reopen to revise it with the existing discussion. For a different issue, ask the source task to open a new decision.`}
              </Text>
              <Button
                label={gt`Reopen discussion`}
                size="compact"
                disabled={pending || !canReopen}
                onPress={() => void submit("reopen")}
              />
            </>
          )}
        </View>
      ) : null}
      {sourceDeleted ? (
        <Text accessibilityRole="alert" className="text-sm text-danger">
          {gt`The source task was deleted. Your discussion is still available.`}
        </Text>
      ) : null}
      {decision.status === "cancelled" && decision.cancellationNotified === false ? (
        <Text accessibilityRole="alert" className="text-sm text-danger">
          {gt`The source task could not be notified of this cancellation.`}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
