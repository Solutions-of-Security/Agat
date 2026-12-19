import type { SyncDatabase } from "./sync-database.js";

// Call inside the enclosing business transaction or read snapshot. A
// failed PostgreSQL statement aborts that transaction until rollback.
// If recovery itself fails, the outer transaction must also fail.
export function usageSavepoint<T>(db: SyncDatabase, work: () => T): T | null {
  db.exec("SAVEPOINT agat_usage");
  try {
    return work();
  } catch {
    db.exec("ROLLBACK TO SAVEPOINT agat_usage");
    return null;
  } finally { db.exec("RELEASE SAVEPOINT agat_usage"); }
}
