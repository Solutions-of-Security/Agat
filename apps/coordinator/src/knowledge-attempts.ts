export function matchesAttempt(recorded: number | undefined, current: number | undefined) {
  return current !== undefined && Number.isSafeInteger(current) && current > 0
    && (recorded === undefined ? current === 1 : recorded === current);
}

/** Keep the full history for audit and marker allocation, but attribute
 * evidence only to the selected attempts. Unlabelled legacy hits are
 * unambiguous only when a stage has never been retried. */
export function sourcesForAttempts<T extends { stageId: string; stageAttempt?: number; marker: string }>(
  history: readonly T[], stages: readonly { id: string; attempt: number }[],
): T[] {
  const attempts = new Map(stages.map(s => [s.id, s.attempt]));
  const counts = new Map<string, number>();
  for (const source of history) counts.set(source.marker, (counts.get(source.marker) ?? 0) + 1);
  return history.filter(source => {
    return counts.get(source.marker) === 1 && matchesAttempt(source.stageAttempt, attempts.get(source.stageId));
  });
}

/** Same grammar as the result view, preserving first occurrence order. */
export function citationMarkers(output: string): string[] {
  const groups = output.match(/\[K\d+(?:[ \t]*[,/][ \t]*K\d+)*\]/g) ?? [];
  return [...new Set(groups.flatMap(group => group.match(/K\d+/g) ?? []))];
}
