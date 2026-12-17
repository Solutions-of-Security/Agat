// Preserve the class of a startup failure even when a long stack pushes the
// original message out of a CI excerpt. Never echo connection strings or SQL.
export function startupDiagnostic(log: string): string {
  const code = /\bcode: ['"](57014|55P03|40P01|40001|53300|57P03|08006|23505|ECONNREFUSED|ETIMEDOUT|ECONNRESET|AGAT_DEADLINE)['"]/.exec(log)?.[1];
  const reason = /canceling statement due to statement timeout/i.test(log) ? "statement timeout"
    : /canceling statement due to lock timeout/i.test(log) ? "lock timeout"
    : /query read timeout/i.test(log) ? "client query timeout"
    : /timeout exceeded when trying to connect|connection terminated due to connection timeout/i.test(log) ? "connection timeout"
    : /PostgreSQL state store не ответил/.test(log) ? "database worker timeout"
    : /deadlock detected/i.test(log) ? "deadlock"
    : "unclassified error";
  const phase = /\bat AgatStore\.(seedAgents|ensureAllPromptRegistries|validatePostgresSchema|heartbeatCoordinatorReplica|removeDemoData|seedDemoData)\b/.exec(log)?.[1];
  const frame = /\/dist\/(database|postgres-database|server|config|postgres-response-buffer)\.js:(\d{1,6}):(\d{1,6})\b/.exec(log);
  return [reason, code, phase, frame && `${frame[1]}.js:${frame[2]}:${frame[3]}`].filter(Boolean).join(" / ");
}
