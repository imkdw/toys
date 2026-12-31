import { rememberYoutubeChannel } from '../collect/youtube-channels.ts';
import { SOURCE_REVIEW } from '../db/repository.ts';
import { reportProblem, type Context } from '../context.ts';
import { renderPrompt } from '../prompts.ts';
import { isExhausted } from '../shared/fallback.ts';
import { byDeadline, kstDateTime } from '../shared/time.ts';
import { isYoutube, youtubeResting } from '../shared/youtube.ts';
import { UNKNOWN, verdictSchema, type EventRow } from '../types.ts';
import { isEventhouse, safeDestination, sameDestination } from './destination.ts';
import { inspectPages, isFormUrl, isReadable, readableUrl, type PageFacts } from './page.ts';
import { decide, expiresTooSoon } from './rules.ts';
import { findTwin } from './twin.ts';

function describe(event: EventRow, introducedAt: string[]): string {
  return JSON.stringify({
    title: event.title,
    organizer: event.organizer,
    officialUrl: isEventhouse(event.canonical_url) ? null : event.canonical_url,
    catalogUrl: isEventhouse(event.canonical_url) ? event.canonical_url : null,
    recheckEntry: event.decision_reason === SOURCE_REVIEW ? event.entry_url ?? event.canonical_url : null,
    introducedAt,
    prize: event.prize,
    winnerCount: event.winner_count,
    deadline: event.deadline_at,
    requiredInfo: event.required_info,
    loginProvider: event.login_provider,
  });
}

const CLOSED_FORM = /더\s*이상\s*응답을\s*(?:받지|제출할 수 없)|(?:설문|폼|응답|신청|접수)(?:의)?\s*(?:기간)?(?:이|가)\s*(?:종료|마감)되었|no longer accepting responses/i;

async function checkExternalForm(readPage: Context['readPage'], pages: PageFacts[], source: string, entry: string, requireNotice: boolean) {
  if (!safeDestination(source) || !safeDestination(entry) || isEventhouse(source) || isEventhouse(entry)) return 'mismatch';
  if (isFormUrl(new URL(source))) return 'unknown';
  const externalForm = isFormUrl(new URL(entry));
  if (!requireNotice && !externalForm && new URL(entry).origin === new URL(source).origin) return 'confirmed';
  const noticeUrl = readableUrl(source);
  const notice = sameDestination(noticeUrl, pages[0]?.url ?? '') ? pages : await inspectPages(readPage, noticeUrl);
  const first = notice[0];
  if (!first || isFormUrl(new URL(first.url)) || new URL(first.url).origin !== new URL(noticeUrl).origin) return 'unknown';
  if (requireNotice && (!sameDestination(noticeUrl, first.url) || /\/(?:log-?in|sign-?in|auth)(?:\/|\.|$)/i.test(new URL(first.url).pathname))) return 'unknown';
  if (sameDestination(noticeUrl, readableUrl(entry))) return isReadable([first]) ? 'confirmed' : 'unknown';
  const targets = [...first.entryLinks, ...notice.slice(1).map((page) => page.url)];
  if (targets.some((url) => sameDestination(entry, url))) {
    if (requireNotice) {
      const target = pages.find((p) => sameDestination(entry, p.url)) ?? notice.find((p) => sameDestination(entry, p.url));
      if (!target || !isReadable([target]) || CLOSED_FORM.test(target.text)) return 'unknown';
    }
    return 'confirmed';
  }
  return externalForm && targets.some((url) => isFormUrl(new URL(url))) ? 'mismatch' : 'unknown';
}

