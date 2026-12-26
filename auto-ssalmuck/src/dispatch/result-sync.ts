import { reportProblem, type Context } from '../context.ts';
import { requestChannels } from '../config.ts';
import { canTransition } from '../db/repository.ts';
import type { SlackMessage } from '../shared/slack.ts';
import { days, hours, slackTs } from '../shared/time.ts';
import { REJECT_LABEL, type EventRow } from '../types.ts';
import { isChecked, parseCommand, parseHandoff, parseReply, parseResult, parseSurvey } from './messages.ts';
import { channelOf, isActive } from './publisher.ts';
import { registerIfPanel, syncSurveys } from './surveys.ts';

type Outcome = 'done' | 'reposted';

const canHandOver = (event: EventRow): boolean => event.worker !== null && event.worker !== '피클';

function resultOf(event: EventRow, text: string): Omit<NonNullable<ReturnType<typeof parseResult>>, 'id'> | null {
  if (parseCommand(text) === 'applied') return { outcome: 'applied', note: '' };
  const result = parseResult(text);
  if (result) return result.id === event.id ? result : null;
  const reply = parseReply(text);
  if (reply?.kind === 'panel') return { outcome: 'applied', note: `설문 패널 ${reply.note}`.trim() };
  if (reply?.kind === 'failed' || reply?.kind === 'needs_human') return { outcome: reply.kind, note: reply.note };
  return null;
}

function handOver(ctx: Context, event: EventRow): Outcome {
  const current = ctx.store.get(event.id);
  if (current.status !== 'queued' || !canHandOver(current)) return 'done';
  if (current.video_required) {
    ctx.store.transition(event.id, 'failed', '영상 제출 불가');
    return 'done';
  }
  ctx.store.transition(event.id, 'approved', null, { worker: '피클', queue_ts: null });
  ctx.log(`${event.id} ${current.worker} 요청을 피클에게 넘김`);
  return 'reposted';
}

function applyCheck(ctx: Context, event: EventRow, request: SlackMessage | undefined): void {
  if (!request || !isChecked(request, [ctx.ids.pickle, ctx.ids.owner])) return;
  if (!['queued', 'needs_human', 'failed'].includes(ctx.store.get(event.id).status)) return;
  ctx.store.transition(event.id, 'applied', '응모 완료', { applied_at: ctx.now().toISOString() });
}

function applyWorker(ctx: Context, event: EventRow, reply: SlackMessage): Outcome {
  const handoff = parseReply(reply.text ?? '');
  if (handoff?.kind === 'handoff') {
    if (event.worker && event.worker !== '뮤즈' && handoff.note === '영상 제출' && ctx.store.get(event.id).status === 'queued') {
      if (!isActive(ctx, '뮤즈')) {
        ctx.store.transition(event.id, 'failed', '영상 제출 불가', { video_required: 1 });
        return 'done';
      }
      ctx.store.transition(event.id, 'approved', '영상 제출', { worker: '뮤즈', video_required: 1, queue_ts: null });
      return 'reposted';
    }
    return handOver(ctx, event);
  }
  const result = resultOf(event, reply.text ?? '');
  if (!result) return 'done';
  const current = ctx.store.get(event.id);
  const note = result.note || null;
  const target = result.outcome;
  if (current.status === target) {
    if (note) ctx.store.update(event.id, { decision_reason: note });
  } else if (canTransition(current.status, target)) {
    ctx.store.transition(event.id, target, note ?? (result.outcome === 'applied' ? '응모 완료' : null), {
      ...(result.outcome === 'applied' ? { applied_at: ctx.now().toISOString() } : {}),
    });
  }
  if (ctx.store.get(event.id).status === 'applied') registerIfPanel(ctx, event, reply, result.note);
  return 'done';
}

function applyOwner(ctx: Context, event: EventRow, reply: SlackMessage): Outcome {
  const command = parseCommand(reply.text ?? '');
  if (!command) return 'done';
  const current = ctx.store.get(event.id);
  const target = command === 'retry' ? 'approved' : command;
  if (!canTransition(current.status, target)) return 'done';
  if (command === 'retry') {
    ctx.store.transition(event.id, 'approved', '사용자가 다시 요청', {
      attempt: current.attempt + 1,
      queue_ts: null,
    });
    return 'reposted';
  }
  ctx.store.transition(event.id, target, '사용자 답글', {
    ...(command === 'applied' ? { applied_at: ctx.now().toISOString() } : {}),
  });
  return 'done';
}

