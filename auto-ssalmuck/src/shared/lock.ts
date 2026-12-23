import { DatabaseSync } from 'node:sqlite';

export function acquireLock(path: string, waitMs: number): () => void {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = ${Math.round(waitMs)}`);
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch {
    db.close();
    throw new Error('다른 실행이 진행 중');
  }
  return () => {
    db.exec('ROLLBACK');
    db.close();
  };
}
