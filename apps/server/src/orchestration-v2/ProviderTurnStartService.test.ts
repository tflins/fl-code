import { expect, it } from "@effect/vitest";
import { CommandId, ThreadId, MessageId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Orchestrator from "./Orchestrator.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

it.effect("fails the run when code Q&A has no provider that can enforce read-only", () => {
  const instanceId = ProviderInstanceId.make("grok");
  const threadId = ThreadId.make("code-qa-policy");
  const driver = ProviderDriverKind.make("grok");
  let supported = true;
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name: "code-qa-policy" },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: () => Effect.die("Read-only policy must reject before session start"),
      },
    ]),
    {
      runEffectWorker: false,
      runtimePolicy: {
        resolve: ({ thread }) =>
          supported
            ? Effect.succeed({
                runtimeMode: thread.runtimeMode,
                interactionMode: thread.interactionMode,
                cwd: null,
              })
            : Effect.fail(
                new RuntimePolicy.RuntimePolicyCodeQaUnsupportedError({
                  threadId,
                  providerInstanceId: instanceId,
                  driver: "grok",
                }),
              ),
      },
    },
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      branch: null,
      worktreePath: null,
      commandId: CommandId.make("qa-create"),
      threadId,
      projectId: ProjectId.make("qa-project"),
      title: "Code Q&A",
      modelSelection: { instanceId, model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      threadId,
      commandId: CommandId.make("qa-send"),
      messageId: MessageId.make("qa-message"),
      text: "Continue",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    supported = false;
    yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
    const projection = yield* orchestrator.getThreadProjection(threadId);
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toContainEqual(
      expect.objectContaining({
        type: "error",
        failure: expect.objectContaining({
          message:
            "Code Q&A is read-only, and grok cannot enforce that sandbox. Choose a Codex or Claude model for this chat.",
        }),
      }),
    );
  }).pipe(Effect.provide(layer));
});
