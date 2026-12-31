import type { DatabaseSync } from 'node:sqlite';
import { hours, slackTs } from '../shared/time.ts';

export type WinState = 'waiting' | 'notified' | 'given_up';

export interface WinCheck {
  event_id: string;
  state: WinState;
  announce_at: string | null;
  method: 'page' | 'contact' | 'unknown';
  tries: number;
  next_at: string | null;
}

export class Wins {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, now: () => Date) {
    this.db = db;
    this.now = now;
  }

  find(eventId: string): WinCheck | null {
    return (this.db.prepare('SELECT * FROM win_checks WHERE event_id = ?').get(eventId) as WinCheck | undefined) ?? null;
  }

  dueIds(limit: number): string[] {
    const rows = this.db.prepare(
      `SELECT e.id FROM events e LEFT JOIN win_checks w ON w.event_id = e.id
       WHERE e.status = 'applied' AND e.id NOT IN (SELECT event_id FROM survey_sites)
         AND (w.event_id IS NULL OR (w.state = 'waiting' AND w.next_at <= ?))
       ORDER BY ROW_NUMBER() OVER (PARTITION BY w.event_id IS NULL ORDER BY w.next_at, e.id), w.event_id IS NULL
       LIMIT ?`,
    ).all(this.now().toISOString(), limit);
    return rows.map((row) => String(row.id));
  }

  oldThreads(since: Date): string[] {
    const now = this.now();
    const rows = this.db.prepare(
      `SELECT e.id FROM win_checks w JOIN events e ON e.id = w.event_id
       WHERE e.status = 'applied' AND e.queue_ts < ? AND w.state IN ('notified', 'given_up') AND w.updated_at >= ?
         AND (w.reply_checked_at IS NULL OR w.reply_checked_at <= ?)
       ORDER BY w.reply_checked_at, w.updated_at LIMIT 10`,
    ).all(slackTs(since), since.toISOString(), new Date(now.getTime() - hours(1)).toISOString());
    return rows.map((row) => String(row.id));
  }

  markThreadChecked(id: string): void {
    this.db.prepare('UPDATE win_checks SET reply_checked_at = ? WHERE event_id = ?').run(this.now().toISOString(), id);
  }

  save(check: WinCheck): void {
    this.db
      .prepare(
        `INSERT INTO win_checks (event_id, state, announce_at, method, tries, next_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_id) DO UPDATE SET state = excluded.state, announce_at = excluded.announce_at, method = excluded.method,
           tries = excluded.tries, next_at = excluded.next_at, updated_at = excluded.updated_at`,
      )
      .run(check.event_id, check.state, check.announce_at, check.method, check.tries, check.next_at, this.now().toISOString());
  }
}
