import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { codeQaSideChatThreadId } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import * as Effect from "effect/Effect";

import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapterSupport.ts";

import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
const forkCases = (
  [
    ["codex", "interrupted"],
    ["claudeAgent", "failed"],
  ] as const
).map(([driverName, status]) => {
  const driver = ProviderDriverKind.make(driverName);
  const instanceId = ProviderInstanceId.make(driver);
  const modelSelection = { instanceId, model: "test-model" };
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () =>
      Effect.succeed(driver === "codex" ? CodexProviderCapabilities : ClaudeProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("Execution is paused after dispatch for handoff inspection"),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name: `fork-boundary-${driver}` },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { runEffectWorker: false },
  );

  return { driver, status, instanceId, modelSelection, adapter, layer };
});
const writeParentRun = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  /** Preparing, failed, and interrupted runs asked for a new worktree. */
  readonly status:
    | "preparing"
    | "running"
    | "queued"
    | "completed"
    | "rolled_back"
    | "failed"
    | "interrupted";
  readonly text: string;
  /** A checkpointed run on a native provider thread, which `latest_stable` forks start from. */
  readonly stable?: boolean;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const { driver, instanceId, modelSelection } = forkCases[0]!;
    const messageId = MessageId.make(`${input.runId}:message`);
    const providerThreadId = input.stable
      ? ProviderThreadId.make(`${input.runId}:provider-thread`)
      : null;
    const setupUnfinished =
      input.status === "preparing" || input.status === "failed" || input.status === "interrupted";
    yield* eventSink.write({
      events: [
        ...(providerThreadId === null
          ? []
          : [
              {
                id: EventId.make(`${input.runId}:provider-thread`),
                type: "provider-thread.updated" as const,
                threadId: input.threadId,
                occurredAt: now,
                payload: {
                  id: providerThreadId,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: null,
                  appThreadId: input.threadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver,
                    nativeId: `${input.runId}:native`,
                    strength: "strong" as const,
                  },
                  nativeConversationHeadRef: null,
                  status: "idle" as const,
                  firstRunOrdinal: input.ordinal,
                  lastRunOrdinal: input.ordinal,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ]),
        {
          id: EventId.make(`${input.runId}:created`),
          type: "run.created",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: input.ordinal,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: messageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: input.status,
            queuePosition: null,
            requestedAt: now,
            startedAt: setupUnfinished ? null : now,
            completedAt:
              input.status === "preparing" ||
              input.status === "running" ||
              input.status === "queued"
                ? null
                : now,
            checkpointId: input.stable ? CheckpointId.make(`${input.runId}:checkpoint`) : null,
            contextHandoffId: null,
            ...(setupUnfinished
              ? { workspacePreparation: { type: "worktree" as const, baseRef: "main" } }
              : {}),
          },
        },
        {
          id: EventId.make(`${input.runId}:item`),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`${input.runId}:item`),
            threadId: input.threadId,
            runId: input.runId,
            nodeId: null,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: input.ordinal * 100,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            messageId,
            text: input.text,
            attachments: [],
          },
        },
      ],
    });
  });
const createParent = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId: ProjectId.make("side-chat-project"),
      title: "Side chat parent",
      modelSelection: forkCases[0]!.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });
it.effect("code Q&A creates one read-only thread per parent, even on concurrent first opens", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentId = ThreadId.make("code-qa-parent");
    const targetId = codeQaSideChatThreadId(parentId);
    yield* createParent(parentId);
    yield* writeParentRun({
      threadId: parentId,
      runId: RunId.make("code-qa-parent-run"),
      ordinal: 1,
      status: "completed",
      text: "Parent work",
      stable: true,
    });
    const fork = (commandId: string) =>
      orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make(commandId),
        sourceThreadId: parentId,
        targetThreadId: targetId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        codeQa: true,
        createdBy: "user",
        creationSource: "web",
      });

    const opens = yield* Effect.all([fork("code-qa-open-a"), fork("code-qa-open-b")], {
      concurrency: "unbounded",
    });
    assert.equal(opens.filter((open) => open.storedEvents.length > 0).length, 1);

    const created = yield* orchestrator.getThreadProjection(targetId);
    assert.isTrue(created.thread.lineage.codeQa);
    assert.isTrue(created.thread.lineage.sideChat);
    assert.equal(created.thread.lineage.parentThreadId, parentId);
    assert.equal(created.thread.runtimeMode, "approval-required");
    assert.equal(created.thread.interactionMode, "default");
    assert.lengthOf(created.contextTransfers, 1);

    const repeat = yield* fork("code-qa-open-again");
    assert.lengthOf(repeat.storedEvents, 0);
    assert.lengthOf((yield* orchestrator.getThreadProjection(targetId)).contextTransfers, 1);

    const wrongTarget = yield* orchestrator
      .dispatch({
        type: "thread.fork",
        commandId: CommandId.make("code-qa-wrong-target"),
        sourceThreadId: parentId,
        targetThreadId: ThreadId.make("code-qa-other-target"),
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        codeQa: true,
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.flip);
    assert.equal(wrongTarget._tag, "OrchestratorDispatchError");

    const raiseMode = yield* orchestrator
      .dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("code-qa-raise-mode"),
        threadId: targetId,
        runtimeMode: "auto",
      })
      .pipe(Effect.flip);
    assert.equal(raiseMode._tag, "OrchestratorDispatchError");
    assert.equal(
      (yield* orchestrator.getThreadProjection(targetId)).thread.runtimeMode,
      "approval-required",
    );

    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("code-qa-delete"),
      threadId: targetId,
    });
    const reopened = yield* fork("code-qa-reopen");
    assert.isAbove(reopened.storedEvents.length, 0);
    const nextId = codeQaSideChatThreadId(parentId, 2);
    const transferEvent = reopened.storedEvents.find(
      (stored) => stored.event.type === "context-transfer.created",
    );
    assert.equal(transferEvent?.event.threadId, nextId);
    const next = yield* orchestrator.getThreadProjection(nextId);
    assert.notEqual(nextId, targetId);
    assert.isTrue(next.thread.lineage.codeQa);
    assert.equal(next.thread.lineage.parentThreadId, parentId);
    assert.lengthOf(next.contextTransfers, 1);
    assert.isNotNull((yield* orchestrator.getThreadProjection(targetId)).thread.deletedAt);
  }).pipe(Effect.provide(forkCases[0]!.layer)),
);
