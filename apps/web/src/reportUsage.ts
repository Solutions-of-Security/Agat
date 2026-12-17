import { requestUuid } from "./reportTasks";

export type UsageSummary = import("../../coordinator/src/product-usage-contract").UsageMetrics & { source: "coordinator" };
type Entry = "pack" | "process";
type Write = (request: string, manifest: string, entry: Entry, signal: AbortSignal) => Promise<{ recorded: boolean }>;
const storageKey = (project: string, manifest: string, previous?: string) =>
  `agat.report-usage.v1:${project}:${manifest}:${previous ?? "new"}`;

export function forgetReportRequest(project: string, manifest: string, previous: string | undefined, request: string) {
  const key = storageKey(project, manifest, previous);
  try {
    if (sessionStorage.getItem(key)?.endsWith(":" + request)) sessionStorage.removeItem(key);
  } catch { /* Storage is optional. */ }
}

// No document text, subject or result is persisted. Reading a catalog never
// starts an observation. Start only on an explicit action in the selected project.
export function reportObservation(project: string, manifest: string, previous: string | undefined, entryPoint: Entry,
  send: Write, activeProject: () => string) {
  const key = storageKey(project, manifest, previous);
  let id: string | null = null, entry = entryPoint;
  let pending: Promise<string | undefined> | undefined;
  let recorded = false;
  function saved() {
    try {
      const [origin, request] = (sessionStorage.getItem(key) ?? "").split(":");
      if ((origin === "pack" || origin === "process") && requestUuid.test(request)) return { origin, request } as const;
    } catch { /* Storage is optional. */ }
    return null;
  }
  let draft = saved();
  function finish(request: string) {
    forgetReportRequest(project, manifest, previous, request);
    if (draft?.request === request) draft = null;
    if (id === request) {
      id = null; entry = entryPoint; pending = undefined; recorded = false;
    }
  }
  function discard() {
    const current = id ?? draft?.request;
    if (current) finish(current);
  }
  function allocate() {
    if (!globalThis.crypto?.randomUUID) return null;
    id = crypto.randomUUID();
    try { sessionStorage.setItem(key, entry + ":" + id); } catch { /* Keep the in-memory request. */ }
    return id;
  }
  async function sendStart(request: string, canReplace: boolean): Promise<string | undefined> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<null>(done => {
      timer = setTimeout(() => { controller.abort(); done(null); }, 1200);
    });
    try {
      const reply = await Promise.race([send(request, manifest, entry, controller.signal), deadline]);
      if (request === id) recorded = reply?.recorded === true;
    } catch (error) {
      // Retry only an unsubmitted draft that the server explicitly rejected.
      if (request === id && canReplace && activeProject() === project && error && typeof error === "object"
        && "status" in error && error.status === 409 && "code" in error && error.code === "usage_conflict") {
        forgetReportRequest(project, manifest, previous, request);
        draft = null;
        entry = entryPoint;
        const next = allocate();
        if (next) return sendStart(next, false);
      }
    } finally { clearTimeout(timer!); }
    return project === activeProject() && request === id ? request : undefined;
  }
  async function ensure() {
    if (project !== activeProject()) return undefined;
    if (pending) return pending;
    if (!id && draft) { id = draft.request; entry = draft.origin; }
    const request = id ?? allocate();
    if (!request || recorded) return request ?? undefined;
    const promise = sendStart(request, draft?.request === request);
    pending = promise;
    try { return await promise; }
    finally { if (pending === promise) pending = undefined; }
  }
  return { ensure, finish, discard, started: () => !!id, hasDraft: () => !!draft };
}

export type ReportObservation = ReturnType<typeof reportObservation>;

export function localDate(date: Date) {
  return [date.getFullYear().toString().padStart(4, "0"), String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")].join("-");
}

export function usageFilters(sample: string, cohort: string, from: string, through: string, now: Date) {
  const begin = new Date(from + "T00:00:00");
  const end = new Date(through + "T00:00:00");
  if (!Number.isFinite(begin.getTime()) || !Number.isFinite(end.getTime()) || localDate(begin) !== from
    || localDate(end) !== through || begin > end || begin >= now || end > now) {
    throw new Error("Проверьте даты начала и окончания периода. Можно выбрать дни до сегодняшнего включительно.");
  }
  if (sample === "real" && !/^[a-f\d]{8}-[a-f\d]{4}-[48][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/.test(cohort)) {
    throw new Error("Укажите UUID когорты из настроек пилота.");
  }
  end.setDate(end.getDate() + 1);
  end.setHours(0, 0, 0, 0);
  return new URLSearchParams({ sample, cohortId: sample === "real" ? cohort : "", from: begin.toISOString(),
    to: end > now ? "now" : end.toISOString(), asOf: "now", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
}
