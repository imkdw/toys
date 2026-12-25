import type { Context } from '../context.ts';
import { NAVER_STOPPED } from '../naver/apply.ts';
import { isPaused } from '../dispatch/publisher.ts';
import { shortReason } from '../dispatch/messages.ts';
import { escapeText } from '../shared/slack.ts';
import { days, hours, kstDate, kstDayStart } from '../shared/time.ts';
import { WORKERS, type EventRow, type Status } from '../types.ts';

const line = (event: EventRow): string => `- ${event.id} ${escapeText(event.title)}`;
const withReason = (event: EventRow): string => `${line(event)} (${escapeText(shortReason(event))})`;

export function dailyReport(ctx: Context): string {
  const today = kstDayStart(ctx.now());
  const changes = ctx.store.changesSince(today);
  const reached = (status: Status): EventRow[] =>
    [...new Set(changes.filter((c) => c.to_status === status).map((c) => c.event_id))].map((id) => ctx.store.get(id));
  const week = ctx.store.changesSince(new Date(today.getTime() - days(6)));
  const unique = (status: Status): Set<string> => new Set(week.filter((c) => c.to_status === status).map((c) => c.event_id));
  const queued = unique('queued');
  const applied = unique('applied');
  const completed = [...queued].filter((id) => applied.has(id)).length;
  const sources = ctx.store.foundBySource(today).reduce((sum, s) => sum + s.n, 0);
  const runs = ctx.store.runsSince(today).filter((r) => r.outcome && r.outcome !== 'ok');
  const failedToday = reached('failed');
  const stuck = reached('needs_human');
  const surveys = ctx.store.surveys.answersSince(today);
  const surveyed = surveys.filter((s) => s.outcome === 'done');

  return [
    `*${kstDate(ctx.now())}* 발견 ${sources} / 통과 ${reached('approved').length} / 전달 ${reached('queued').length} / 응모 완료 ${reached('applied').length} / 실패 ${failedToday.length} / 막힘 ${stuck.length}`,
    ...[...failedToday, ...stuck].slice(0, 10).map(withReason),
    `대기 중 ${WORKERS.map((w) => `${w} ${ctx.store.byStatus('queued').filter((e) => e.worker === w).length}`).join(' / ')}`,
    `네이버 신청 ${reached('submitting').length} / 보관 ${ctx.store.byStatus('naver_wait').length}${ctx.store.getMeta(NAVER_STOPPED) === 'true' ? ' / 로그인 필요' : ''}`,
    `설문 사이트 ${ctx.store.surveys.active().length}곳 / 오늘 참여 ${new Set(surveyed.map((s) => s.event_id)).size}곳`,
    ...surveyed.slice(0, 10).map((s) => `- ${s.event_id} ${escapeText(s.title)}${s.note ? ` (${escapeText(s.note)})` : ''}`),
    `최근 7일 완료율: ${queued.size === 0 ? '자료 없음' : `${Math.round((completed / queued.size) * 100)}% (${completed}/${queued.size})`}`,
    `소스 ${ctx.store.learning.activeFeeds().length}개 / 전략 ${ctx.store.learning.activeStrategies().length}개`,
    ...reached('won').map((e) => `당첨: ${escapeText(e.title)} / ${escapeText(e.prize)}`),
    ...(ctx.pickleEnabled ? [] : [`피클 연결 대기 중: ${ctx.store.byStatus('approved').length}건 보관`]),
    ...(isPaused(ctx) ? ['게시 일시정지 중'] : []),
    ...(runs.length > 0 ? [`오류가 있던 실행: ${[...new Set(runs.map((r) => r.command))].join(', ')}`] : []),
  ].join('\n');
}

export async function report(ctx: Context): Promise<void> {
  await ctx.slack.post(ctx.ids.report, dailyReport(ctx));
}

const ALERTED = 'alerted';
const kindOf = (problem: string): string => problem.replace(/\d+/g, '').slice(0, 120);

export async function alert(ctx: Context, command: string, problems: string[]): Promise<void> {
  const seen = JSON.parse(ctx.store.getMeta(ALERTED) ?? '{}') as Record<string, number>;
  const now = ctx.now().getTime();
  const recent = Object.fromEntries(Object.entries(seen).filter(([, at]) => now - at < hours(6)));
  const fresh = problems.filter((p) => !(kindOf(p) in recent));
  if (fresh.length === 0) return;
  const shown = fresh.slice(0, 15).map((p) => `- ${escapeText(p).slice(0, 300)}`);
  await ctx.slack.post(ctx.ids.report, [`<@${ctx.ids.owner}> *${command} 실행 중 문제 ${fresh.length}건*`, ...shown].join('\n'));
  ctx.store.setMeta(ALERTED, JSON.stringify({ ...recent, ...Object.fromEntries(fresh.map((p) => [kindOf(p), now])) }));
}
