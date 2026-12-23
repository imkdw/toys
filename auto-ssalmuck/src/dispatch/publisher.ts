import type { Context } from '../context.ts';
import { SlackApiError, type SlackMessage } from '../shared/slack.ts';
import { days, slackTs } from '../shared/time.ts';
import type { EventRow } from '../types.ts';
import { expiresTooSoon } from '../verify/rules.ts';
import { findPosted, queueMessage } from './messages.ts';

const PAUSED = 'paused';

export const isPaused = (ctx: Context): boolean => ctx.store.getMeta(PAUSED) === 'true';
export const setPaused = (ctx: Context, paused: boolean): void => ctx.store.setMeta(PAUSED, String(paused));

const recentPosts = (ctx: Context, channel: string): Promise<SlackMessage[]> =>
  ctx.slack.history(channel, slackTs(new Date(ctx.now().getTime() - days(14))));

function markQueued(ctx: Context, event: EventRow, ts: string): void {
  ctx.store.transition(event.id, 'queued', null, { queue_ts: ts, queued_at: ctx.now().toISOString() });
  ctx.log(`${event.id} 응모 대기 게시: ${event.title}`);
}

async function deliver(ctx: Context, event: EventRow): Promise<void> {
  let ts: string;
  try {
    ts = await ctx.slack.post(ctx.ids.queue, queueMessage(event));
  } catch (err) {
    if (err instanceof SlackApiError) ctx.store.transition(event.id, 'approved', null);
    throw err;
  }
  markQueued(ctx, event, ts);
}

export function remainingToday(ctx: Context): number {
  const rampingUp = ctx.store.queueDaysBeforeToday() < ctx.settings.rampUpDays;
  const limit = rampingUp ? Math.min(ctx.settings.rampUpLimit, ctx.settings.dailyLimit) : ctx.settings.dailyLimit;
  return Math.max(0, limit - ctx.store.queuedToday());
}

async function publishQueue(ctx: Context): Promise<void> {
  const interrupted = ctx.store.byStatus('publishing');
  if (interrupted.length > 0) {
    const posts = await recentPosts(ctx, ctx.ids.queue);
    for (const event of interrupted) {
      const ts = findPosted(posts, ctx.ids.manager, event);
      if (ts) markQueued(ctx, event, ts);
      else ctx.store.transition(event.id, 'approved', null);
    }
  }
  if (!ctx.pickleEnabled) return;
  const free = Math.max(0, ctx.settings.maxOutstanding - ctx.store.byStatus('queued').length);
  const room = Math.min(ctx.settings.queuePerRun, remainingToday(ctx), free);
  const ready = ctx.store
    .byStatus('approved')
    .filter((e) => !expiresTooSoon(e.deadline_at ? new Date(e.deadline_at) : null, ctx.now(), ctx.settings.minHoursLeft))
    .sort((a, b) => Number(b.attempt > 1) - Number(a.attempt > 1) || (b.score ?? 0) - (a.score ?? 0));
  for (const event of ready.slice(0, room)) {
    ctx.store.transition(event.id, 'publishing', null);
    await deliver(ctx, event);
  }
}

export async function publish(ctx: Context): Promise<void> {
  if (isPaused(ctx)) {
    ctx.log('일시정지 상태라 게시하지 않음');
    return;
  }
  await publishQueue(ctx);
}
