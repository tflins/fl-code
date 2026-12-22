import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it, vi } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2Run,
  NodeId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ThreadManagementService test does not execute provider turns"),
});

const makeLayer = (options?: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly worktreeRestore?: Layer.Layer<ThreadWorktreeRestore>;
  readonly agentScope?: Layer.Layer<never>;
  readonly runEffectWorker?: boolean;
}) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options?.settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management-test" },
    ProviderAdapterRegistry.layerFromAdapters(
      options?.adapters ?? [makeStubAdapter(codexInstanceId)],
    ),
    {
      databaseLayer: layerDb,
      runEffectWorker: options?.runEffectWorker ?? false,
      ...(options?.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerMgmt = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(
      options?.worktreeRestore === undefined
        ? Layer.mergeAll(layerCore, layerReceipts, layerSettings)
        : Layer.mergeAll(
            layerCore,
            layerReceipts,
            layerSettings,
            LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(layerCore, layerDb))),
            options.worktreeRestore,
          ),
    ),
  );
  const base = Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerMgmt).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
  return options?.agentScope === undefined ? base : base.pipe(Layer.provide(options.agentScope));
};

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    reviewPullRequest: {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    decision: {
      sourceThreadId: ThreadId.make("thread:elsewhere"),
      question: "Forged decision",
    },
    // A client's message goes through intake; only the server folds one into the creation.
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("reviewPullRequest");
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("decision");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
});