function fromWorker(ctx: Context, message: SlackMessage): boolean {
  if (message.user === ctx.ids.pickle) return true;
  if ((message.app_id ?? message.bot_profile?.app_id) === ctx.ids.pickleApp) return true;
  return message.user === ctx.ids.owner && [parseResult, parseSurvey, parseHandoff, parseReply].some((parse) => parse(message.text ?? '') !== null);
}

async function syncEvent(ctx: Context, event: EventRow, requests: Map<string, SlackMessage>, posted: SlackMessage[]): Promise<void> {
  const seen = event.last_reply_ts ?? '0';
  const replies = posted.filter(
    (m) => event.queue_ts && m.ts > event.queue_ts && m.ts > seen && parseResult(m.text ?? '')?.id === event.id,
  );
  const ts = event.queue_ts;
  if (ts && (requests.get(ts)?.latest_reply ?? '0') > seen) {
    const thread = await ctx.slack.replies(channelOf(ctx, event), ts);
    replies.push(...thread.filter((m) => m.ts !== ts && m.ts > seen));
  }
  replies.sort((a, b) => a.ts.localeCompare(b.ts));
  for (const reply of replies) {
    let outcome: Outcome = 'done';
    if (fromWorker(ctx, reply) && !(reply.user === ctx.ids.owner && parseCommand(reply.text ?? ''))) outcome = applyWorker(ctx, event, reply);
    else if (reply.user === ctx.ids.owner) outcome = applyOwner(ctx, event, reply);
    ctx.store.update(event.id, { last_reply_ts: reply.ts });
    if (outcome === 'reposted') return;
  }
  applyCheck(ctx, event, ts ? requests.get(ts) : undefined);
}

function syncHandoffs(ctx: Context, posted: SlackMessage[]): void {
  const handed = posted.flatMap((m) => ({ id: parseHandoff(m.text ?? ''), ts: m.ts }));
  for (const event of ctx.store.byStatus('queued')) {
    if (!canHandOver(event) || !handed.some((h) => h.id === event.id && h.ts > (event.queue_ts ?? '0'))) continue;
    handOver(ctx, event);
  }
}

function sweepUnanswered(ctx: Context): void {
  const limit = ctx.now().getTime() - hours(ctx.settings.unknownAfterHours);
  for (const event of ctx.store.byStatus('queued')) {
    if (event.queued_at && new Date(event.queued_at).getTime() <= limit) {
      ctx.store.transition(event.id, 'unknown', '응모 결과가 오지 않음. 이미 응모됐을 수 있어 확인 필요');
    }
  }
  for (const event of ctx.store.byStatus('unknown')) ctx.store.transition(event.id, 'needs_human', event.decision_reason);
}

function sweepExpired(ctx: Context): void {
  for (const event of ctx.store.byStatus('approved', 'needs_human')) {
    if (event.deadline_at && new Date(event.deadline_at) <= ctx.now()) ctx.store.transition(event.id, 'skipped', '마감 지남');
  }
}

function dropNaverWaiting(ctx: Context): void {
  for (const event of ctx.store.byStatus('naver_wait')) ctx.store.transition(event.id, 'skipped', REJECT_LABEL.naver_login);
}

export async function sync(ctx: Context): Promise<void> {
  const since = new Date(ctx.now().getTime() - days(ctx.settings.replyLookbackDays));
  const requests = new Map<string, SlackMessage>();
  const posted: SlackMessage[] = [];
  for (const channel of requestChannels(ctx.ids)) {
    for (const message of await ctx.slack.history(channel, slackTs(since))) {
      if (fromWorker(ctx, message)) posted.push(message);
      requests.set(message.ts, message);
    }
  }
  await syncSurveys(ctx, requests, posted);
  let failed = false;
  for (const event of ctx.store.posted(since)) {
    try {
      await syncEvent(ctx, event, requests, posted);
    } catch (err) {
      failed = true;
      reportProblem(ctx, `${event.id} 답글 읽기 실패`, err);
    }
  }
  syncHandoffs(ctx, posted);
  dropNaverWaiting(ctx);
  if (!failed) {
    sweepUnanswered(ctx);
    sweepExpired(ctx);
  }
}
