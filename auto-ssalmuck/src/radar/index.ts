import { z } from 'zod';
import type { Context } from '../context.ts';
import { applyPlan } from '../learn/index.ts';
import { renderPrompt } from '../prompts.ts';
import { escapeText } from '../shared/slack.ts';
import { kstDateTime } from '../shared/time.ts';
import { canonicalize } from '../shared/url.ts';

const SOURCE = 'radar';
const TURN = 'radar_turn';

const AUTOMATION = { full: '자동 가능', partial: '일부 자동', manual: '수동' } as const;

const radarSchema = z.object({
  items: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      summary: z.string(),
      automation: z.enum(['full', 'partial', 'manual']),
      cost: z.string(),
      risk: z.string(),
      expected: z.string(),
      strategy: z.object({ name: z.string(), engine: z.enum(['codex', 'claude']), scope: z.string() }).nullable(),
    }),
  ),
});

function httpsUrl(value: string): string | null {
  try {
    const url = canonicalize(value);
    return url.startsWith('https://') ? url : null;
  } catch {
    return null;
  }
}

export async function radar(ctx: Context): Promise<void> {
  const { learning } = ctx.store;
  const turn = Number(ctx.store.getMeta(TURN) ?? 0);
  ctx.store.setMeta(TURN, String(turn + 1));
  const answer = await ctx.ask({
    engine: turn % 2 === 0 ? 'codex' : 'claude',
    task: 'radar',
    prompt: renderPrompt('radar', { NOW: kstDateTime(ctx.now()), KNOWN: JSON.stringify(learning.seenFrom(SOURCE, 100)) }),
    schema: radarSchema,
    web: true,
    timeoutMs: 20 * 60_000,
  });
  for (const item of answer.items.slice(0, 5)) {
    const url = httpsUrl(item.url);
    if (!url || learning.isSeen(url)) continue;
    const field = (text: string, max: number): string => escapeText(text.slice(0, max));
    await ctx.slack.post(
      ctx.ids.radar,
      [
        `*<${escapeText(url).replaceAll('|', '%7C')}|${field(item.title, 60)}>* [${AUTOMATION[item.automation]}]`,
        field(item.summary, 160),
        `수익 ${field(item.expected, 40)} / 비용 ${field(item.cost, 40)} / 위험 ${field(item.risk, 60)}`,
      ].join('\n'),
    );
    learning.markSeen(url, SOURCE);
  }
  const strategies = answer.items.flatMap((i) => (i.strategy ? [i.strategy] : [])).slice(0, 2);
  const added = (await applyPlan(ctx, { feeds: [], strategies, rewrites: [], retire: [] })).strategies;
  if (added.length > 0) ctx.log(`소식에서 새 전략: ${added.join(', ')}`);
}