it.effect(
  "refuses continuation dispatch on a project-disabled instance but allows replaying an accepted command",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const layer = makeLayer({
      adapters: [makeStubAdapter(instanceId)],
      settings: {
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:chokepoint:create"),
        threadId,
        projectId,
        title: "Chokepoint",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:chokepoint:disabled"),
          threadId,
          messageId: MessageId.make("message:chokepoint:disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);

      const replayCommandId = CommandId.make("command:chokepoint:replay");
      yield* receipts.insertIfAbsent({
        commandId: replayCommandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: replayCommandId,
        threadId,
        messageId: MessageId.make("message:chokepoint:replay"),
        text: "Replay accepted.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect("reuses accepted or uncertain attempts and advances only durable rejections", () => {
  const layer = makeLayer();
  return Effect.gen(function* () {
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const baseId = CommandId.make("decision:start:retry");
    expect(yield* threads.nextCommandAttemptId(baseId)).toEqual(baseId);
    const first = {
      commandId: baseId,
      threadId: ThreadId.make("thread:decision-retry"),
      commandType: "message.dispatch" as const,
      acceptedAt: yield* DateTime.now,
      resultSequence: 0,
      status: "rejected" as const,
      error: "Provider temporarily unavailable",
    };
    yield* receipts.insertIfAbsent(first);
    const retryId = yield* threads.nextCommandAttemptId(baseId);
    expect(retryId).not.toEqual(baseId);
    expect(yield* threads.nextCommandAttemptId(baseId)).toEqual(retryId);
    yield* receipts.insertIfAbsent({
      ...first,
      commandId: retryId,
      status: "accepted",
      resultSequence: 1,
      error: null,
    });
    expect(yield* threads.nextCommandAttemptId(baseId)).toEqual(retryId);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
])("sendToThread with an unrecoverable missing worktree $label", ({ running }) => {
  const projectId = ProjectId.make(`project:worktree-gone:${running}`);
  const threadId = ThreadId.make(`thread:worktree-gone:${running}`);
  const layer = makeLayer({
    worktreeRestore: Layer.succeed(ThreadWorktreeRestore, {
      markSetupPending: () => Effect.void,
      pendingSetup: () => Effect.undefined,
      setupDone: () => Effect.void,
      runSetupOnce: (_worktreePath, setup) => setup,
      restoreLeased: () => Effect.void,
      restore: () =>
        Effect.fail(
          new WorktreeRecreateError({
            worktreePath: "/worktrees/gone",
            branch: "t3/gone",
            cause: new Error("branch_checked_out_in_worktree"),
          }),
        ),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Missing worktree",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/gone",
      worktreePath: "/worktrees/gone",
      createdBy: "user",
      creationSource: "web",
    });

    if (running) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Running turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const providerThreadId = run.providerThreadId ?? ProviderThreadId.make(`${threadId}:pt`);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:run-running`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
          {
            id: EventId.make(`${threadId}:turn-running`),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`${threadId}:turn`),
              providerThreadId,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
    }

    const result = yield* Effect.result(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(`${threadId}:send`),
        messageId: MessageId.make(`${threadId}:send`),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );

    if (running) {
      expect(result._tag).toBe("Success");
    } else {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("ThreadManagementWorktreeRestoreError");
      }
    }
  }).pipe(Effect.provide(layer));
});

it.effect(
  "waitForThread waits past an ended run for delegated work, not for an independent queued message",
  () => {
    const projectId = ProjectId.make("project:thread-management:wait");
    const parentId = ThreadId.make("thread:thread-management:wait-parent");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("wait:parent:create"),
        threadId: parentId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:first"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:first"),
        text: "Delegate work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:queued"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:queued"),
        text: "Independent queued send",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const firstRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("wait:delegate"),
        parentThreadId: parentId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Do child work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentId);
      const subagent = parentAfterDelegate.subagents[0]!;
      const childId = subagent.childThreadId!;

      // Parent's first run completes while its delegated child is still running.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:parent:run1-complete"),
            type: "run.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: { ...firstRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      // Waiting with untilDelegatedWorkSettled stays open while the child is still running.
      const waiter = yield* threads
        .waitForThread({
          projectId,
          threadId: parentId,
          runId: firstRun.id,
          untilDelegatedWorkSettled: true,
          timeoutMs: 60_000,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      expect(waiter.pollUnsafe()).toBeUndefined();

      // Completing the delegated child (without finishing the unrelated queued run) resolves the wait.
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:child:complete"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("wait:task:complete"),
            type: "subagent.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: {
              ...subagent,
              status: "completed",
              result: "Done",
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("wait:task:dispose"),
        parentThreadId: parentId,
        taskId: subagent.id,
      });

      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(firstRun.id);
      expect(waited.run?.status).toBe("completed");
    }).pipe(Effect.provide(layer));
  },
);

/** A named wait on a queued message that Send now moved into the running turn. */
const waitForPromotedMessage = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const thread = makeThread(ThreadId.make("thread:promoted"), now);
  const active = makeRun(thread.id, RunId.make("active"), now, { status: "running" });
  const original = makeRun(thread.id, RunId.make("original"), now, {
    ordinal: 2,
    status: "cancelled",
    startedAt: null,
    completedAt: now,
  });
  const message = makeMessage(thread.id, original.userMessageId, now, {
    role: "user",
    runId: active.id,
  });
  const steer = {
    id: IdAllocator.derive.userTurnItem({ messageId: message.id }),
    type: "user_message",
    threadId: thread.id,
    runId: active.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "pending",
    title: null,
    createdBy: "user",
    creationSource: "web",
    messageId: message.id,
    inputIntent: "promoted_queued_to_steer",
    text: message.text,
    attachments: [],
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  } satisfies OrchestrationV2TurnItem;
  yield* sink.write({
    events: [
      threadCreatedEvent("thread", thread),
      runEvent("active", "run.created", active),
      runEvent("original", "run.created", original),
      messageUpdatedEvent("promoted", message),
      turnItemUpdatedEvent("steer", steer),
    ],
  });
  const waiter = yield* threads
    .waitForThread({
      threadId: thread.id,
      projectId: thread.projectId,
      runId: original.id,
      untilDelegatedWorkSettled: true,
      timeoutMs: 15_000,
    })
    .pipe(Effect.forkChild);
  yield* TestClock.adjust(0);
  return { sink, now, active, message, steer, waiter };
});

it.effect(
  "waitForThread follows a promoted message back to the queue when steering is declined",
  () =>
    Effect.gen(function* () {
      const { sink, now, active, message, steer, waiter } = yield* waitForPromotedMessage;
      const retry = makeRun(active.threadId, RunId.make("retry"), now, {
        ordinal: 3,
        userMessageId: message.id,
        status: "queued",
      });
      yield* sink.write({
        events: [
          runEvent("retry", "run.created", retry),
          messageUpdatedEvent("requeued", { ...message, runId: retry.id }),
          turnItemUpdatedEvent("steer-requeued", {
            ...steer,
            runId: retry.id,
            inputIntent: "queued_turn",
          }),
          runEvent("active-done", "run.updated", {
            ...active,
            status: "completed",
            completedAt: now,
          }),
        ],
      });
      yield* sink.write({
        events: [
          runEvent("retry-done", "run.updated", {
            ...retry,
            status: "completed",
            startedAt: now,
            completedAt: now,
          }),
        ],
      });
      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(retry.id);
      expect(waited.resultRun?.id).toBe(retry.id);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread settles once Stop discards the promoted message's unread steer", () =>
  Effect.gen(function* () {
    const { sink, now, active, steer, waiter } = yield* waitForPromotedMessage;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const hasUnreadSteer = orchestrator.hasUnreadSteer;
    const sawUnread = yield* Deferred.make<void>();
    vi.spyOn(orchestrator, "hasUnreadSteer").mockImplementation((...args) =>
      hasUnreadSteer(...args).pipe(
        Effect.tap((unread) => (unread ? Deferred.succeed(sawUnread, undefined) : Effect.void)),
      ),
    );
    yield* sink.write({
      events: [
        runEvent("active-stopped", "run.updated", {
          ...active,
          status: "interrupted",
          completedAt: now,
        }),
      ],
    });
    yield* Deferred.await(sawUnread);
    yield* sink.write({
      events: [
        turnItemUpdatedEvent("steer-discarded", {
          ...steer,
          status: "cancelled",
          completedAt: now,
        }),
      ],
    });
    const waited = yield* Fiber.join(waiter);
    expect(waited).toMatchObject({ timedOut: false, resultRun: { id: active.id } });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("forceStopThread refuses once a newer run has started without killing anything", () => {
  const projectId = ProjectId.make("project:thread-management:force-stop");
  const threadId = ThreadId.make("thread:thread-management:force-stop");
  let killed = false;
  const layer = makeLayer({
    agentScope: Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      kill: () => Effect.sync(() => (killed = true)),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("force-stop:create"),
      threadId,
      projectId,
      title: "Force stop",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run1"),
      threadId,
      messageId: MessageId.make("force-stop:run1"),
      text: "First run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("force-stop:run1-done"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: now,
          payload: { ...run1, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run2"),
      threadId,
      messageId: MessageId.make("force-stop:run2"),
      text: "Newer run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const error = yield* Effect.flip(threads.forceStopThread({ threadId, runId: run1.id }));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("item, timeline and transcript reads carry a running command's live output", () => {
  const projectId = ProjectId.make("project:thread-management:live-output");
  const threadId = ThreadId.make("thread:thread-management:live-output");
  const itemId = TurnItemId.make("item:thread-management:live-output");
  const layer = makeLayer();

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Live output",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const command: OrchestrationV2TurnItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "serve",
      output: "starting\n",
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${threadId}:item`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: command,
        },
      ],
    });
    yield* hub.append({ threadId, itemId, chunk: "starting\nready\n" });

    const outputOf = (item: OrchestrationV2TurnItem | null | undefined) =>
      item?.type === "command_execution" ? item.output : undefined;
    expect(outputOf((yield* threads.getTurnItem({ threadId, itemId })).item)).toBe(
      "starting\nready\n",
    );
    const page = yield* threads.getTimelinePage(threadId, { view: "activity", limit: 10 });
    expect(outputOf(page.items[0]?.item)).toBe("starting\nready\n");
    const transcript = yield* threads.getThreadTranscript(threadId);
    expect(outputOf(transcript.items[0]?.item)).toBe("starting\nready\n");
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:live-output")),
    }),
  );
});

function subagentHandoffLayer(input: {
  readonly getThreadRecords: (
    threadId: ThreadId,
    fields: ReadonlyArray<string>,
    filter?: unknown,
  ) => unknown;
  readonly getThreadShell: (threadId: ThreadId) => unknown;
  readonly dispatched: Array<string>;
}) {
  const core = makeLayer();
  const reads = Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return {
        ...orchestrator,
        getThreadRecords: (threadId, fields, filter) =>
          Effect.succeed(input.getThreadRecords(threadId, fields, filter) as never),
        getThreadShell: (threadId) => Effect.succeed(input.getThreadShell(threadId) as never),
        dispatch: (command) =>
          Effect.sync(() => {
            input.dispatched.push(command.type);
            return { sequence: 1, storedEvents: [] } as never;
          }),
      } satisfies Orchestrator.OrchestratorV2["Service"];
    }),
  ).pipe(Layer.provide(core));
  return ThreadManagementService.layer.pipe(Layer.provide(Layer.merge(core, reads)));
}

