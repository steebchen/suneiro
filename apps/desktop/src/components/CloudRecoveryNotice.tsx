import { useEffect, useRef, useState } from "react";
import { HardDriveDownload, Loader2 } from "lucide-react";
import { actions, useStore } from "../lib/store";
import { isCloudWorkspace } from "../lib/cloud";
import {
  confirmRecoverySnapshot,
  recoveryBlocksSend,
  recoveryIdentityMatches,
  type RecoverySnapshot,
  recoveryCanPreview,
} from "../lib/cloudRecovery";

const phaseText = {
  idle: "No resource recovery is in progress.",
  unconfirmed:
    "Recovery acknowledgement is unconfirmed. Check status; do not resubmit.",
  stopping:
    "Recovery accepted: waiting for resources to stop. This is not ready.",
  reserved: "Recovery resources are reserved. Restoration is not complete.",
  restored:
    "Resources restored. The conversation and transcript have not been rolled back.",
  uncertain:
    "Recovery outcome is uncertain. Check status only; no recovery request was replayed.",
};

export function CloudRecoveryNotice({
  sessionId,
  workspaceId,
}: {
  sessionId: string;
  workspaceId: string;
}) {
  const cloud = useStore((state) =>
    isCloudWorkspace(
      state.workspaces.find((workspace) => workspace.id === workspaceId),
    ),
  );
  const offered = useStore(
    (state) =>
      state.cloudFeatures.recovery === true &&
      state.cloudScopes.includes("tasks:read"),
  );
  const canRequest = useStore(
    (state) =>
      state.cloudFeatures.recovery === true &&
      state.cloudScopes.includes("tasks:write"),
  );
  const endpoint = useStore((state) => state.cloudAccount?.endpoint ?? "");
  const subject = useStore((state) => state.cloudAccount?.subject ?? null);
  const connected = useStore((state) => state.cloudAccount?.connected ?? false);
  const metadata = useStore(
    (state) => state.views[sessionId]?.cloudRecovery ?? null,
  );
  const held = useStore(
    (state) => state.views[sessionId]?.cloudRecoveryHold ?? false,
  );
  const pending = useStore(
    (state) => state.views[sessionId]?.cloudRecoveryPending ?? null,
  );
  const recoveryView = {
    cloudRecovery: metadata,
    cloudRecoveryPending: pending,
    cloudRecoveryHold: held,
  };
  const blocked = recoveryBlocksSend(recoveryView);
  const canPreview = recoveryCanPreview(recoveryView);
  const [snapshot, setSnapshot] = useState<RecoverySnapshot | null>(null);
  const [selected, setSelected] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestGeneration = useRef(0);

  useEffect(() => {
    requestGeneration.current++;
    setSnapshot(null);
    setSelected("");
    setConfirmed(false);
    setError(null);
    setBusy(false);
    return () => {
      requestGeneration.current++;
    };
  }, [sessionId, workspaceId, endpoint, subject, connected]);

  const preview = async () => {
    if (!offered || !canPreview || busy) return;
    const generation = ++requestGeneration.current;
    setBusy(true);
    setError(null);
    setSnapshot(null);
    setSelected("");
    setConfirmed(false);
    try {
      const result = await actions.previewCloudRecovery(sessionId);
      if (generation !== requestGeneration.current) return;
      if (result) setSnapshot(result);
      else
        setError(
          "Resource recovery preview is unavailable. No recovery was requested.",
        );
    } finally {
      if (generation === requestGeneration.current) setBusy(false);
    }
  };
  const confirm = async () => {
    if (
      !snapshot ||
      !confirmed ||
      !canRequest ||
      !canPreview ||
      busy ||
      !/^(0|[1-9][0-9]*)$/.test(selected)
    )
      return;
    const backup = snapshot.preview.backups[Number(selected)];
    if (
      !backup ||
      !recoveryIdentityMatches(snapshot.identity, {
        workspaceId,
        sessionId,
        endpoint,
        subject,
      })
    ) {
      setError(
        "Cloud identity changed. Request a new preview before confirming.",
      );
      return;
    }
    const confirmation = confirmRecoverySnapshot(
      snapshot,
      backup.generation,
      confirmed,
    );
    const generation = ++requestGeneration.current;
    setBusy(true);
    setError(null);
    setSnapshot(null);
    setSelected("");
    setConfirmed(false);
    try {
      await actions.requestCloudRecovery(sessionId, confirmation);
    } finally {
      if (generation === requestGeneration.current) setBusy(false);
    }
  };
  const status = async () => {
    if (busy) return;
    const generation = ++requestGeneration.current;
    setBusy(true);
    setError(null);
    try {
      await actions.checkCloudRecovery(sessionId);
    } finally {
      if (generation === requestGeneration.current) setBusy(false);
    }
  };

  if (!cloud || (!offered && !metadata?.operationId && !held && !pending))
    return null;
  const hasOperation = !!metadata?.operationId || !!pending;
  const text =
    pending === "requesting"
      ? "Requesting explicit resource recovery; this is not ready."
      : pending === "unconfirmed"
        ? "Recovery acknowledgement is unconfirmed. Check status only; no request was replayed."
        : metadata?.status === "idle" && metadata.operationId
          ? "Recovery request was rejected. Review a fresh preview before confirming again."
          : metadata
            ? phaseText[metadata.status]
            : "Recover resources only after reviewing an available published snapshot.";

  return (
    <section
      aria-label="Cloud resource recovery"
      className="mx-auto w-full max-w-3xl px-5 pb-3 text-xs text-muted"
    >
      <div role="status" className="flex flex-wrap items-center gap-2">
        <HardDriveDownload size={12} />
        <span className="font-medium">Resource recovery</span>
        {busy && <Loader2 size={12} className="animate-spin" />}
        {offered && canPreview && (
          <button
            type="button"
            disabled={busy || !connected}
            onClick={() => void preview()}
            className="rounded border border-border px-2 py-1 hover:bg-hover disabled:opacity-50"
          >
            Preview resource recovery
          </button>
        )}
        {hasOperation && (
          <button
            type="button"
            disabled={busy || pending === "requesting" || !connected}
            onClick={() => void status()}
            className="rounded border border-border px-2 py-1 hover:bg-hover disabled:opacity-50"
          >
            Check recovery status
          </button>
        )}
      </div>
      <p className="mt-1">{text}</p>
      {(held || blocked) && (
        <p className="mt-1 text-warn">
          Desktop unsent follow-ups remain held until an explicit send.
          Previously accepted, undispatched server work may continue.
        </p>
      )}
      {!hasOperation && (
        <p className="mt-1">
          This is not transport reconnect or git checkpoint restore. Recovery
          keeps the same task and conversation; it does not extend their
          lifetime or roll back chat history.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-1 text-danger">
          {error}
        </p>
      )}
      {snapshot && (
        <form
          aria-label="Confirm resource recovery"
          className="mt-2 space-y-2 border-l border-border pl-3"
          onSubmit={(event) => {
            event.preventDefault();
            void confirm();
          }}
        >
          {snapshot.preview.available ? (
            <>
              <fieldset disabled={busy || blocked}>
                <legend>Published resource snapshot</legend>
                <div
                  role="radiogroup"
                  aria-label="Published recovery snapshot"
                  className="mt-1 max-h-28 space-y-1 overflow-y-auto"
                >
                  {snapshot.preview.backups.map((backup, index) => (
                    <label
                      key={backup.generation}
                      className="flex items-start gap-2"
                    >
                      <input
                        type="radio"
                        name="resource-recovery-snapshot"
                        value={String(index)}
                        checked={selected === String(index)}
                        onChange={() => {
                          setSelected(String(index));
                          setConfirmed(false);
                        }}
                        className="mt-0.5"
                      />
                      <span>
                        Resource snapshot from{" "}
                        {new Date(backup.createdAt).toLocaleString()} ·
                        published update {backup.publishedSeq}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <p>
                Only the previewed snapshot and its original revision/content
                pins will be submitted. A changed task or snapshot must be
                rejected, not silently replaced.
              </p>
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={busy || blocked}
                  onChange={(event) => setConfirmed(event.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I confirm resource recovery. Chat history is unchanged,
                  accepted server work may continue, and desktop follow-ups must
                  stay held until I explicitly send.
                </span>
              </label>
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={
                    !confirmed ||
                    selected === "" ||
                    !canRequest ||
                    !canPreview ||
                    busy
                  }
                  className="rounded border border-border px-2 py-1 hover:bg-hover disabled:opacity-50"
                >
                  Confirm resource recovery
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setSnapshot(null);
                    setSelected("");
                    setConfirmed(false);
                  }}
                  className="rounded px-2 py-1 hover:bg-hover"
                >
                  Cancel preview
                </button>
              </div>
            </>
          ) : (
            <>
              <p>
                {snapshot.preview.reason ??
                  "No published resource snapshot is available for explicit recovery."}
              </p>
              <button
                type="button"
                onClick={() => setSnapshot(null)}
                className="rounded px-2 py-1 hover:bg-hover"
              >
                Close preview
              </button>
            </>
          )}
        </form>
      )}
    </section>
  );
}
