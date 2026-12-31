import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { days, kstDate, kstDayStart, UNDATED_EVENT_WINDOW } from '../shared/time.ts';
import { canonicalize, formConflict, formKey } from '../shared/url.ts';
import { watchUrl } from '../shared/youtube.ts';
import type { EventRow, InfoField, Status, Worker } from '../types.ts';
import { Learning } from './learning.ts';
import { Surveys } from './surveys.ts';
import { Wins } from './wins.ts';

const ALLOWED: Record<Status, readonly Status[]> = {
  found: ['rejected', 'approved', 'needs_human', 'naver_wait'],
  rejected: [],
  approved: ['publishing', 'skipped'],
  publishing: ['queued', 'approved'],
  queued: ['approved', 'applied', 'needs_human', 'failed', 'unknown', 'naver_wait', 'skipped'],
  unknown: ['needs_human'],
  needs_human: ['applied', 'skipped', 'failed', 'approved'],
  failed: ['approved', 'applied', 'needs_human', 'skipped'],
  applied: ['won', 'lost'],
  skipped: ['applied'],
  won: [],
  lost: [],
  naver_wait: ['applied', 'skipped', 'failed', 'submitting'],
  submitting: ['applied', 'unknown'],
};

export class InvalidTransitionError extends Error {}

const EXPRESS = '긴급 게시';
export const SOURCE_REVIEW = '공식 공지 재탐색';
export const MISSING_SOURCE = '공식 출처 미확인으로 개인정보 입력 제한';

function linkKey(input: string): string {
  const form = formKey(input);
  if (form) return form;
  const url = new URL(canonicalize(watchUrl(input)));
  url.hostname = url.hostname.replace(/^www\./, '');
  return url.href;
}

export function canTransition(from: Status, to: Status): boolean {
  return ALLOWED[from].includes(to);
}

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\(주\)|주식회사/g, '').replace(/[^\p{L}\p{N}]/gu, '');
}

export function fingerprint(organizer: string, title: string, deadline: Date | null): string {
  const key = [normalize(organizer), normalize(title), deadline ? kstDate(deadline) : ''].join('|');
  return createHash('sha256').update(key).digest('hex');
}

export interface NewEvent {
  title: string;
  organizer: string;
  canonicalUrl: string;
  prize: string;
  winnerCount: number | null;
  deadline: Date | null;
  requiredInfo: InfoField[];
  loginProvider: string | null;
  source: string;
  sourceUrl: string;
}

type Patch = Partial<Omit<EventRow, 'id' | 'status' | 'required_info'>> & { required_info?: InfoField[] };

export interface RunRow {
  id: number;
  command: string;
  started_at: string;
  finished_at: string | null;
  outcome: string | null;
  detail: string | null;
}

export class Store {
  readonly db: DatabaseSync;
  readonly learning: Learning;
  readonly surveys: Surveys;
  readonly wins: Wins;
  private readonly now: () => Date;

