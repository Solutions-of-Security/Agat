import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import { runDetailsKey } from "../runProgress";
import type { Run } from "../types";

type Loaded = {key: string; text?: string; failed?: true};

// The overview carries only a marker for a stored process result. A branch
// output must never stand in for the aggregate while reading it or on failure.
export function useProcessResult(run: Run | null, projectId: string, visible: boolean) {
  const [loaded, setLoaded] = useState<Loaded>();
  const [attempt, setAttempt] = useState(0);
  const summary = run?.status === "completed" ? run.process?.result : undefined;
  const runId = run?.id;
  const identity = runDetailsKey(projectId, run);
  const key = summary ? identity + ":" + attempt : null;
  const direct = summary?.source === "instance" && typeof summary.text === "string" ? summary.text : undefined;
  useEffect(() => {
    if (!key || !runId || !visible || typeof direct === "string" || activeProjectId() !== projectId) return;
    const controller = new AbortController();
    void api.getRun(runId, controller.signal).then(next => {
      if (controller.signal.aborted || activeProjectId() !== projectId) return;
      if (runDetailsKey(projectId, next) !== identity || next.status !== "completed" || !next.process
        || next.process.result?.source !== "instance" || typeof next.process.result.text !== "string") {
        throw new Error("Unexpected process result");
      }
      setLoaded({key, text: next.process.result.text});
    }).catch(() => {
      if (!controller.signal.aborted && activeProjectId() === projectId) setLoaded({key, failed: true});
    });
    return () => controller.abort();
  }, [key, identity, runId, projectId, visible, direct]);
  if (!key) return null;
  const current = loaded?.key === key ? loaded : null;
  return {text: direct ?? current?.text, failed: direct === undefined && current?.failed, retry: () => setAttempt(n => n + 1)};
}