function handoffFixture() {
  const parentThreadId = ThreadId.make("thread:handoff:parent");
  const childThreadId = ThreadId.make("thread:handoff:child");
  const parentRunId = RunId.make("run:handoff:parent");
  const taskAId = NodeId.make("node:handoff:task-a");
  const taskBId = NodeId.make("node:handoff:task-b");
  const childProviderThreadId = ProviderThreadId.make("provider-thread:handoff:child");
  const attemptA = "attempt:handoff:a";
  const attemptB = "attempt:handoff:b";
  const at = DateTime.makeUnsafe("2026-11-11T01:00:00.000Z");
  const later = DateTime.makeUnsafe("2026-11-11T01:05:00.000Z");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "requested-model",
  };
  const run = (
    id: RunId,
    ordinal: number,
    delegatedTaskId: NodeId,
    activeAttemptId: string,
  ): OrchestrationV2Run => ({
    id,
    threadId: childThreadId,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: childProviderThreadId,
    userMessageId: MessageId.make(`message:${id}:user`),
    rootNodeId: NodeId.make("node:handoff:child-root"),
    activeAttemptId: activeAttemptId as never,
    status: "completed",
    requestedAt: at,
    startedAt: at,
    completedAt: later,
    checkpointId: null,
    contextHandoffId: null,
    delegatedTaskId,
  });
  const runA = run(RunId.make("run:handoff:a"), 1, taskAId, attemptA);
  const runB = run(RunId.make("run:handoff:b"), 2, taskBId, attemptB);
  const task = (
    id: NodeId,
    result: string | null,
    status: "running" | "completed",
  ): OrchestrationV2ThreadProjection["subagents"][number] =>
    ({
      id,
      threadId: parentThreadId,
      runId: parentRunId,
      parentNodeId: NodeId.make("node:handoff:parent-root"),
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: null,
      childThreadId,
      nativeTaskRef: null,
      prompt: `Prompt ${id}`,
      title: null,
      model: "requested-model",
      modelSelection,
      completionWake: "always",
      status,
      result,
      startedAt: at,
      completedAt: status === "completed" ? later : null,
      updatedAt: later,
    }) as never;
  const taskA = task(taskAId, "Parent delivery A", "completed");
  const taskB = task(taskBId, "Parent delivery B", "completed");
  const artifact = (
    runId: RunId,
    id: string,
    text: string,
    ordinal: number,
  ): {
    readonly message: OrchestrationV2ThreadProjection["messages"][number];
    readonly turnItem: OrchestrationV2ThreadProjection["turnItems"][number];
  } => ({
    message: {
      createdBy: "agent",
      creationSource: "provider",
      id: MessageId.make(`message:${id}`),
      threadId: childThreadId,
      runId,
      nodeId: NodeId.make("node:handoff:child-root"),
      role: "assistant",
      text,
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: later,
    } as never,
    turnItem: {
      id: TurnItemId.make(`item:${id}`),
      threadId: childThreadId,
      runId,
      nodeId: NodeId.make("node:handoff:child-root"),
      providerThreadId: childProviderThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      type: "assistant_message",
      title: null,
      startedAt: at,
      completedAt: later,
      updatedAt: later,
      messageId: MessageId.make(`message:${id}`),
      text,
      streaming: false,
    } as never,
  });
  const final = artifact(runA.id, "handoff-final", "Final result A", 2);
  const laterCommentary = artifact(runA.id, "handoff-later", "Later commentary", 3);
  const other = artifact(runB.id, "handoff-other", "Result B", 4);
  const providerThread = {
    id: childProviderThreadId,
    nativeThreadRef: { driver: "codex", nativeId: "native-thread", strength: "strong" },
  };
  const providerTurn = {
    id: "provider-turn:handoff:a",
    providerThreadId: childProviderThreadId,
    runAttemptId: attemptA,
    nativeTurnRef: { driver: "codex", nativeId: "native-turn", strength: "strong" },
    ordinal: 1,
    model: "executed-model-a",
  };
  const transfer = (id: string, sourceRun: OrchestrationV2Run, turnItemId: string) =>
    ({
      id,
      type: "subagent_result",
      sourceThreadId: childThreadId,
      targetThreadId: parentThreadId,
      sourcePoint: {
        threadId: childThreadId,
        runId: sourceRun.id,
        turnItemId,
        providerThreadRef: providerThread.nativeThreadRef,
        providerTurnRef: providerTurn.nativeTurnRef,
      },
      basePoint: null,
      sourceProviderInstanceId: modelSelection.instanceId,
      targetProviderInstanceId: modelSelection.instanceId,
      targetRunId: parentRunId,
      status: "consumed",
      resolution: null,
      createdBy: "system",
      error: null,
      createdAt: later,
      updatedAt: later,
      consumedAt: later,
    }) as never;
  const transfers = [
    transfer("transfer:a", runA, final.turnItem.id),
    transfer("transfer:b", runB, other.turnItem.id),
  ];
  return {
    parentThreadId,
    childThreadId,
    parentRunId,
    runA,
    runB,
    taskA,
    taskB,
    final,
    laterCommentary,
    other,
    providerThread,
    providerTurn,
    transfers,
  };
}

