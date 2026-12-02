import type { AntigravityCliUsageResult, ServerProviderUsageWindow } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { AntigravityInstallation } from "./AntigravityInstallation.ts";

const MIN_CLI_VERSION = "1.5.14";
const MAX_OUTPUT_BYTES = 512 * 1024;
const SIGN_IN_REQUIRED = /authentication required|unauthenticated|not (?:logged|signed) in/i;

const Bucket = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});
const CliResponse = Schema.Struct({
  status: Schema.optional(Schema.String),
  num_turns: Schema.optional(Schema.Number),
  conversation_id: Schema.optional(Schema.String),
  command: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      data: Schema.Struct({
        groups: Schema.Array(
          Schema.Struct({
            name: Schema.optional(Schema.String),
            buckets: Schema.optional(Schema.Array(Bucket)),
          }),
        ),
      }),
    }),
  ),
});
const decodeResponse = Schema.decodeUnknownOption(Schema.fromJsonString(CliResponse));

function quotaWindow(
  groupName: string | undefined,
  bucket: typeof Bucket.Type,
): ServerProviderUsageWindow | undefined {
  const id = bucket.id?.trim();
  const fraction = bucket.remaining_fraction;
  if (!id || bucket.disabled || fraction === undefined || fraction < 0 || fraction > 1) return;
  const kind = bucket.window === "5h" ? "session" : bucket.window === "weekly" ? "weekly" : "other";
  const windowDurationMins = kind === "session" ? 300 : kind === "weekly" ? 10_080 : undefined;
  const name = kind === "session" ? "5-hour" : kind === "weekly" ? "Weekly" : bucket.name?.trim();
  const group = groupName?.trim() || id;
  const reset = bucket.reset_time ? DateTime.make(bucket.reset_time) : Option.none();
  const resetsAt =
    Option.isSome(reset) && DateTime.toEpochMillis(reset.value) >= 946_684_800_000
      ? DateTime.formatIso(reset.value)
      : undefined;
  return {
    id,
    kind,
    label: name ? `${group} · ${name}` : group,
    usedPercent: (1 - fraction) * 100,
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

export function parseAntigravityCliUsage(
  output: string,
  checkedAt: string,
): AntigravityCliUsageResult {
  // agy normally emits one JSON record. Some versions print diagnostics on preceding lines.
  const full = decodeResponse(output);
  const responses = Option.isSome(full)
    ? [full.value]
    : output.split(/\r?\n/u).flatMap((line) => Option.toArray(decodeResponse(line)));
  if (
    responses.some(
      (response) => (response.num_turns ?? 0) > 0 || Boolean(response.conversation_id?.trim()),
    )
  ) {
    return { status: "updateRequired" };
  }
  const usage = responses.find(
    (response) => response.status === "SUCCESS" && response.command?.name === "usage",
  );
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const group of usage?.command?.data.groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      const window = quotaWindow(group.name, bucket);
      if (window) windows.set(window.id, window);
    }
  }
  if (windows.size > 0) {
    return { status: "ready", limits: makeUsageLimits({ checkedAt, windows: windows.values() }) };
  }
  return { status: SIGN_IN_REQUIRED.test(output) ? "signInRequired" : "failed" };
}

const PROFILE_ENV =
  /^(GEMINI_(HOME|API_KEY)|GOOGLE_(API_KEY|APPLICATION_CREDENTIALS|CLOUD_(PROJECT|LOCATION|QUOTA_PROJECT)|GENAI_USE_VERTEXAI)|GCLOUD_PROJECT|CLOUDSDK_CORE_PROJECT|SSH_(CONNECTION|CLIENT|TTY|AUTH_SOCK)|DISPLAY|WAYLAND_DISPLAY|ELECTRON_RUN_AS_NODE|CHROME_CRASHPAD_PIPE_NAME|AGY_(ACP|CLI)_.*)$/i;

class CliSignInRequired extends Schema.TaggedError<CliSignInRequired>()("CliSignInRequired", {}) {}
const isCliSignInRequired = Schema.is(CliSignInRequired);

export class AntigravityCliUsage extends Context.Service<
  AntigravityCliUsage,
  { readonly read: Effect.Effect<AntigravityCliUsageResult> }
>()("t3/provider/AntigravityCliUsage") {
  static readonly layer = Layer.effect(
    AntigravityCliUsage,
    Effect.gen(function* () {
      const installation = yield* AntigravityInstallation;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const host = yield* HostProcess.Environment;
      const platform = yield* HostProcess.Platform;
      const gate = yield* Semaphore.make(1);
      const unsupported = new Set<string>();
      // Use the host CLI sign-in and leave all credential handling inside the native runtime.
      const env = {
        ...Object.fromEntries(Object.entries(host).filter(([key]) => !PROFILE_ENV.test(key))),
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        ...(platform === "win32" ? {} : { BROWSER: "/usr/bin/false" }),
      };

      const run = Effect.fn("AntigravityCliUsage.run")(
        function* (command: string, args: readonly string[], cwd: string) {
          const child = yield* spawner.spawn(
            ChildProcess.make(command, args, { cwd, env, extendEnv: false, stdin: "ignore" }),
          );
          // The headless sign-in prompt can wait indefinitely even with stdin closed.
          const stderr = child.stderr.pipe(
            Stream.decodeText(),
            Stream.runFoldEffect(
              () => "",
              (tail, text) => {
                const next = tail + text;
                return SIGN_IN_REQUIRED.test(next)
                  ? Effect.fail(new CliSignInRequired())
                  : Effect.succeed(next.slice(-256));
              },
            ),
          );
          const [stdout, , exitCode] = yield* Effect.all(
            [
              collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_OUTPUT_BYTES }),
              stderr,
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          return stdout.truncated || stdout.invalidUtf8 || Number(exitCode) !== 0
            ? ""
            : stdout.text;
        },
        Effect.scoped,
        Effect.timeout("30 seconds"),
      );

      const read = Effect.gen(function* () {
        const resolved = yield* installation.acquire(undefined, env).pipe(Effect.option);
        if (Option.isNone(resolved)) return { status: "notInstalled" } as const;
        const executable = resolved.value;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "fl-code-agy-usage-" });
        const version =
          executable.version ?? (yield* run(executable.executablePath, ["--version"], cwd)).trim();
        const identity = `${version}:${executable.executablePath}`;
        // Older print-mode builds can pass an unrecognized /usage to a model as a prompt.
        if (
          !parseSemver(version) ||
          compareSemverVersions(version, MIN_CLI_VERSION) < 0 ||
          unsupported.has(identity)
        ) {
          return { status: "updateRequired" } as const;
        }
        const output = yield* run(
          executable.executablePath,
          [
            "-p",
            "/usage",
            "--output-format",
            "json",
            "--print-timeout",
            "20s",
            "--log-file",
            platform === "win32" ? "NUL" : "/dev/null",
          ],
          cwd,
        );
        const result = parseAntigravityCliUsage(output, DateTime.formatIso(yield* DateTime.now));
        if (result.status === "updateRequired") unsupported.add(identity);
        return result;
      }).pipe(
        Effect.scoped,
        Effect.catch((error): Effect.Effect<AntigravityCliUsageResult> =>
          Effect.succeed({
            status: isCliSignInRequired(error) ? "signInRequired" : "failed",
          }),
        ),
        gate.withPermitsIfAvailable(1),
        Effect.map(Option.getOrElse((): AntigravityCliUsageResult => ({ status: "busy" }))),
      );

      return { read };
    }),
  );
}
