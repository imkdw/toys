import type { Context } from '../context.ts';
import { SlackApiError, type SlackMessage } from '../shared/slack.ts';
import { byDeadline, days, slackTs } from '../shared/time.ts';
import { WORKERS, type EventRow, type Worker } from '../types.ts';
import { isEventhouse, safeDestination } from '../verify/destination.ts';
import { expiresTooSoon } from '../verify/rules.ts';
import { findTwin } from '../verify/twin.ts';
import { findPosted, parseStart, queueMessage } from './messages.ts';

const PAUSED = 'paused';

export const isPaused = (ctx: Context): boolean => ctx.store.getMeta(PAUSED) === 'true';
export const setPaused = (ctx: Context, paused: boolean): void => ctx.store.setMeta(PAUSED, String(paused));

const postsSince = async (ctx: Context, channel: string, age: number): Promise<SlackMessage[]> =>
  channel ? ctx.slack.history(channel, slackTs(new Date(ctx.now().getTime() - days(age)))) : [];

export const channelOf = (ctx: Context, event: EventRow): string =>
  event.worker ? ctx.ids.workerQueue[event.worker] : ctx.ids.queue;

export function activeWorker(ctx: Context, preferred: Worker | null): Worker {
  const shares = ctx.settings.workerShares;
  if (preferred && shares[preferred] > 0) return preferred;
  const assigned = ctx.store.assignedToday();
  const load = (worker: Worker): number => assigned[worker] / shares[worker];
  return WORKERS.filter((worker) => shares[worker] > 0).reduce((least, worker) => (load(worker) < load(least) ? worker : least));
}

async function redistribute(ctx: Context): Promise<number> {
  const queued = ctx.store.byStatus('queued');
  const unassigned = queued.filter((e) => e.worker === null);
  let outstanding = queued.length;
  if (unassigned.length === 0) return outstanding;
  const posts = await postsSince(ctx, ctx.ids.queue, ctx.settings.replyLookbackDays);
  const started = new Set(posts.map((m) => parseStart(m.text ?? '')));
  for (const event of unassigned) {
    if (started.has(event.id)) continue;
    ctx.store.transition(event.id, 'approved', null, { queue_ts: null });
    outstanding--;
  }
  return outstanding;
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

export function capacity(ctx: Context): number {
  const { minOutstanding, maxOutstanding } = ctx.settings;
  return Math.min(maxOutstanding, Math.max(minOutstanding, Math.round(ctx.store.answeredPerDay() * 1.5)));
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
  const outstanding = await redistribute(ctx);
  const free = Math.max(0, capacity(ctx) - outstanding);
  const express = Math.max(0, ctx.settings.expressPerDay - ctx.store.expressToday());
  const room = Math.min(ctx.settings.queuePerRun, remainingToday(ctx), ctx.settings.maxOutstanding - outstanding, free + express);
  const ready = ctx.store
    .byStatus('approved')
    .filter((event) => {
      if (event.video_required) {
        ctx.store.transition(event.id, 'skipped', '영상 제출 필수');
        return false;
      }
      if (isEventhouse(event.canonical_url) && (!event.official_source || !safeDestination(event.official_source) || isEventhouse(event.official_source) || isEventhouse(event.entry_url ?? ''))) {
        ctx.store.transition(event.id, 'skipped', '공식 응모 주소가 없음');
        return false;
      }
      return true;
    })
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || byDeadline(a, b) || Number(b.attempt > 1) - Number(a.attempt > 1));
  let sent = 0;
  for (const event of ready) {
    if (expiresTooSoon(event.deadline_at ? new Date(event.deadline_at) : null, ctx.now(), ctx.settings.minHoursLeft)) {
      ctx.store.transition(event.id, 'skipped', '마감이 지났거나 임박함');
      continue;
    }
    const urgent = sent >= free;
    if (sent >= room || (urgent && (event.score ?? 0) < ctx.settings.expressScore)) continue;
    const twin = findTwin(ctx.store, event, false);
    if (twin) {
      ctx.store.transition(event.id, 'skipped', `${twin.id} 와 같은 행사`);
      ctx.log(`${event.id} 건너뜀: ${twin.id} 와 같은 행사`);
      continue;
    }
    ctx.store.transition(event.id, 'publishing', null, { worker: activeWorker(ctx, event.worker), express: Number(urgent) });
    await deliver(ctx, ctx.store.get(event.id));
    sent++;
  }
}

export async function publish(ctx: Context): Promise<void> {
  if (isPaused(ctx)) {
    ctx.log('일시정지 상태라 게시하지 않음');
    return;
  }
  await publishQueue(ctx);
}
