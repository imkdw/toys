import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { days, kstDate, kstDayStart } from '../shared/time.ts';
import type { Worker } from '../types.ts';

export type SurveyOutcome = 'done' | 'none' | 'stop';

export interface SurveySite {
  event_id: string;
  title: string;
  url: string;
  host: string;
  worker: Worker;
  status: 'active' | 'stopped';
  idle: number;
  requested_at: string | null;
  request_ts: string | null;
  answered_at: string | null;
  last_reply_ts: string | null;
}

export interface SurveyAnswer {
  event_id: string;
  title: string;
  outcome: SurveyOutcome;
  note: string | null;
}

const MAX_INTERVAL_DAYS = 7;
const UNANSWERED_DAYS = 2;
const SITE = 'SELECT s.*, e.title, e.canonical_url AS url FROM survey_sites s JOIN events e ON e.id = s.event_id';

export const isUnanswered = (site: SurveySite): boolean =>
  site.requested_at !== null && (site.answered_at === null || site.answered_at < site.requested_at);

function isDue(site: SurveySite, now: Date): boolean {
  if (site.requested_at === null) return true;
  const wait = isUnanswered(site) ? UNANSWERED_DAYS : Math.min(MAX_INTERVAL_DAYS, 2 ** site.idle);
  return kstDayStart(new Date(site.requested_at)).getTime() + days(wait) <= kstDayStart(now).getTime();
}

export class Surveys {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, now: () => Date) {
    this.db = db;
    this.now = now;
  }

  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  register(eventId: string, url: string, worker: Worker): boolean {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return this.db
      .prepare('INSERT OR IGNORE INTO survey_sites (event_id, host, worker, created_at) VALUES (?, ?, ?, ?)')
      .run(eventId, host, worker, this.now().toISOString()).changes > 0;
  }

  active(): SurveySite[] {
    return this.all(`${SITE} WHERE s.status = 'active' ORDER BY s.event_id`);
  }

  find(eventId: string): SurveySite | null {
    return this.all<SurveySite>(`${SITE} WHERE s.event_id = ?`, eventId)[0] ?? null;
  }

  due(): SurveySite[] {
    return this.active()
      .filter((site) => isDue(site, this.now()))
      .sort((a, b) => (a.requested_at ?? '').localeCompare(b.requested_at ?? ''));
  }

  requestedToday(): number {
    const today = kstDate(this.now());
    return this.active().filter((site) => site.requested_at && kstDate(new Date(site.requested_at)) === today).length;
  }

  markRequested(site: SurveySite, worker: Worker, ts: string): void {
    this.db
      .prepare('UPDATE survey_sites SET worker = ?, requested_at = ?, request_ts = ?, idle = ? WHERE event_id = ?')
      .run(worker, this.now().toISOString(), ts, site.idle + Number(isUnanswered(site)), site.event_id);
  }

  answer(site: SurveySite, outcome: SurveyOutcome, note: string | null, replyTs: string | null): void {
    const at = this.now().toISOString();
    this.db
      .prepare('UPDATE survey_sites SET status = ?, idle = ?, answered_at = ?, last_reply_ts = ? WHERE event_id = ?')
      .run(outcome === 'stop' ? 'stopped' : 'active', outcome === 'none' ? site.idle + 1 : 0, at, replyTs, site.event_id);
    this.db
      .prepare('INSERT INTO survey_answers (event_id, outcome, note, created_at) VALUES (?, ?, ?, ?)')
      .run(site.event_id, outcome, note, at);
  }

  answersSince(since: Date): SurveyAnswer[] {
    return this.all(
      'SELECT a.event_id, e.title, a.outcome, a.note FROM survey_answers a JOIN events e ON e.id = a.event_id WHERE a.created_at >= ? ORDER BY a.id',
      since.toISOString(),
    );
  }
}
