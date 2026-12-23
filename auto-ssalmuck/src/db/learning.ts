import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export type FeedKind = 'aggregator' | 'official';
export type Origin = 'seed' | 'learned';

export interface Feed {
  url: string;
  name: string;
  kind: FeedKind;
  include: string | null;
  origin: Origin;
  status: 'active' | 'retired' | 'unusable';
  scans: number;
  empty_scans: number;
}

export interface Strategy {
  key: string;
  name: string;
  engine: 'codex' | 'claude';
  scope: string;
  origin: Origin;
  status: 'active' | 'retired';
  runs: number;
}

export interface Yield {
  found: number;
  passed: number;
  applied: number;
}

export class Learning {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, now: () => Date) {
    this.db = db;
    this.now = now;
  }

  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  private run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params);
  }

  addFeed(feed: Pick<Feed, 'url' | 'name' | 'kind' | 'include' | 'origin' | 'status'>): void {
    this.run(
      'INSERT OR IGNORE INTO feeds (url, name, kind, include, origin, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      feed.url, feed.name, feed.kind, feed.include, feed.origin, feed.status, this.now().toISOString(),
    );
  }

  feeds(): Feed[] {
    return this.all('SELECT * FROM feeds ORDER BY scanned_at IS NOT NULL, scanned_at, url');
  }

  activeFeeds(): Feed[] {
    return this.feeds().filter((f) => f.status === 'active');
  }

  recordScan(url: string, empty: boolean): void {
    this.run(
      'UPDATE feeds SET scans = scans + 1, empty_scans = CASE WHEN ? THEN empty_scans + 1 ELSE 0 END, scanned_at = ? WHERE url = ?',
      empty ? 1 : 0, this.now().toISOString(), url,
    );
  }

  retireFeed(url: string): void {
    this.run("UPDATE feeds SET status = 'retired' WHERE url = ?", url);
  }

  isSeen(url: string): boolean {
    return this.all('SELECT 1 FROM feed_items WHERE url = ?', url).length > 0;
  }

  markSeen(url: string, feedUrl: string): void {
    this.run('INSERT OR IGNORE INTO feed_items (url, feed_url, seen_at) VALUES (?, ?, ?)', url, feedUrl, this.now().toISOString());
  }

  seenFrom(source: string, limit: number): string[] {
    return this.all<{ url: string }>('SELECT url FROM feed_items WHERE feed_url = ? ORDER BY seen_at DESC LIMIT ?', source, limit).map((r) => r.url);
  }

  addStrategy(strategy: Pick<Strategy, 'key' | 'name' | 'engine' | 'scope' | 'origin'>): void {
    this.run(
      "INSERT OR IGNORE INTO strategies (key, name, engine, scope, origin, status, created_at) VALUES (?, ?, ?, ?, ?, 'active', ?)",
      strategy.key, strategy.name, strategy.engine, strategy.scope, strategy.origin, this.now().toISOString(),
    );
  }

  activeStrategies(): Strategy[] {
    return this.all("SELECT * FROM strategies WHERE status = 'active' ORDER BY run_at IS NOT NULL, run_at, rowid");
  }

  markRun(key: string): void {
    this.run('UPDATE strategies SET runs = runs + 1, run_at = ? WHERE key = ?', this.now().toISOString(), key);
  }

  undoRun(key: string): void {
    this.run('UPDATE strategies SET runs = MAX(0, runs - 1), run_at = NULL WHERE key = ?', key);
  }

  rewriteStrategy(key: string, scope: string): void {
    this.run('UPDATE strategies SET scope = ? WHERE key = ?', scope, key);
  }

  retireStrategy(key: string): void {
    this.run("UPDATE strategies SET status = 'retired' WHERE key = ?", key);
  }

  yieldOf(source: string): Yield {
    return this.all<Yield>(
      `SELECT COUNT(DISTINCT e.id) AS found,
        COUNT(DISTINCT CASE WHEN e.status IN ('approved','publishing','queued','applied','won','lost','failed','naver_wait') THEN e.id END) AS passed,
        COUNT(DISTINCT CASE WHEN e.status IN ('applied','won','lost') THEN e.id END) AS applied
      FROM event_sources s JOIN events e ON e.id = s.event_id WHERE s.source = ?`,
      source,
    )[0]!;
  }

  frequentSourceHosts(limit: number): { host: string; n: number }[] {
    const counts = new Map<string, number>();
    for (const { source_url } of this.all<{ source_url: string }>('SELECT source_url FROM event_sources')) {
      const host = new URL(source_url).hostname;
      counts.set(host, (counts.get(host) ?? 0) + 1);
    }
    return [...counts].map(([host, n]) => ({ host, n })).sort((a, b) => b.n - a.n).slice(0, limit);
  }

  rejectionReasons(limit: number): { reason: string; n: number }[] {
    const counts = new Map<string, number>();
    for (const { decision_reason } of this.all<{ decision_reason: string | null }>("SELECT decision_reason FROM events WHERE status = 'rejected'")) {
      const reason = (decision_reason ?? '').split(' / ')[0]!.slice(0, 40);
      if (reason) counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
    return [...counts].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n).slice(0, limit);
  }
}
