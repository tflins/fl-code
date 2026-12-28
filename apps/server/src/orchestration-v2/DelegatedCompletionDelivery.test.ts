import * as Exit from "effect/Exit";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";

import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as Stream from "effect/Stream";

import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";

import * as Orchestrator from "./Orchestrator.ts";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const unused = () => Effect.die("unused session operation");
      return {
        instanceId: modelSelection.instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession: {
          id: input.providerSessionId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          status: "ready",
          cwd: process.cwd(),
          model: modelSelection.model,
          capabilities: {
            ...CodexProviderCapabilities,
            turns: {
              ...CodexProviderCapabilities.turns,
              supportsActiveSteering: true,
              activeSteeringInterruptsTools: false,
            },
          },
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.never,
        ensureThread: unused,
        resumeThread: unused,
        startTurn: unused,
        steerTurn: unused,
        interruptTurn: unused,
        respondToRuntimeRequest: unused,
        readThreadSnapshot: unused,
        rollbackThread: unused,
        forkThread: unused,
      };
    }),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "delegated-completion" },
  ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
  { runEffectWorker: false },
);
const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly parentRunStatus?: "running" | "completed" | "rolled_back";
  readonly siblingTasks?: ReadonlyArray<{
    readonly id: NodeId;
    readonly deliveryState: "delivered" | "claimed";
  }>;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:seed-create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Delegated completion delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`event:seed-run:${input.threadId}`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            activeAttemptId: null,
            status: input.parentRunStatus ?? "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: (input.parentRunStatus ?? "running") === "running" ? null : input.now,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                input.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: MessageId.make(`message:delegated-delivery:${input.threadId}`),
                      taskIds: input.deliveryTaskIds,
                    },
            },
          },
        },
        ...[
          { id: input.taskId, deliveryState: input.deliveryState },
          ...(input.siblingTasks ?? []),
        ].map((task) => ({
          id: EventId.make(`event:seed-task:${input.threadId}:${task.id}`),
          type: "subagent.updated" as const,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: task.id,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: task.id,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: input.completionWake ?? "settled_only",
            completionDelivery: {
              state: task.deliveryState,
              observedByRunId: task.deliveryState === "acknowledged" ? input.runId : null,
            },
            status: "completed" as const,
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        })),
      ],
    });
  });
const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);
const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});
const seedRestartCancelledChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake: "always" | "settled_only";
  readonly continuationPending: boolean;
  readonly runStatus?: "cancelled" | "completed" | "interrupted" | "running";
  readonly lostWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: input.completionWake,
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    const childRun = runEvent({
      threadId: childThreadId,
      runId: childRunId,
      ordinal: 1,
      status: input.runStatus ?? "cancelled",
      now: input.now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        input.lostWork === undefined
          ? childRun
          : {
              ...childRun,
              payload: { ...childRun.payload, restartCancelledBackgroundWork: input.lostWork },
            },
      ],
      effects: input.continuationPending
        ? [
            {
              id: `effect:restart-continuation:${childRunId}`,
              commandId: reconcileCommandId(input.name),
              threadId: childThreadId,
              request: { type: "provider-runtime.continue", sourceRunId: childRunId },
            },
          ]
        : [],
    });
    return { taskId, childThreadId, childRunId };
  });