it.effect("reads one round's exact child result and model without side effects", () =>
  Effect.gen(function* () {
    const fixture = handoffFixture();
    const dispatched: Array<string> = [];
    const reads: Array<{
      readonly threadId: ThreadId;
      readonly fields: ReadonlyArray<string>;
      readonly filter: unknown;
    }> = [];
    const layerTest = subagentHandoffLayer({
      dispatched,
      getThreadShell: () => ({
        id: fixture.childThreadId,
        lineage: {
          parentThreadId: fixture.parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: fixture.parentThreadId,
        },
        deletedAt: null,
      }),
      getThreadRecords: (threadId, fields, filter) => {
        reads.push({ threadId, fields, filter });
        if (threadId === fixture.parentThreadId) {
          return {
            thread: { id: fixture.parentThreadId },
            subagents: [fixture.taskA, fixture.taskB],
            contextTransfers: fixture.transfers,
          };
        }
        return {
          thread: { id: fixture.childThreadId },
          runs: [fixture.runA, fixture.runB],
          contextTransfers: [],
          providerThreads: [fixture.providerThread],
          providerTurns: [fixture.providerTurn],
          messages: [fixture.final.message, fixture.laterCommentary.message, fixture.other.message],
          turnItems: [
            fixture.final.turnItem,
            fixture.laterCommentary.turnItem,
            fixture.other.turnItem,
          ],
        };
      },
    });
    const handoff = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* service.getSubagentHandoff({
        parentThreadId: fixture.parentThreadId,
        subagentId: fixture.taskA.id,
      });
    }).pipe(Effect.provide(layerTest));

    expect(handoff).toMatchObject({
      subagentId: fixture.taskA.id,
      childRunId: fixture.runA.id,
      completionDelivery: null,
      requestedModel: {
        model: "requested-model",
        selection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "requested-model",
        },
      },
      executedModel: "executed-model-a",
      roundAssociation: "run_delegated_task_id",
      target: { kind: "local", threadId: fixture.childThreadId },
      childThreadState: "available",
      result: {
        source: "child_run",
        messageId: fixture.final.message.id,
        turnItemId: fixture.final.turnItem.id,
      },
      navigation: { kind: "result", messageId: fixture.final.message.id },
    });
    expect(handoff?.result.body.text).toBe("Final result A");
    expect(dispatched).toEqual([]);
    expect(
      reads.find(
        (read) =>
          read.threadId === fixture.childThreadId && read.fields.join() === "messages,turnItems",
      )?.filter,
    ).toMatchObject({ messageRunIds: [fixture.runA.id], turnItemRunId: fixture.runA.id });
    expect(
      reads.find(
        (read) =>
          read.threadId === fixture.parentThreadId && read.fields.join() === "contextTransfers",
      )?.filter,
    ).toMatchObject({
      contextTransferTypes: ["subagent_result"],
      contextTransferSourceThreadIds: [fixture.childThreadId],
      contextTransferTargetThreadIds: [fixture.parentThreadId],
      contextTransferTargetRunIds: [fixture.parentRunId],
    });
  }),
);

