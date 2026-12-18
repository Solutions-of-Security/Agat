import {useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";
import {api, ApiError} from "./lib/api";
import type {IntentView} from "./processIntent";
import {activeRunStage} from "./runProgress";
import type {AgatEvent, Run} from "./types";

type Observation = {key: string; view?: IntentView; problem?: string};

// A refresh never changes the revision of an open form. Mask the previous
// stage immediately, including the render before effect cleanup runs.
export function useProcessIntent(run: Run | null, projectId: string, enabled: boolean,
  accessRevision: number, events: AgatEvent[]) {
  const stage = enabled && run?.process && (run.status === "running" || run.status === "queued")
    ? activeRunStage(run) : null;
  const stageId = stage?.kind === "agent" && stage.attempt > 0 ? stage.id : null;
  const instanceId = run?.process?.instanceId;
  const key = stageId && instanceId ? JSON.stringify([projectId, instanceId, stageId, accessRevision]) : null;
  const [loaded, setLoaded] = useState<Observation | null>(null);
  const load = useRef<((prompt: boolean, force: boolean) => void) | null>(null);
  const refresh = useCallback((prompt = false) => load.current?.(prompt, true), []);
  const change = stageId ? events.filter(event => event.stageId === stageId &&
    (event.type.startsWith("process.intent.") || event.type === "stage.intent" || event.type === "stage.checkpoint")).at(-1)?.id : null;

  useLayoutEffect(() => {
    if (!key || !instanceId) {
      setLoaded(null);
      return;
    }
    let timer: number | undefined;
    let request: AbortController | null = null;
    let active = true;
    const next = (ms: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void read(), ms);
    };
    async function read(prompt = false, force = false) {
      if (!active || !key || !instanceId || (request && !force)) return;
      if (document.hidden && !force) return;
      window.clearTimeout(timer);
      request?.abort();
      const controller = new AbortController();
      request = controller;
      try {
        const view = await api.processIntent({projectId, instanceId}, controller.signal, prompt);
        if (controller.signal.aborted) return;
        setLoaded(view.stageId === stageId ? {key, view} : {key});
        next(view.resuming ? 2000 : 7000);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          setLoaded(error.status === 401 ? {key, problem: "Для управления этапом требуется вход."} : {key});
        } else {
          setLoaded(previous => ({key, view: previous?.key === key ? previous.view : undefined,
            problem: "Не удалось проверить состояние этапа. Показаны последние полученные данные."}));
          next(10000);
        }
      } finally {
        if (request === controller) request = null;
      }
    }
    const wake = () => { if (!document.hidden) void read(); };
    load.current = read;
    document.addEventListener("visibilitychange", wake);
    return () => {
      active = false;
      request?.abort();
      window.clearTimeout(timer);
      load.current = null;
      document.removeEventListener("visibilitychange", wake);
    };
  }, [key, stageId, projectId, instanceId]);

  useEffect(() => { load.current?.(false, false); }, [key, change, stage?.status]);
  const observation = key && loaded?.key === key ? loaded : null;
  return {key, stage, refresh, view: observation?.view, problem: observation?.problem};
}
