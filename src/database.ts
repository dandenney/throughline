import type { DatabaseSync } from "node:sqlite";

export function withWriteTransaction<T>(database: DatabaseSync, write: () => T) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