it.effect("resolves a spawn task through unbound restart continuations", () =>
  Effect.gen(function* () {
    const fixture = handoffFixture();
    const spawnRun = {
      ...fixture.runA,
      id: RunId.make("run:handoff:spawn"),
      ordinal: 1,
      delegatedTaskId: undefined,
      activeAttemptId: "attempt:handoff:spawn" as never,
      userMessageId: MessageId.make("message:handoff:spawn:user"),
    };
    const continuation1 = {
      ...spawnRun,
      id: RunId.make("run:handoff:continuation-1"),
      ordinal: 2,
      restartContinuationOfRunId: spawnRun.id,
      activeAttemptId: "attempt:handoff:continuation-1" as never,
      userMessageId: MessageId.make("message:handoff:continuation-1:user"),
    };
    const continuation2 = {
      ...spawnRun,
      id: RunId.make("run:handoff:continuation-2"),
      ordinal: 3,
      restartContinuationOfRunId: continuation1.id,
      activeAttemptId: "attempt:handoff:continuation-2" as never,
      userMessageId: MessageId.make("message:handoff:continuation-2:user"),
    };
    const unrelated = {
      ...spawnRun,
      id: RunId.make("run:handoff:unrelated"),
      ordinal: 4,
      activeAttemptId: "attempt:handoff:unrelated" as never,
      userMessageId: MessageId.make("message:handoff:unrelated:user"),
    };
    const resultMessageId = MessageId.make("message:handoff:continuation-2:result");
    const continuationResult = {
      message: {
        ...fixture.final.message,
        id: resultMessageId,
        runId: continuation2.id,
        text: "Continuation two result",
      },
      turnItem: {
        ...fixture.final.turnItem,
        id: TurnItemId.make("item:handoff:continuation-2:result"),
        runId: continuation2.id,
        messageId: resultMessageId,
        text: "Continuation two result",
      },
    };
    const unrelatedResult = {
      message: {
        ...fixture.other.message,
        id: MessageId.make("message:handoff:unrelated:result"),
        runId: unrelated.id,
        text: "Unrelated later result",
      },
      turnItem: {
        ...fixture.other.turnItem,
        id: TurnItemId.make("item:handoff:unrelated:result"),
        runId: unrelated.id,
        messageId: MessageId.make("message:handoff:unrelated:result"),
        text: "Unrelated later result",
      },
    };
    const providerTurns = [spawnRun, continuation1, continuation2, unrelated].map((run, index) => ({
      ...fixture.providerTurn,
      id: `provider-turn:handoff:${run.id}`,
      runAttemptId: run.activeAttemptId,
      ordinal: index + 1,
      model: `executed-model-${index + 1}`,
    }));
    const resultTransfer = {
      ...(fixture.transfers[0] as unknown as OrchestrationV2ContextTransfer),
      id: "transfer:handoff:continuation-2" as OrchestrationV2ContextTransfer["id"],
      sourcePoint: {
        threadId: fixture.childThreadId,
        runId: continuation2.id,
        turnItemId: continuationResult.turnItem.id,
      },
    } satisfies OrchestrationV2ContextTransfer;
    const spawnTransfer = {
      ...(fixture.transfers[0] as unknown as OrchestrationV2ContextTransfer),
      id: "transfer:handoff:spawn" as OrchestrationV2ContextTransfer["id"],
      type: "subagent_spawn",
      sourceThreadId: fixture.parentThreadId,
      targetThreadId: fixture.childThreadId,
      sourcePoint: { threadId: fixture.parentThreadId },
      targetRunId: spawnRun.id,
    } satisfies OrchestrationV2ContextTransfer;
    const layerTest = subagentHandoffLayer({
      dispatched: [],
      getThreadShell: () => ({
        id: fixture.childThreadId,
        lineage: {
          parentThreadId: fixture.parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: fixture.parentThreadId,
        },
        deletedAt: null,
      }),
      getThreadRecords: (threadId, fields) => {
        if (threadId === fixture.parentThreadId) {
          return {
            thread: { id: threadId },
            subagents: [fixture.taskA],
            ...(fields.includes("contextTransfers") ? { contextTransfers: [resultTransfer] } : {}),
          };
        }
        return {
          thread: {
            id: threadId,
            forkedFrom: { type: "node", nodeId: fixture.taskA.id },
          },
          runs: [spawnRun, continuation1, continuation2, unrelated],
          contextTransfers: [spawnTransfer],
          providerThreads: [fixture.providerThread],
          providerTurns,
          messages: [continuationResult.message, unrelatedResult.message],
          turnItems: [continuationResult.turnItem, unrelatedResult.turnItem],
        };
      },
    });
    const handoff = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* service.getSubagentHandoff({
        parentThreadId: fixture.parentThreadId,
        subagentId: fixture.taskA.id,
      });
    }).pipe(Effect.provide(layerTest));

    expect(handoff).toMatchObject({
      childRunId: continuation2.id,
      executedModel: "executed-model-3",
      roundAssociation: "spawn_transfer",
      result: {
        source: "child_run",
        messageId: continuationResult.message.id,
        turnItemId: continuationResult.turnItem.id,
      },
      navigation: { kind: "result", messageId: continuationResult.message.id },
    });
    expect(handoff?.result.body.text).toBe("Continuation two result");
  }),
);

