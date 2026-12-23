import { reportProblem, type Context } from '../context.ts';
import type { Feed } from '../db/learning.ts';
import { parseDeadline } from '../shared/time.ts';
import { UNKNOWN, type Candidate } from '../types.ts';
import { isFormUrl, textOf } from '../verify/page.ts';
import { anchors, entriesOf, guessDeadline, isNoise, sameSite, worthChecking, type Entry } from './entries.ts';
import { intake } from './intake.ts';

const OFFICIAL_LABEL = /응모|참여|신청|공식|원문|이벤트\s*페이지|바로\s*가기|자세히|enter|official|visit/i;
const REDIRECT_PATH = /^\/(go|out|link|redirect)\//i;
const MAX_EMPTY_SCANS = 6;

export function seedFeeds(ctx: Context): void {
  for (const feed of ctx.settings.feeds) ctx.store.learning.addFeed({ ...feed, origin: 'seed', status: 'active' });
}

function titleOf(html: string, fallback: string): string {
  const heading = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1];
  const meta = /<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i.exec(html)?.[1];
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return [heading, meta, title].map((t) => textOf(t ?? '')).find((t) => t.length >= 6) ?? fallback;
}

const cleanTitle = (title: string): string =>
  title
    .replace(/^\d+(?:위|\.)\s+/, '')
    .replace(/^\[[^\]]*마감\]\s*/, '')
    .replace(/\s*\|\s*경품:.*$/, '')
    .replace(/\s+D-\d+.*$/, '');

function candidateFrom(entry: Entry, feed: Feed, officialUrl: string, title: string, deadline: string | null): Candidate {
  return {
    title: cleanTitle(title).slice(0, 150), organizer: UNKNOWN, officialUrl, sourceUrl: entry.direct ? feed.url : entry.url, prize: UNKNOWN, winnerCount: null, deadline,
    requiredInfo: [], loginProvider: null, purchaseRequired: null, evidence: entry.text,
  };
}

async function toCandidate(ctx: Context, feed: Feed, entry: Entry): Promise<Candidate | null> {
  const listed = guessDeadline(entry.text, ctx.now());
  const listedDate = parseDeadline(listed);
  if (!worthChecking(entry.text) || (listedDate && listedDate <= ctx.now())) return null;
  if (entry.direct) return candidateFrom(entry, feed, entry.url, entry.text, listed);
  const page = await ctx.readPage(entry.url);
  if ('reason' in page) return null;
  if (!page.body) throw new Error('본문을 읽지 못함');
  const title = titleOf(page.body, entry.text);
  if (!worthChecking(title)) return null;
  const deadline = listed ?? guessDeadline(textOf(page.body), ctx.now());
  const closing = parseDeadline(deadline);
  if (closing && closing <= ctx.now()) return null;
  if (feed.kind === 'official') return candidateFrom(entry, feed, entry.url, title, deadline);
  const home = new URL(entry.url);
  const outside = anchors(page.body, entry.url).filter((a) => !sameSite(a.url, home) && !isNoise(a.url));
  const target = outside.find((a) => isFormUrl(a.url)) ?? outside.find((a) => OFFICIAL_LABEL.test(a.text));
  const redirect = target ? null : anchors(page.body, entry.url).find((a) => REDIRECT_PATH.test(a.url.pathname));
  if (redirect) return candidateFrom(entry, feed, redirect.url.href, title, deadline);
  return target ? candidateFrom(entry, feed, target.url.href, title, deadline) : null;
}

export async function readEntries(ctx: Context, feed: Pick<Feed, 'url' | 'include'>): Promise<Entry[]> {
  const page = await ctx.readPage(feed.url);
  if (!('body' in page) || !page.body) return [];
  const include = feed.include ? new RegExp(feed.include) : null;
  return entriesOf(page.finalUrl, page.body).filter((e) => !include || include.test(e.text));
}

async function scanFeed(ctx: Context, feed: Feed, budget: number): Promise<number> {
  const { learning } = ctx.store;
  const entries = await readEntries(ctx, feed);
  learning.recordScan(feed.url, entries.length === 0);
  if (entries.length === 0 && feed.origin === 'learned' && feed.empty_scans + 1 >= MAX_EMPTY_SCANS) learning.retireFeed(feed.url);
  const fresh = entries.filter((e) => !learning.isSeen(e.url)).slice(0, budget);
  const waiting = [...fresh];
  const candidates: Candidate[] = [];
  const done: string[] = [];
  const worker = async (): Promise<void> => {
    for (let entry = waiting.shift(); entry; entry = waiting.shift()) {
      try {
        const candidate = await toCandidate(ctx, feed, entry);
        if (candidate) candidates.push(candidate);
        done.push(entry.url);
      } catch (err) {
        ctx.log(`${entry.url} 읽기 실패: ${err instanceof Error ? err.message : err}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  if (fresh.length > 0) await intake(ctx, `feed:${feed.url}`, candidates);
  for (const url of done) learning.markSeen(url, feed.url);
  return fresh.length;
}

export async function scan(ctx: Context): Promise<void> {
  seedFeeds(ctx);
  let budget = ctx.settings.feedItemsPerRun;
  for (const feed of ctx.store.learning.activeFeeds()) {
    if (budget <= 0) return;
    try {
      budget -= await scanFeed(ctx, feed, budget);
    } catch (err) {
      reportProblem(ctx, `${feed.name} 읽기 실패`, err);
    }
  }
}
