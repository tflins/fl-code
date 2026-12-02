import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { AntigravityCliUsage, parseAntigravityCliUsage } from "./AntigravityCliUsage.ts";
import { AntigravityInstallation } from "./AntigravityInstallation.ts";

const checkedAt = "2026-12-02T10:00:00.000Z";
const usage = JSON.stringify({
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.75,
              reset_time: "2026-12-03T09:37:26Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            { id: "disabled", remaining_fraction: 1, disabled: true },
          ],
        },
      ],
    },
  },
});

it("parses a structured quota command and rejects a model turn", () => {
  assert.deepStrictEqual(parseAntigravityCliUsage(`Loading…\n${usage}`, checkedAt), {
    status: "ready",
    limits: {
      checkedAt,
      windows: [
        {
          id: "gemini-5h",
          label: "Gemini · 5-hour",
          kind: "session",
          usedPercent: 0,
          windowDurationMins: 300,
        },
        {
          id: "gemini-weekly",
          label: "Gemini · Weekly",
          kind: "weekly",
          usedPercent: 25,
          resetsAt: "2026-12-03T09:37:26.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  });
  assert.deepStrictEqual(parseAntigravityCliUsage(`${usage}\n{"num_turns":1}`, checkedAt), {
    status: "updateRequired",
  });
  assert.deepStrictEqual(parseAntigravityCliUsage('{"status":"SUCCESS"}', checkedAt), {
    status: "failed",
  });
});

it.effect("stops a signed-out CLI without reusing another provider's environment", () => {
  const spawner = ChildProcessSpawner.make((command) => {
    if (command._tag !== "StandardCommand") throw new Error("Expected a single CLI command");
    assert.deepStrictEqual(command.args.slice(0, 4), ["-p", "/usage", "--output-format", "json"]);
    assert.strictEqual(command.options.env?.HOME, "/terminal-profile");
    assert.isUndefined(command.options.env?.GEMINI_HOME);
    assert.isUndefined(command.options.env?.GOOGLE_API_KEY);
    assert.isUndefined(command.options.env?.SSH_CONNECTION);
    assert.strictEqual(command.options.stdin, "ignore");
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.never,
        stderr: Stream.encodeText(Stream.make("Authentication ", "required.")),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  const layer = AntigravityCliUsage.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HostProcess.Environment, {
          HOME: "/terminal-profile",
          GEMINI_HOME: "/managed-profile",
          GOOGLE_API_KEY: "fixture",
          SSH_CONNECTION: "fixture",
        }),
        Layer.mock(AntigravityInstallation)({
          managedDirectory: "/managed",
          acquire: () =>
            Effect.succeed({
              executablePath: "/managed/antigravity",
              source: "managed",
              version: "1.5.21",
              managedVersionDirectory: null,
            }),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const reader = yield* AntigravityCliUsage;
    assert.deepStrictEqual(yield* reader.read, { status: "signInRequired" });
  }).pipe(Effect.provide(layer));
});