it.effect("does not use an invalid transfer anchor or fall back to child latest", () =>
  Effect.gen(function* () {
    const fixture = handoffFixture();
    const transfers = fixture.transfers.map((transfer, index) => {
      if (index !== 0) return transfer;
      const typed = transfer as unknown as OrchestrationV2ContextTransfer;
      return {
        ...typed,
        sourcePoint: {
          ...typed.sourcePoint,
          providerTurnRef: {
            driver: ProviderDriverKind.make("codex"),
            nativeId: "other-turn",
            strength: "strong",
          },
        },
      } satisfies OrchestrationV2ContextTransfer;
    });
    const layerTest = subagentHandoffLayer({
      dispatched: [],
      getThreadShell: () => ({
        id: fixture.childThreadId,
        lineage: {
          parentThreadId: fixture.parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: fixture.parentThreadId,
        },
        deletedAt: null,
      }),
      getThreadRecords: (threadId, fields) => {
        if (threadId === fixture.parentThreadId) {
          return {
            thread: { id: threadId },
            subagents: [fixture.taskA, fixture.taskB],
            ...(fields.includes("contextTransfers") ? { contextTransfers: transfers } : {}),
          };
        }
        return {
          thread: { id: threadId },
          runs: [fixture.runA, fixture.runB],
          contextTransfers: [],
          providerThreads: [fixture.providerThread],
          providerTurns: [fixture.providerTurn],
          messages: [fixture.final.message, fixture.laterCommentary.message, fixture.other.message],
          turnItems: [
            fixture.final.turnItem,
            fixture.laterCommentary.turnItem,
            fixture.other.turnItem,
          ],
        };
      },
    });
    const handoff = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* service.getSubagentHandoff({
        parentThreadId: fixture.parentThreadId,
        subagentId: fixture.taskA.id,
      });
    }).pipe(Effect.provide(layerTest));

    expect(handoff).toMatchObject({
      childRunId: null,
      executedModel: null,
      roundAssociation: "unavailable",
      navigation: null,
      result: {
        source: "parent_record",
        messageId: null,
        turnItemId: null,
      },
    });
    expect(handoff?.result.body.text).toBe("Parent delivery A");
  }),
);

