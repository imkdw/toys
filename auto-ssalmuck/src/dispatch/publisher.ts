import type { Context } from '../context.ts';
import { SlackApiError, type SlackMessage } from '../shared/slack.ts';
import { byDeadline, days, slackTs } from '../shared/time.ts';
import { WORKERS, type EventRow, type Worker } from '../types.ts';
import { expiresTooSoon } from '../verify/rules.ts';
import { findPosted, parseStart, queueMessage } from './messages.ts';

const PAUSED = 'paused';

export const isPaused = (ctx: Context): boolean => ctx.store.getMeta(PAUSED) === 'true';
export const setPaused = (ctx: Context, paused: boolean): void => ctx.store.setMeta(PAUSED, String(paused));

const postsSince = async (ctx: Context, channel: string, age: number): Promise<SlackMessage[]> =>
  channel ? ctx.slack.history(channel, slackTs(new Date(ctx.now().getTime() - days(age)))) : [];

export const channelOf = (ctx: Context, event: EventRow): string =>
  event.worker ? ctx.ids.workerQueue[event.worker] : ctx.ids.queue;

export const isActive = (ctx: Context, worker: Worker): boolean => ctx.settings.workerShares[worker] > 0;

function nextWorker(ctx: Context): Worker {
  const assigned = ctx.store.assignedToday();
  const shares = ctx.settings.workerShares;
  const load = (worker: Worker): number => assigned[worker] / shares[worker];
  return WORKERS.filter((worker) => isActive(ctx, worker)).reduce((least, worker) => (load(worker) < load(least) ? worker : least));
}

export const activeWorker = (ctx: Context, preferred: Worker | null): Worker =>
  preferred && isActive(ctx, preferred) ? preferred : nextWorker(ctx);

async function redistribute(ctx: Context): Promise<void> {
  const unassigned = ctx.store.byStatus('queued').filter((e) => e.worker === null);
  if (unassigned.length === 0) return;
  const posts = await postsSince(ctx, ctx.ids.queue, ctx.settings.replyLookbackDays);
  const started = new Set(posts.map((m) => parseStart(m.text ?? '')));
  for (const event of unassigned) {
    if (!started.has(event.id)) ctx.store.transition(event.id, 'approved', null, { queue_ts: null });
  }
}

function markQueued(ctx: Context, event: EventRow, ts: string): void {
  ctx.store.transition(event.id, 'queued', null, { queue_ts: ts, queued_at: ctx.now().toISOString() });
  ctx.log(`${event.id} ${event.worker} 에게 전달: ${event.title}`);
}

async function deliver(ctx: Context, event: EventRow): Promise<void> {
  let ts: string;
  try {
    ts = await ctx.slack.post(channelOf(ctx, event), queueMessage(event));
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
    const posts = new Map<string, SlackMessage[]>();
    for (const channel of new Set(interrupted.map((e) => channelOf(ctx, e)))) posts.set(channel, await postsSince(ctx, channel, 14));
    for (const event of interrupted) {
      const ts = findPosted(posts.get(channelOf(ctx, event))!, ctx.ids.manager, event);
      if (ts) markQueued(ctx, event, ts);
      else ctx.store.transition(event.id, 'approved', null);
    }
  }
  if (!ctx.pickleEnabled) return;
  await redistribute(ctx);
  const free = Math.max(0, ctx.settings.maxOutstanding - ctx.store.byStatus('queued').length);
  const room = Math.min(ctx.settings.queuePerRun, remainingToday(ctx), free);
  const ready = ctx.store
    .byStatus('approved')
    .filter((e) => !expiresTooSoon(e.deadline_at ? new Date(e.deadline_at) : null, ctx.now(), ctx.settings.minHoursLeft))
    .sort((a, b) => byDeadline(a, b) || Number(b.attempt > 1) - Number(a.attempt > 1) || (b.score ?? 0) - (a.score ?? 0));
  for (const event of ready.slice(0, room)) {
    ctx.store.transition(event.id, 'publishing', null, { worker: activeWorker(ctx, event.video_required ? '뮤즈' : event.worker) });
    await deliver(ctx, ctx.store.get(event.id));
  }
}

export async function publish(ctx: Context): Promise<void> {
  if (isPaused(ctx)) {
    ctx.log('일시정지 상태라 게시하지 않음');
    return;
  }
  await publishQueue(ctx);
}