  constructor(path: string, now: () => Date = () => new Date()) {
    this.db = new DatabaseSync(path);
    this.now = now;
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.learning = new Learning(this.db, now);
    this.surveys = new Surveys(this.db, now);
    this.wins = new Wins(this.db, now);
    this.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    this.atomic(() => {
      const hasColumn = this.db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?');
      for (const name of ['video_required', 'express']) {
        if (!hasColumn.get('events', name)) this.db.exec(`ALTER TABLE events ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
      }
      for (const name of ['worker', 'official_source', 'entry_url']) {
        if (!hasColumn.get('events', name)) this.db.exec(`ALTER TABLE events ADD COLUMN ${name} TEXT`);
      }
      if (!hasColumn.get('feed_items', 'outcome')) this.db.exec('ALTER TABLE feed_items ADD COLUMN outcome TEXT');
      if (!hasColumn.get('win_checks', 'method')) this.db.exec("ALTER TABLE win_checks ADD COLUMN method TEXT NOT NULL DEFAULT 'unknown'");
      if (!hasColumn.get('win_checks', 'reply_checked_at')) this.db.exec('ALTER TABLE win_checks ADD COLUMN reply_checked_at TEXT');
    });
    if (!this.getMeta('links_indexed')) this.atomic(() => {
      const rows = this.db.prepare('SELECT id, canonical_url, entry_url FROM events').iterate();
      const insert = this.db.prepare('INSERT OR REPLACE INTO event_links (event_id, role, link_key) VALUES (?, ?, ?)');
      for (const row of rows) {
        insert.run(row.id!, 'canonical', linkKey(String(row.canonical_url)));
        if (typeof row.entry_url === 'string' && URL.canParse(row.entry_url)) insert.run(row.id!, 'entry', linkKey(row.entry_url));
      }
      this.setMeta('links_indexed', this.stamp());
    });
  }

  close(): void {
    this.db.close();
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  private atomic<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private toEvents(rows: (Omit<EventRow, 'required_info'> & { required_info: string })[]): EventRow[] {
    return rows.map((r) => ({ ...r, required_info: JSON.parse(r.required_info) as InfoField[] }));
  }

  get(id: string): EventRow {
    const row = this.toEvents(this.all('SELECT * FROM events WHERE id = ?', id))[0];
    if (!row) throw new Error(`없는 이벤트: ${id}`);
    return row;
  }

  byStatus(...statuses: Status[]): EventRow[] {
    const marks = statuses.map(() => '?').join(',');
    return this.toEvents(this.all(`SELECT * FROM events WHERE status IN (${marks}) ORDER BY score DESC, id`, ...statuses));
  }

  posted(since: Date): EventRow[] {
    return this.toEvents(
      this.all(
        "SELECT * FROM events WHERE queue_ts IS NOT NULL AND status NOT IN ('won','lost') AND updated_at >= ? ORDER BY id",
        since.toISOString(),
      ),
    );
  }

  recent(limit: number): { title: string; organizer: string; url: string }[] {
    return this.all('SELECT title, organizer, canonical_url AS url FROM events ORDER BY created_at DESC, id DESC LIMIT ?', limit);
  }

  add(event: NewEvent): { id: string; created: boolean } {
    return this.atomic(() => {
      const at = this.stamp();
      const existing = this.all<{ id: string }>(
        'SELECT id FROM events WHERE canonical_url = ?', event.canonicalUrl,
      )[0] ?? this.matchLink(event.canonicalUrl) ?? this.openTwin(event);
      const id = existing?.id ?? this.nextId();
      if (!existing) {
        const print = fingerprint(event.organizer, event.title, event.deadline);
        const uniquePrint = this.db.prepare('SELECT 1 FROM events WHERE fingerprint = ?').get(print) ? `${print}:${id}` : print;
        this.db
          .prepare(
            "INSERT INTO events (id, title, organizer, canonical_url, fingerprint, prize, winner_count, deadline_at, required_info, login_provider, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'found', ?, ?)",
          )
          .run(
            id, event.title, event.organizer, event.canonicalUrl, uniquePrint, event.prize, event.winnerCount,
            event.deadline?.toISOString() ?? null, JSON.stringify(event.requiredInfo), event.loginProvider, at, at,
          );
        this.indexLink(id, 'canonical', event.canonicalUrl);
        this.addHistory(id, null, 'found', event.source);
      }
      this.db
        .prepare('INSERT OR IGNORE INTO event_sources (event_id, source, source_url, found_at) VALUES (?, ?, ?, ?)')
        .run(id, event.source, event.sourceUrl, at);
      return { id, created: !existing };
    });
  }

  private indexLink(id: string, role: 'canonical' | 'entry', url: string | null): void {
    if (!url || !URL.canParse(url)) {
      this.db.prepare('DELETE FROM event_links WHERE event_id = ? AND role = ?').run(id, role);
      return;
    }
    this.db.prepare('INSERT OR REPLACE INTO event_links (event_id, role, link_key) VALUES (?, ?, ?)').run(id, role, linkKey(url));
  }

  matchLink(url: string, exceptId?: string): { id: string } | undefined {
    return this.all<{ id: string }>(
      `SELECT e.id FROM event_links l JOIN events e ON e.id = l.event_id
       WHERE l.link_key = ? AND e.id <> ?
         AND ((? AND l.role = 'canonical') OR
              (e.status NOT IN ('found','rejected') AND (e.deadline_at IS NULL OR e.deadline_at > ?)))
       LIMIT 1`,
      linkKey(url), exceptId ?? '', Number(!exceptId), this.stamp(),
    )[0];
  }

  queueSourceReviews(after: Date, limit: number): void {
    this.atomic(() => {
      const rows = this.all<{ id: string }>(
        `UPDATE events SET status = 'found', decision_reason = ?, verify_attempts = 0, updated_at = ?
         WHERE id IN (
           SELECT id FROM events e WHERE status = 'rejected' AND queued_at IS NULL
           AND deadline_at > ? AND video_required = 0 AND official_source IS NULL
           AND decision_reason LIKE ? AND decision_reason NOT LIKE ?
           AND NOT EXISTS (SELECT 1 FROM event_history h WHERE h.event_id = e.id AND h.from_status = 'rejected')
           ORDER BY deadline_at, id LIMIT ?
         ) RETURNING id`,
        SOURCE_REVIEW, this.stamp(), after.toISOString(), `${MISSING_SOURCE} / %`, `${MISSING_SOURCE} / % / %`, limit,
      );
      for (const { id } of rows) this.addHistory(id, 'rejected', 'found', SOURCE_REVIEW);
    });
  }

  twinCandidates(deadline: Date | null, statuses?: readonly Status[]) {
    const now = this.now();
    if (deadline && deadline <= now) return [];
    const recent = new Date(now.getTime() - UNDATED_EVENT_WINDOW).toISOString();
    const start = deadline && kstDayStart(deadline);
    const range = start
      ? '(deadline_at >= ? AND deadline_at < ? AND deadline_at > ?) OR (deadline_at IS NULL AND created_at >= ?)'
      : 'created_at >= ? AND (deadline_at IS NULL OR deadline_at > ?)';
    const args = start
      ? [start.toISOString(), new Date(start.getTime() + days(1)).toISOString(), now.toISOString(), recent]
      : [recent, now.toISOString()];
    const filter = statuses ? `AND status IN (${statuses.map(() => '?').join(',')})` : '';
    const query = this.db.prepare(`SELECT id, title, organizer, canonical_url, entry_url, deadline_at, prize FROM events WHERE (${range}) ${filter}`);
    return query.iterate(...args, ...(statuses ?? [])) as Iterable<Pick<EventRow, 'id' | 'title' | 'organizer' | 'canonical_url' | 'entry_url' | 'deadline_at' | 'prize'>>;
  }

  private openTwin(event: NewEvent): { id: string } | undefined {
    const title = normalize(event.title);
    const organizer = normalize(event.organizer);
    if (!title || !organizer) return undefined;
    for (const row of this.twinCandidates(event.deadline)) {
      if (normalize(row.title) === title && normalize(row.organizer) === organizer && !formConflict(row, { canonical_url: event.canonicalUrl })) return row;
    }
    return undefined;
  }

  introducedAt(id: string): string[] {
    return this.all<{ source_url: string }>('SELECT source_url FROM event_sources WHERE event_id = ?', id).map((r) => r.source_url);
  }

  private nextId(): string {
    const last = this.all<{ n: number | null }>('SELECT MAX(CAST(SUBSTR(id, 5) AS INTEGER)) AS n FROM events')[0]?.n ?? 0;
    return `EVT-${String(last + 1).padStart(6, '0')}`;
  }

  private addHistory(id: string, from: Status | null, to: Status, reason: string | null): void {
    this.db
      .prepare('INSERT INTO event_history (event_id, from_status, to_status, reason, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, from, to, reason, this.stamp());
  }

  update(id: string, patch: Patch): void {
    const entries = Object.entries({ ...patch, updated_at: this.stamp() });
    const values = entries.map(([, v]) => (Array.isArray(v) ? JSON.stringify(v) : v)) as SQLInputValue[];
    this.db.prepare(`UPDATE events SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...values, id);
    if (patch.entry_url !== undefined) this.indexLink(id, 'entry', patch.entry_url);
    if (patch.canonical_url !== undefined) this.indexLink(id, 'canonical', patch.canonical_url);
  }

  transition(id: string, to: Status, reason: string | null, patch: Patch = {}): void {
    this.atomic(() => {
      const { status: from, express } = this.get(id);
      if (!canTransition(from, to)) throw new InvalidTransitionError(`${id}: ${from} -> ${to}`);
      this.update(id, { ...patch, ...(reason === null ? {} : { decision_reason: reason }) });
      this.db.prepare('UPDATE events SET status = ? WHERE id = ?').run(to, id);
      this.addHistory(id, from, to, to === 'queued' && express ? EXPRESS : reason);
    });
  }

  queuedToday(): number {
    const start = kstDayStart(this.now()).toISOString();
    return this.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM event_history WHERE to_status = 'queued' AND created_at >= ?", start,
    )[0]!.n;
  }

  assignedToday(): Record<Worker, number> {
    const rows = this.all<{ worker: Worker; n: number }>(
      'SELECT worker, COUNT(*) AS n FROM events WHERE worker IS NOT NULL AND queued_at >= ? GROUP BY worker', kstDayStart(this.now()).toISOString(),
    );
    return { 피클: 0, 뮤즈: 0, 버드: 0, ...Object.fromEntries(rows.map((r) => [r.worker, r.n])) };
  }

  queueDaysBeforeToday(): number {
    const today = kstDate(this.now());
    const rows = this.all<{ created_at: string }>("SELECT created_at FROM event_history WHERE to_status = 'queued'");
    return new Set(rows.map((r) => kstDate(new Date(r.created_at))).filter((d) => d !== today)).size;
  }

  changesSince(since: Date): { event_id: string; to_status: Status; reason: string | null }[] {
    return this.all(
      'SELECT event_id, to_status, reason FROM event_history WHERE created_at >= ? ORDER BY id', since.toISOString(),
    );
  }

  foundBySource(since: Date): { source: string; n: number }[] {
    return this.all('SELECT source, COUNT(*) AS n FROM event_sources WHERE found_at >= ? GROUP BY source ORDER BY source', since.toISOString());
  }

  lastFinishedRun(command: string): string | null {
    return this.all<{ at: string | null }>("SELECT MAX(finished_at) AS at FROM runs WHERE command = ? AND outcome IN ('ok', 'problem')", command)[0]!.at;
  }

  lastFoundAt(): string | null {
    return this.all<{ at: string | null }>('SELECT MAX(created_at) AS at FROM events')[0]!.at;
  }

  lastAnswerAt(): string | null {
    return this.all<{ at: string | null }>(
      "SELECT MAX(created_at) AS at FROM event_history WHERE from_status = 'queued' AND to_status IN ('applied', 'failed', 'needs_human', 'skipped', 'naver_wait')",
    )[0]!.at;
  }

  answeredPerDay(): number {
    const now = this.now().getTime();
    const since = new Date(now - 3 * 86_400_000).toISOString();
    const row = this.all<{ n: number; first: string | null }>(
      "SELECT (SELECT COUNT(*) FROM event_history WHERE from_status = 'queued' AND to_status IN ('applied', 'failed', 'needs_human') AND created_at >= ?) AS n, (SELECT MIN(created_at) FROM event_history WHERE to_status = 'queued') AS first", since,
    )[0]!;
    const span = row.first ? Math.min(3, Math.max(1, (now - Date.parse(row.first)) / 86_400_000)) : 1;
    return row.n / span;
  }

  expressToday(): number {
    return this.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM event_history WHERE to_status = 'queued' AND created_at >= ? AND reason = ?",
      kstDayStart(this.now()).toISOString(), EXPRESS,
    )[0]!.n;
  }

  queuedBefore(at: Date): number {
    return this.all<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE status = 'queued' AND queued_at < ?", at.toISOString())[0]!.n;
  }

  countByStatus(): { status: Status; n: number }[] {
    return this.all('SELECT status, COUNT(*) AS n FROM events GROUP BY status ORDER BY status');
  }

  addLesson(author: string, text: string): void {
    this.db.prepare('INSERT OR IGNORE INTO lessons (author, text, created_at) VALUES (?, ?, ?)').run(author, text, this.stamp());
  }

  lessons(limit: number): string[] {
    return this.all<{ text: string }>('SELECT text FROM lessons ORDER BY id DESC LIMIT ?', limit).map((r) => r.text);
  }

  sourceOutcomes(): { source: string; status: Status; n: number }[] {
    return this.all(
      'SELECT s.source, e.status, COUNT(DISTINCT e.id) AS n FROM event_sources s JOIN events e ON e.id = s.event_id GROUP BY s.source, e.status',
    );
  }

  getMeta(key: string): string | null {
    return this.all<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)[0]?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  startRun(command: string): number {
    return Number(this.db.prepare('INSERT INTO runs (command, started_at) VALUES (?, ?)').run(command, this.stamp()).lastInsertRowid);
  }

  finishRun(id: number, outcome: string, detail: string | null): void {
    this.db.prepare('UPDATE runs SET finished_at = ?, outcome = ?, detail = ? WHERE id = ?').run(this.stamp(), outcome, detail, id);
  }

  closeAbandonedRuns(command: string): RunRow[] {
    const rows = this.all<RunRow>('SELECT * FROM runs WHERE finished_at IS NULL AND command = ?', command);
    for (const row of rows) this.finishRun(row.id, 'aborted', '비정상 종료');
    return rows;
  }

  runsSince(since: Date): RunRow[] {
    return this.all('SELECT * FROM runs WHERE started_at >= ? ORDER BY id', since.toISOString());
  }
}
