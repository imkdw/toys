import { reportProblem, type Context } from '../context.ts';
import { renderPrompt } from '../prompts.ts';
import { isExhausted } from '../shared/fallback.ts';
import { kstDateTime } from '../shared/time.ts';
import { UNKNOWN, verdictSchema, type EventRow } from '../types.ts';
import { inspectPages, isReadable } from './page.ts';
import { decide, expiresTooSoon } from './rules.ts';

function describe(event: EventRow, introducedAt: string[]): string {
  return JSON.stringify({
    title: event.title,
    organizer: event.organizer,
    officialUrl: event.canonical_url,
    introducedAt,
    prize: event.prize,
    winnerCount: event.winner_count,
    deadline: event.deadline_at,
    requiredInfo: event.required_info,
    loginProvider: event.login_provider,
  });
}

async function verifyOne(ctx: Context, event: EventRow, engine: Engine): Promise<void> {
  if (expiresTooSoon(event.deadline_at ? new Date(event.deadline_at) : null, ctx.now(), ctx.settings.minHoursLeft)) {
    ctx.store.transition(event.id, 'rejected', '마감이 지났거나 임박함');
    return;
  }
  const pages = await inspectPages(ctx.readPage, event.canonical_url);
  const verdict = await ctx.ask({
    engine,
    prompt: renderPrompt('verify', { NOW: kstDateTime(ctx.now()), EVENT_JSON: describe(event, ctx.store.introducedAt(event.id)), PAGES: JSON.stringify(pages) }),
    schema: verdictSchema,
    web: true,
    timeoutMs: 6 * 60_000,
  });
  const decision = decide(event, verdict, ctx.now(), ctx.settings.minHoursLeft, isReadable(pages));
  ctx.store.transition(event.id, decision.status, decision.reason, {
    score: decision.score,
    deadline_at: decision.deadline?.toISOString() ?? null,
    winner_count: decision.winnerCount,
    required_info: decision.requiredInfo,
    ...(event.organizer === UNKNOWN && verdict.organizer ? { organizer: verdict.organizer.slice(0, 80) } : {}),
    ...(event.prize === UNKNOWN && verdict.prize ? { prize: verdict.prize.slice(0, 150) } : {}),
  });
  ctx.log(`${event.id} ${decision.status} ${decision.score}점 ${event.title}`);
}

type Engine = 'codex' | 'claude';

const closing = (event: EventRow): string => event.deadline_at ?? '9999';

export async function verify(ctx: Context, limit: number): Promise<number> {
  const pending = ctx.store.byStatus('found').sort((a, b) => closing(a).localeCompare(closing(b))).slice(0, limit);
  const engines: Engine[] = ['codex', 'codex', 'claude', 'codex'];
  let decided = 0;
  let turn = 0;
  const worker = async (): Promise<void> => {
    for (let event = pending.shift(); event; event = pending.shift()) {
      const engine = engines[turn++ % engines.length]!;
      try {
        await verifyOne(ctx, event, engine);
        decided++;
      } catch (err) {
        reportProblem(ctx, `${event.id} 검수 실패`, err);
        if (isExhausted(err)) {
          pending.length = 0;
          return;
        }
        const attempts = event.verify_attempts + 1;
        ctx.store.update(event.id, { verify_attempts: attempts });
        if (attempts >= ctx.settings.maxVerifyAttempts) ctx.store.transition(event.id, 'rejected', '자동 검수를 여러 번 실패함');
      }
    }
  };
  await Promise.all(Array.from({ length: ctx.settings.verifyConcurrency }, worker));
  return decided;
}