it.effect("keeps a remote task bound to its recorded environment without remote reads", () =>
  Effect.gen(function* () {
    const fixture = handoffFixture();
    const remoteEnvironmentId = EnvironmentId.make("environment:handoff:remote");
    const remoteThreadId = ThreadId.make("thread:handoff:remote-child");
    const remoteRunId = RunId.make("run:handoff:remote-child");
    const task = {
      ...fixture.taskA,
      childThreadId: null,
      remoteChild: {
        environmentId: remoteEnvironmentId,
        threadId: remoteThreadId,
        label: "Remote machine",
        runId: remoteRunId,
      },
    };
    const reads: ThreadId[] = [];
    const layerTest = subagentHandoffLayer({
      dispatched: [],
      getThreadShell: () => {
        throw new Error("remote handoff must not read a local child shell");
      },
      getThreadRecords: (threadId) => {
        reads.push(threadId);
        return {
          thread: { id: threadId },
          subagents: [task],
        };
      },
    });
    const handoff = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* service.getSubagentHandoff({
        parentThreadId: fixture.parentThreadId,
        subagentId: task.id,
      });
    }).pipe(Effect.provide(layerTest));

    expect(reads).toEqual([fixture.parentThreadId]);
    expect(handoff).toMatchObject({
      childRunId: null,
      executedModel: null,
      roundAssociation: "unavailable",
      navigation: null,
      result: { source: "parent_record" },
      target: {
        kind: "remote",
        environmentId: remoteEnvironmentId,
        threadId: remoteThreadId,
        runId: remoteRunId,
      },
      childThreadState: "unknown",
    });
  }),
);

it.effect("does not expose T3 handoff semantics for a provider-native subagent", () =>
  Effect.gen(function* () {
    const fixture = handoffFixture();
    const task = { ...fixture.taskA, origin: "provider_native" as const };
    const layerTest = subagentHandoffLayer({
      dispatched: [],
      getThreadShell: () => {
        throw new Error("provider-native handoff must not read a child shell");
      },
      getThreadRecords: (threadId) => ({
        thread: { id: threadId },
        subagents: [task],
      }),
    });
    const handoff = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* service.getSubagentHandoff({
        parentThreadId: fixture.parentThreadId,
        subagentId: task.id,
      });
    }).pipe(Effect.provide(layerTest));

    expect(handoff).toBeNull();
  }),
);

it.effect("falls back to the parent record when the child thread was deleted", () =>
  Effect.gen(function* () {
    const fixture = handoffFixture();
    const dispatched: Array<string> = [];
    const reads: Array<{ readonly threadId: ThreadId; readonly fields: ReadonlyArray<string> }> =
      [];
    const layerTest = subagentHandoffLayer({
      dispatched,
      getThreadShell: () => ({
        id: fixture.childThreadId,
        lineage: {
          parentThreadId: fixture.parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: fixture.parentThreadId,
        },
        deletedAt: DateTime.makeUnsafe("2026-11-11T02:00:00.000Z"),
      }),
      getThreadRecords: (threadId, fields) => {
        reads.push({ threadId, fields });
        return {
          thread: { id: threadId },
          subagents: [fixture.taskA],
          contextTransfers: fixture.transfers,
        };
      },
    });
    const handoff = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* service.getSubagentHandoff({
        parentThreadId: fixture.parentThreadId,
        subagentId: fixture.taskA.id,
      });
    }).pipe(Effect.provide(layerTest));

    expect(handoff).toMatchObject({
      childThreadState: "deleted",
      childRunId: null,
      roundAssociation: "unavailable",
      executedModel: null,
      result: { source: "parent_record", messageId: null, turnItemId: null },
    });
    expect(handoff?.result.body.text).toBe("Parent delivery A");
    expect(reads.every((read) => read.threadId === fixture.parentThreadId)).toBe(true);
    expect(dispatched).toEqual([]);
  }),
);

