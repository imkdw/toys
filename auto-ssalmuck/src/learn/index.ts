import { createHash } from 'node:crypto';
import { z } from 'zod';
import { seedStrategies } from '../collect/research.ts';
import { readEntries, seedFeeds } from '../collect/scan.ts';
import { reportProblem, type Context } from '../context.ts';
import type { Yield } from '../db/learning.ts';
import { renderPrompt } from '../prompts.ts';
import { escapeText } from '../shared/slack.ts';
import { kstDateTime } from '../shared/time.ts';
import { canonicalize } from '../shared/url.ts';

const LENS_CURSOR = 'lens_cursor';
const MIN_ENTRIES = 3;
const MIN_RUNS_TO_JUDGE = 3;

export const planSchema = z.object({
  feeds: z.array(z.object({ url: z.string(), name: z.string(), kind: z.enum(['aggregator', 'official']) })),
  strategies: z.array(z.object({ name: z.string(), engine: z.enum(['codex', 'claude']), scope: z.string() })),
  rewrites: z.array(z.object({ key: z.string(), scope: z.string() })),
  retire: z.array(z.string()),
});
export type Plan = z.infer<typeof planSchema>;

export interface Improvement {
  feeds: string[];
  strategies: string[];
  rewritten: string[];
  retired: string[];
}

const isBarren = (runs: number, result: Yield): boolean => runs >= MIN_RUNS_TO_JUDGE && result.passed === 0;

export async function applyPlan(ctx: Context, plan: Plan): Promise<Improvement> {
  const { learning } = ctx.store;
  const done: Improvement = { feeds: [], strategies: [], rewritten: [], retired: [] };
  const active = new Map(learning.activeStrategies().map((s) => [s.key, s]));

  for (const key of plan.retire) {
    const strategy = active.get(key);
    if (!strategy || !isBarren(strategy.runs, learning.yieldOf(key))) continue;
    learning.retireStrategy(key);
    active.delete(key);
    done.retired.push(strategy.name);
  }
  for (const { key, scope } of plan.rewrites) {
    const strategy = active.get(key);
    if (!strategy || strategy.runs === 0 || scope.trim().length < 20) continue;
    learning.rewriteStrategy(key, scope.trim().slice(0, 600));
    done.rewritten.push(strategy.name);
  }
  for (const { name, engine, scope } of plan.strategies) {
    const key = `learned:${createHash('sha256').update(name.replace(/\s+/g, '').toLowerCase()).digest('hex').slice(0, 10)}`;
    if (active.size >= ctx.settings.maxStrategies || active.has(key) || scope.trim().length < 20) continue;
    learning.addStrategy({ key, name: name.trim().slice(0, 40), engine, scope: scope.trim().slice(0, 600), origin: 'learned' });
    const added = learning.activeStrategies().find((s) => s.key === key);
    if (!added) continue;
    active.set(key, added);
    done.strategies.push(added.name);
  }

  const known = new Set(learning.feeds().map((f) => f.url));
  for (const feed of plan.feeds) {
    let url: string;
    try {
      url = canonicalize(feed.url);
    } catch {
      continue;
    }
    if (!url.startsWith('https://') || known.has(url) || learning.activeFeeds().length >= ctx.settings.maxFeeds) continue;
    known.add(url);
    let count = 0;
    try {
      count = (await readEntries(ctx, { url, include: null })).length;
    } catch (err) {
      ctx.log(`${url} 시험 실패: ${err instanceof Error ? err.message : err}`);
    }
    const usable = count >= MIN_ENTRIES;
    learning.addFeed({ url, name: feed.name.trim().slice(0, 40), kind: feed.kind, include: null, origin: 'learned', status: usable ? 'active' : 'unusable' });
    if (usable) done.feeds.push(`${feed.name.trim().slice(0, 40)}(${count})`);
  }
  return done;
}

function nextLenses(ctx: Context): string[] {
  const { lenses, lensesPerRun } = ctx.settings;
  const start = Number(ctx.store.getMeta(LENS_CURSOR) ?? 0) % lenses.length;
  const count = Math.min(lensesPerRun, lenses.length);
  ctx.store.setMeta(LENS_CURSOR, String((start + count) % lenses.length));
  return Array.from({ length: count }, (_, i) => lenses[(start + i) % lenses.length]!);
}

export async function learn(ctx: Context): Promise<void> {
  seedFeeds(ctx);
  seedStrategies(ctx);
  const { learning } = ctx.store;
  const feeds = learning.feeds();
  for (const feed of feeds) {
    if (feed.origin === 'learned' && feed.status === 'active' && feed.scans >= 20) {
      const result = learning.yieldOf(`feed:${feed.url}`);
      if (result.found >= 20 && result.passed === 0) learning.retireFeed(feed.url);
    }
  }
  const total: Improvement = { feeds: [], strategies: [], rewritten: [], retired: [] };
  const plans = await Promise.allSettled(
    nextLenses(ctx).map((lens, i) =>
      ctx.ask({
        engine: i % 2 === 0 ? 'codex' : 'claude',
        task: 'learn',
        prompt: renderPrompt('learn', {
          NOW: kstDateTime(ctx.now()),
          LENS: lens,
          FEEDS: JSON.stringify(feeds.map((f) => ({ url: f.url, name: f.name, status: f.status, ...learning.yieldOf(`feed:${f.url}`) }))),
          STRATEGIES: JSON.stringify(
            learning.activeStrategies().map((s) => ({ key: s.key, name: s.name, scope: s.scope, runs: s.runs, ...learning.yieldOf(s.key) })),
          ),
          HOSTS: JSON.stringify(learning.frequentSourceHosts(40)),
          REJECTIONS: JSON.stringify(learning.rejectionReasons(15)),
        }),
        schema: planSchema,
        web: true,
        timeoutMs: 20 * 60_000,
      }),
    ),
  );
  for (const plan of plans) {
    if (plan.status === 'rejected') {
      reportProblem(ctx, '자기개선 실패', plan.reason);
      continue;
    }
    const done = await applyPlan(ctx, plan.value);
    for (const key of ['feeds', 'strategies', 'rewritten', 'retired'] as const) total[key].push(...done[key]);
  }
  const lines = [
    ['새 소스', total.feeds], ['새 전략', total.strategies], ['고친 전략', total.rewritten], ['버린 전략', total.retired],
  ] as const;
  const text = lines.filter(([, items]) => items.length > 0).map(([label, items]) => `${label} ${items.length}: ${escapeText(items.join(', ')).slice(0, 300)}`);
  ctx.log(text.join(' | ') || '이번에는 바꾼 것 없음');
  if (text.length > 0) await ctx.slack.post(ctx.ids.talk, text.join('\n'), { name: '자기개선', icon: ':seedling:' });
}