async function verifyOne(ctx: Context, event: EventRow, engine: Engine): Promise<void> {
  if (expiresTooSoon(event.deadline_at ? new Date(event.deadline_at) : null, ctx.now(), ctx.settings.minHoursLeft)) {
    ctx.store.transition(event.id, 'rejected', '마감이 지났거나 임박함');
    return;
  }
  const catalog = isEventhouse(event.canonical_url);
  const blocked: string[] = [];
  const readPage: Context['readPage'] = async (url) => {
    const page = await ctx.readPage(url);
    if (page.kind === 'blocked') blocked.push(url);
    return page;
  };
  const pages = catalog ? [] : await inspectPages(readPage, event.canonical_url);
  if (blocked.includes(readableUrl(event.canonical_url))) {
    ctx.store.transition(event.id, 'rejected', '응모 페이지 접속 차단', { official_source: null });
    return;
  }
  if (isYoutube(event.canonical_url) && youtubeResting(ctx.store, ctx.now())) return;
  const first = pages[0];
  if (first && isFormUrl(new URL(first.url)) && CLOSED_FORM.test(first.text)) {
    ctx.store.transition(event.id, 'rejected', '응답 접수 종료');
    return;
  }
  const verdict = await ctx.ask({
    engine,
    task: 'verify',
    prompt: renderPrompt('verify', { NOW: kstDateTime(ctx.now()), EVENT_JSON: describe(event, ctx.store.introducedAt(event.id)), PAGES: JSON.stringify(pages) }),
    schema: verdictSchema,
    web: true,
    timeoutMs: 6 * 60_000,
  });
  const recheck = event.decision_reason === SOURCE_REVIEW;
  const entry = verdict.entryUrl ?? (catalog ? verdict.officialSource : recheck ? event.entry_url : null) ?? event.canonical_url;
  if (recheck && !sameDestination(event.entry_url ?? event.canonical_url, entry)) verdict.rejectReasons.push('impersonation');
  if (pages.some((page) => sameDestination(entry, page.url) && isFormUrl(new URL(page.url)) && CLOSED_FORM.test(page.text))) {
    verdict.rejectReasons.push('expired');
  }
  if (verdict.officialConfirmed && verdict.officialSource) {
    const evidence = await checkExternalForm(readPage, pages, verdict.officialSource, entry, catalog || recheck);
    if (evidence === 'mismatch') verdict.rejectReasons.push('impersonation');
    if (evidence !== 'confirmed') verdict.officialConfirmed = false;
  }
  if (blocked.some((url) => sameDestination(readableUrl(entry), url) ||
      (verdict.officialSource && sameDestination(readableUrl(verdict.officialSource), url)))) {
    verdict.officialConfirmed = false;
    verdict.humanSteps.push('uncertain');
  }
  const decision = decide(event, verdict, ctx.now(), ctx.settings.minHoursLeft, isReadable(pages));
  const twin = decision.status === 'rejected' ? undefined : ctx.store.matchLink(entry, event.id)
    ?? (catalog && verdict.officialSource ? ctx.store.matchLink(verdict.officialSource, event.id) : undefined);
  const found = {
    title: verdict.title?.trim() ? verdict.title.trim().slice(0, 150) : event.title,
    organizer: event.organizer === UNKNOWN && verdict.organizer ? verdict.organizer.slice(0, 80) : event.organizer,
    prize: verdict.prize?.trim() && verdict.prize !== UNKNOWN ? verdict.prize.slice(0, 150) : event.prize,
  };
  const sameEvent = decision.status === 'rejected' || twin ? undefined : findTwin(ctx.store, {
    ...found, id: event.id, deadline_at: decision.deadline?.toISOString() ?? null, canonical_url: event.canonical_url, entry_url: entry,
  }, true);
  const status = twin || sameEvent ? 'rejected' : decision.status;
  const reason = twin ? `${twin.id} 와 같은 신청서` : sameEvent ? `${sameEvent.id} 와 같은 행사` : decision.reason;
  ctx.store.transition(event.id, status, reason, {
    official_source: verdict.officialConfirmed ? verdict.officialSource : null,
    video_required: Number(decision.videoRequired),
    entry_url: entry,
    score: decision.score,
    deadline_at: decision.deadline?.toISOString() ?? null,
    winner_count: decision.winnerCount,
    required_info: decision.requiredInfo,
    ...found,
  });
  const channel = pages[0]?.channel;
  if (channel && status === 'approved') rememberYoutubeChannel(ctx, pages[0]!.url, channel.id, channel.name);
  ctx.log(`${event.id} ${status} ${decision.score}점 ${event.title}`);
}

type Engine = 'codex' | 'claude';

export async function verify(ctx: Context, limit: number): Promise<number> {
  const pending = ctx.store.byStatus('found')
    .filter((event) => !isYoutube(event.canonical_url) || !youtubeResting(ctx.store, ctx.now()))
    .sort(byDeadline).slice(0, limit);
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
