import {
  AuthProvidersManageScope,
  ProviderDriverKind,
  type AntigravityCliUsageResult,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { LimitWindows } from "./UsageLimits";

const DRIVER = ProviderDriverKind.make("antigravity");
const CLI_NAME = "Antigravity CLI";
const STATUS_COPY = {
  busy: msg("A CLI quota check is already running. Try again when it finishes."),
  signInRequired: msg("Open agy in Terminal and sign in, then refresh here."),
  notInstalled: msg("Install the Antigravity CLI to check quota."),
  updateRequired: msg("Update the Antigravity CLI to use the quota command."),
  failed: msg("Could not check Antigravity CLI quota. Try again."),
};

export function useAntigravityCliLimitsEnvironment(
  selected: ReadonlySet<EnvironmentId> | null,
): EnvironmentId | null {
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  if (!environmentId || !canManage || (selected !== null && !selected.has(environmentId))) {
    return null;
  }
  const presentation = presentations.get(environmentId);
  return presentation?.connection.phase === "connected" &&
    presentation.serverConfig?.providers.some(
      (provider) =>
        provider.driver === DRIVER && provider.enabled && provider.auth.type === "oauth-personal",
    )
    ? environmentId
    : null;
}

export function AntigravityCliLimits({
  environmentId,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly now: number;
}) {
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const read = useAtomCommand(serverEnvironment.readAntigravityCliUsage, { reportFailure: false });
  const inFlight = useRef(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<AntigravityCliUsageResult | null>(null);
  const refresh = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    setResult(null);
    try {
      const next = await read({ environmentId, input: {} });
      setResult(next._tag === "Success" ? next.value : { status: "failed" });
    } catch {
      setResult({ status: "failed" });
    }
    inFlight.current = false;
    setLoading(false);
  };
  const limits = result?.status === "ready" ? result.limits : null;
  const displayNow = Math.max(now, limits ? Date.parse(limits.checkedAt) : 0);
  const windows = limits?.windows.filter(
    (window) => !window.resetsAt || Date.parse(window.resetsAt) > displayNow,
  );

  return (
    <section className="space-y-3 rounded-lg border border-border/60 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-sm font-medium">{CLI_NAME}</h2>
          <p className="text-xs text-muted-foreground">
            <T>Quota for the account signed in to agy in Terminal.</T>
          </p>
        </div>
        <Button
          variant="outline"
          size="xs"
          onClick={() => void refresh()}
          aria-busy={loading}
          disabled={loading}
        >
          {loading ? <T>Checking quota…</T> : <T>Refresh Antigravity quota</T>}
        </Button>
      </div>
      {limits ? (
        <>
          {windows?.length ? (
            <LimitWindows driver={DRIVER} windows={windows} now={displayNow} wrapLabels />
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>This quota snapshot expired. Refresh to see current limits.</T>
            </p>
          )}
          <p role="status" className="text-xs text-muted-foreground">
            <T>
              Checked <Var>{formatDateTimeTimestamp(limits.checkedAt, timestampFormat)}</Var>
            </T>
          </p>
        </>
      ) : result && result.status !== "ready" ? (
        <p role="status" className="text-xs text-muted-foreground">
          {m(STATUS_COPY[result.status])}
        </p>
      ) : null}
    </section>
  );
}
