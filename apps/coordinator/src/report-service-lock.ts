import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// These intentionally empty databases are separate from state. Use a
// SQLite OS lock shared with Python, released by the OS even on SIGKILL.
export function holdReportLocks(files: string[]) {
  const held: DatabaseSync[] = [];
  const release = () => { for (const db of held.splice(0)) db.close(); };
  try {
    for (const file of files) {
      const stat = lstatSync(file, {throwIfNoEntry: false});
      if (stat && (!stat.isFile() || stat.size !== 0 || stat.nlink !== 1)) throw new Error();
      const db = new DatabaseSync(file);
      held.push(db);
      db.exec("BEGIN EXCLUSIVE");
    }
    return release;
  } catch {
    release();
    throw new Error("Профиль занят или недоступен. Проверьте запущенные службы и права на каталоги");
  }
}
