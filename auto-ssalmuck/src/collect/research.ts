import type { Context } from '../context.ts';
import type { Strategy } from '../db/learning.ts';
import { renderPrompt } from '../prompts.ts';
import { kstDateTime } from '../shared/time.ts';
import { candidateListSchema, type Candidate } from '../types.ts';

export function seedStrategies(ctx: Context): void {
  for (const scout of ctx.settings.scouts) ctx.store.learning.addStrategy({ ...scout, origin: 'seed' });
}

export function nextScouts(ctx: Context): Strategy[] {
  seedStrategies(ctx);
  const chosen = ctx.store.learning.activeStrategies().slice(0, ctx.settings.scoutsPerRun);
  for (const scout of chosen) ctx.store.learning.markRun(scout.key);
  return chosen;
}

export async function research(ctx: Context, scout: Strategy): Promise<Candidate[]> {
  const limit = ctx.settings.eventsPerScout;
  const answer = await ctx.ask({
    engine: scout.engine,
    task: 'research',
    prompt: renderPrompt('research', {
      NOW: kstDateTime(ctx.now()),
      LIMIT: String(limit),
      SOURCES: `${scout.name}: ${scout.scope}`,
      LESSONS: JSON.stringify({ tips: ctx.store.lessons(10), oftenRejected: ctx.store.learning.rejectionReasons(10) }),
      KNOWN_EVENTS: JSON.stringify(ctx.store.recent(200)),
    }),
    schema: candidateListSchema,
    web: true,
    timeoutMs: 25 * 60_000,
  });
  return answer.events.slice(0, limit);
}