it.layer(layerTest)("subagent follow-ups", (it) => {
  it.effect("keeps a round queued before the first result independent", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make("thread:early-followup-parent");
      const projectId = ProjectId.make("project:early-followup");
      const parentRunId = RunId.make("run:early-followup-parent");
      const rootNodeId = NodeId.make("node:early-followup-parent");
      yield* seedParentWithTerminalTask({
        threadId: parentThreadId,
        projectId,
        runId: parentRunId,
        rootNodeId,
        taskId: NodeId.make("node:early-followup-seed"),
        deliveryState: "acknowledged",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId,
        projectId,
        parentRunId,
        rootNodeId,
        name: "early-followup-child",
        completionWake: "always",
        continuationPending: false,
        runStatus: "running",
        now,
      });
      const providerThreadId = ProviderThreadId.make("provider-thread:early-followup");
      const template = (yield* orchestrator.getThreadProjection(parentThreadId))
        .providerThreads[0]!;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:early-followup-provider"),
            type: "provider-thread.updated",
            threadId: child.childThreadId,
            occurredAt: now,
            payload: { ...template, id: providerThreadId, appThreadId: child.childThreadId },
          },
          {
            ...runEvent({
              threadId: child.childThreadId,
              runId: child.childRunId,
              ordinal: 1,
              status: "running",
              providerThreadId,
              now,
            }),
            id: EventId.make("event:early-followup-provider-bound"),
          },
        ],
      });
      const messageId = MessageId.make("message:early-followup");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:early-followup"),
        threadId: child.childThreadId,
        senderThreadId: parentThreadId,
        messageId,
        text: "Run the second round after the first finishes.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const projection = yield* orchestrator.getThreadProjection(child.childThreadId);
      const queued = projection.runs.find((run) => run.userMessageId === messageId)!;
      assert.equal(queued.status, "queued");
      assert.isDefined(queued.delegatedTaskId);
      assert.notEqual(queued.delegatedTaskId, child.taskId);
      const original = projection.runs.find((run) => run.id === child.childRunId)!;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:early-followup-first-finished"),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: original.id,
            occurredAt: now,
            payload: { ...original, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parent.subagents.find((task) => task.id === child.taskId)?.status, "completed");
      assert.isNull(parent.subagents.find((task) => task.id === queued.delegatedTaskId)?.result);
      assert.isFalse(
        yield* orchestrator.delegatedTaskResultPending(child.childThreadId, child.taskId),
      );
      yield* orchestrator.recoverDelegatedTasks;
      const recovered = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(
        recovered.contextTransfers.filter((transfer) => transfer.type === "subagent_result").length,
        1,
      );
    }),
  );
});
it.layer(layerTest)("checkpoint delivery", (it) => {
  it.effect("checkpoint retry releases a pending sibling after its wake offer failed", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:checkpoint-own-delivery");
      const originRunId = RunId.make("run:checkpoint-own-delivery:origin");
      const firstId = NodeId.make("node:checkpoint-own-delivery:first");
      const siblingId = NodeId.make("node:checkpoint-own-delivery:sibling");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make("project:checkpoint-own-delivery"),
        runId: originRunId,
        rootNodeId: NodeId.make("node:checkpoint-own-delivery:root"),
        taskId: firstId,
        deliveryState: "claimed",
        deliveryTaskIds: [firstId],
        parentRunStatus: "completed",
        now,
      });
      const original = yield* orchestrator.getThreadProjection(threadId);
      const first = original.subagents.find((task) => task.id === firstId)!;
      const delivery = original.runs.find((run) => run.id === originRunId)!.delegatedCompletion!
        .delivery!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: reconcileCommandId("checkpoint-own-delivery-wake"),
        threadId,
        messageId: delivery.messageId,
        text: "First result",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        delegatedCompletion: {
          parentRunId: originRunId,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
      });
      const started = yield* orchestrator.getThreadProjection(threadId);
      const run = started.runs.find((candidate) => candidate.userMessageId === delivery.messageId)!;
      const scopeId = started.nodes.find((node) => node.id === run.rootNodeId)!.checkpointScopeId!;
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "The delivery turn already completed.",
      });
      const commandId = reconcileCommandId("checkpoint-own-delivery-finished");
      yield* sink.writeWithEffects({
        commandId,
        events: [
          {
            id: EventId.make("event:checkpoint-own-delivery:sibling"),
            type: "subagent.updated",
            threadId,
            runId: originRunId,
            nodeId: siblingId,
            occurredAt: now,
            payload: {
              ...first,
              id: siblingId,
              completionDelivery: { state: "pending", observedByRunId: null },
            },
          },
          {
            id: EventId.make("event:checkpoint-own-delivery:finished"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...run,
              status: "completed",
              startedAt: now,
              completedAt: now,
              checkpointId: CheckpointId.make("checkpoint:own-delivery"),
            },
          },
        ],
        effects: [
          {
            id: "effect:checkpoint-own-delivery",
            commandId,
            threadId,
            request: { type: "checkpoint.capture", runId: run.id, scopeId },
          },
        ],
      });
      using offer = vi
        .spyOn(requests, "offer")
        .mockImplementationOnce(() => Effect.die("successor wake offer failed"));
      const firstAttempt = yield* Effect.exit(
        orchestrator.recoverDelegatedTask(threadId, { completedRunId: run.id }),
      );
      assert.isTrue(Exit.isFailure(firstAttempt));
      const reserved = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.id === originRunId,
      )!.delegatedCompletion!.delivery!;
      assert.deepEqual(reserved.taskIds, [siblingId]);
      yield* worker.drain();
      const threadOffers = offer.mock.calls.filter(([request]) => request.threadId === threadId);
      assert.lengthOf(threadOffers, 2);
      const completed = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        completed.subagents.find((task) => task.id === firstId)?.completionDelivery?.state,
        "delivered",
      );
      assert.equal(
        completed.subagents.find((task) => task.id === siblingId)?.completionDelivery?.state,
        "claimed",
      );
      assert.deepEqual(
        completed.runs.find((candidate) => candidate.id === originRunId)?.delegatedCompletion
          ?.delivery?.taskIds,
        [siblingId],
      );
      let wake = (yield* requests.take).request;
      while (wake.threadId !== threadId) wake = (yield* requests.take).request;
      assert.equal(wake.delegatedCompletion?.generation, delivery.generation + 1);
    }),
  );
});