it.effect("does not present commentary as a final result for an active round", () =>
  Effect.gen(function* () {
    const fixture = handoffFixture();
    const activeTask = {
      ...fixture.taskA,
      result: null,
      status: "running" as const,
      completedAt: null,
    };
    const layerTest = subagentHandoffLayer({
      dispatched: [],
      getThreadShell: () => ({
        id: fixture.childThreadId,
        lineage: {
          parentThreadId: fixture.parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: fixture.parentThreadId,
        },
        deletedAt: null,
      }),
      getThreadRecords: (threadId) => ({
        thread: { id: threadId },
        subagents: [activeTask],
        contextTransfers: fixture.transfers,
        runs: [fixture.runA, fixture.runB],
        providerThreads: [fixture.providerThread],
        providerTurns: [fixture.providerTurn],
        messages: [fixture.final.message, fixture.laterCommentary.message],
        turnItems: [fixture.final.turnItem, fixture.laterCommentary.turnItem],
      }),
    });
    const handoff = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* service.getSubagentHandoff({
        parentThreadId: fixture.parentThreadId,
        subagentId: fixture.taskA.id,
      });
    }).pipe(Effect.provide(layerTest));

    expect(handoff).toMatchObject({
      executionStatus: "running",
      result: {
        source: null,
        body: { availability: "unavailable", text: "" },
      },
      navigation: { kind: "round", messageId: fixture.runA.userMessageId },
    });
  }),
);

it.effect("pages a handoff body, restarts a changed revision, and reports a stale offset", () =>
  Effect.gen(function* () {
    const fixture = handoffFixture();
    const task = {
      ...fixture.taskA,
      prompt: "0123456789",
      result: "abcdefghij",
      status: "running" as const,
      completedAt: null,
    };
    const deliveryRevision = `parent:${task.id}:none:${DateTime.formatIso(task.updatedAt)}`;
    const layerTest = subagentHandoffLayer({
      dispatched: [],
      getThreadShell: () => ({
        id: fixture.childThreadId,
        lineage: {
          parentThreadId: fixture.parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: fixture.parentThreadId,
        },
        deletedAt: DateTime.makeUnsafe("2026-11-11T02:00:00.000Z"),
      }),
      getThreadRecords: (threadId) => ({
        thread: { id: threadId },
        subagents: [task],
      }),
    });
    const handoffs = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* Effect.all([
        service.getSubagentHandoff({
          parentThreadId: fixture.parentThreadId,
          subagentId: task.id,
          maxChars: 4,
        }),
        service.getSubagentHandoff({
          parentThreadId: fixture.parentThreadId,
          subagentId: task.id,
          promptOffset: 4,
          maxChars: 4,
        }),
        service.getSubagentHandoff({
          parentThreadId: fixture.parentThreadId,
          subagentId: task.id,
          promptOffset: 20,
          maxChars: 4,
        }),
        service.getSubagentHandoff({
          parentThreadId: fixture.parentThreadId,
          subagentId: task.id,
          deliveryOffset: 4,
          revisions: {
            prompt: `prompt:${task.id}`,
            result: "result:unchanged",
            delivery: "parent:stale",
          },
          maxChars: 4,
        }),
        service.getSubagentHandoff({
          parentThreadId: fixture.parentThreadId,
          subagentId: task.id,
          deliveryOffset: 4,
          revisions: {
            prompt: `prompt:${task.id}`,
            result: "result:unchanged",
            delivery: deliveryRevision,
          },
          maxChars: 4,
        }),
        service.getSubagentHandoff({
          parentThreadId: fixture.parentThreadId,
          subagentId: task.id,
          resultOffset: 4,
          revisions: {
            prompt: `prompt:${task.id}`,
            result: deliveryRevision,
            delivery: deliveryRevision,
          },
          maxChars: 4,
        }),
      ]);
    }).pipe(Effect.provide(layerTest));

    expect(handoffs[0]?.prompt).toMatchObject({
      availability: "available",
      text: "0123",
      nextOffset: 4,
    });
    expect(handoffs[0]?.result.body).toMatchObject({
      availability: "available",
      text: "abcd",
      nextOffset: 4,
    });
    expect(handoffs[1]?.prompt).toMatchObject({
      availability: "available",
      text: "4567",
      nextOffset: 8,
    });
    expect(handoffs[2]?.prompt).toMatchObject({
      availability: "unavailable",
      text: "",
      nextOffset: null,
    });
    expect(handoffs[3]?.deliveryResult).toMatchObject({
      availability: "available",
      revision: deliveryRevision,
      text: "abcd",
      nextOffset: 4,
    });
    expect(handoffs[4]?.deliveryResult).toMatchObject({
      availability: "available",
      text: "efgh",
      nextOffset: 8,
    });
    expect(handoffs[5]?.result.body).toMatchObject({
      availability: "available",
      revision: deliveryRevision,
      text: "efgh",
      nextOffset: 8,
    });
  }),
);
