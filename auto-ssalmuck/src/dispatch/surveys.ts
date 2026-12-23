import type { Context } from '../context.ts';
import { isUnanswered, type SurveySite } from '../db/surveys.ts';
import { escapeText, type SlackMessage } from '../shared/slack.ts';
import { kstDate } from '../shared/time.ts';
import type { EventRow, Worker } from '../types.ts';
import { clip, isChecked, parseCommand, parseReply, parseSurvey } from './messages.ts';
import { activeWorker, isPaused } from './publisher.ts';

const JOINED = /^설문 패널/;

export function surveyMessage(site: SurveySite, now: Date): string {
  const link = escapeText(site.url).replaceAll('|', '%7C');
  const day = kstDate(now).slice(5).replace('-', '/');
  return `설문 요청 ${site.event_id} ${day} <${link}|${escapeText(clip(site.title, 40))}>`;
}

function workerOf(ctx: Context, event: EventRow, reply: SlackMessage): Worker {
  if (event.worker) return event.worker;
  const app = reply.app_id ?? reply.bot_profile?.app_id;
  return !app || app === ctx.ids.pickleApp ? '피클' : '뮤즈';
}

export function registerIfPanel(ctx: Context, event: EventRow, reply: SlackMessage, note: string): void {
  if (!JOINED.test(note)) return;
  if (ctx.store.surveys.register(event.id, event.canonical_url, workerOf(ctx, event, reply))) {
    ctx.log(`${event.id} 설문 사이트 등록: ${event.title}`);
  }
}

async function syncRequest(ctx: Context, site: SurveySite, request: SlackMessage): Promise<void> {
  const authors = [ctx.ids.pickle, ctx.ids.owner];
  const seen = site.last_reply_ts ?? '0';
  if ((request.latest_reply ?? '0') > seen) {
    const thread = await ctx.slack.replies(ctx.ids.workerQueue[site.worker], request.ts);
    for (const message of thread.filter((m) => m.ts !== request.ts && m.ts > seen && authors.includes(m.user ?? ''))) {
      if (parseCommand(message.text ?? '') === 'applied') {
        const current = ctx.store.surveys.find(site.event_id)!;
        if (current.status === 'active' && isUnanswered(current)) ctx.store.surveys.answer(current, 'done', null, message.ts);
        continue;
      }
      const reply = parseReply(message.text ?? '');
      if (reply?.kind !== 'none' && reply?.kind !== 'stop') continue;
      ctx.store.surveys.answer(ctx.store.surveys.find(site.event_id)!, reply.kind, reply.note || null, message.ts);
    }
  }
  const current = ctx.store.surveys.find(site.event_id)!;
  if (current.status === 'active' && isUnanswered(current) && isChecked(request, authors)) {
    ctx.store.surveys.answer(current, 'done', null, current.last_reply_ts);
  }
}

export async function syncSurveys(ctx: Context, requests: Map<string, SlackMessage>, posted: SlackMessage[]): Promise<void> {
  for (const site of ctx.store.surveys.active()) {
    const request = site.request_ts ? requests.get(site.request_ts) : undefined;
    if (request) await syncRequest(ctx, site, request);
  }
  for (const message of [...posted].sort((a, b) => a.ts.localeCompare(b.ts))) {
    const answer = parseSurvey(message.text ?? '');
    const site = answer && ctx.store.surveys.find(answer.id);
    if (!answer || !site || message.ts <= (site.last_reply_ts ?? '0')) continue;
    ctx.store.surveys.answer(site, answer.outcome, answer.note || null, message.ts);
  }
}

export async function requestSurveys(ctx: Context): Promise<void> {
  if (isPaused(ctx) || !ctx.pickleEnabled) return;
  const room = Math.max(0, ctx.settings.surveySitesPerDay - ctx.store.surveys.requestedToday());
  for (const site of ctx.store.surveys.due().slice(0, room)) {
    const worker = activeWorker(ctx, site.worker);
    const ts = await ctx.slack.post(ctx.ids.workerQueue[worker], surveyMessage(site, ctx.now()));
    ctx.store.surveys.markRequested(site, worker, ts);
  }
}
