import type { Context } from '../context.ts';
import { isPaused } from '../dispatch/publisher.ts';
import { NAVER_STOPPED } from '../naver/apply.ts';
import { restKey } from '../shared/fallback.ts';
import { hours, kstDateTime } from '../shared/time.ts';

interface Trouble {
  key: string;
  text: string;
  settleMs: number;
}

interface Known {
  text: string;
  settleMs: number;
  seenAt: number;
  postedAt: number;
}

const HEALTH = 'health';
const REMIND_MS = hours(24);
const NO_NEW_EVENTS_MS = hours(4);
const NO_ANSWER_MS = hours(8);
const ENGINE_SETTLE_MS = hours(2);

const EXPECTED_RUNS = [
  { command: 'gather', label: '후보 수집', limitHours: 3 },
  { command: 'learn', label: '자기개선', limitHours: 9 },
  { command: 'naver', label: '네이버 신청', limitHours: 14 },
  { command: 'night', label: '일일 보고', limitHours: 27 },
];

const olderThan = (at: string | null, now: number, limitMs: number): at is string => at !== null && now - Date.parse(at) > limitMs;
const since = (at: string): string => `${kstDateTime(new Date(at))} 이후`;

export function troubles(ctx: Context): Trouble[] {
  const now = ctx.now().getTime();
  const found: Trouble[] = [];
  const add = (key: string, text: string, settleMs = 0): void => void found.push({ key, text, settleMs });

  if (ctx.store.getMeta(NAVER_STOPPED) === 'true') {
    const held = ctx.store.byStatus('naver_wait').length;
    add('naver', `네이버 로그인이 풀렸거나 추가 확인이 필요해 ${held}건이 멈춤. 맥의 프로젝트 폴더에서 \`pnpm naver:login\` 실행`);
  }

  const stalled = EXPECTED_RUNS.filter(({ command, limitHours }) => olderThan(ctx.store.lastFinishedRun(command), now, hours(limitHours)));
  for (const { command, label } of stalled) add(`run:${command}`, `${label} 작업이 ${since(ctx.store.lastFinishedRun(command)!)} 끝난 적이 없음`);

  const lastFound = ctx.store.lastFoundAt();
  if (olderThan(lastFound, now, NO_NEW_EVENTS_MS)) add('supply', `새 이벤트가 ${since(lastFound)} 들어오지 않음`);

  const waiting = ctx.store.queuedBefore(new Date(now - NO_ANSWER_MS));
  const lastAnswer = ctx.store.lastAnswerAt();
  if (ctx.pickleEnabled && !isPaused(ctx) && waiting > 0 && (lastAnswer === null || olderThan(lastAnswer, now, NO_ANSWER_MS))) {
    add('answers', `피클에게 넘긴 ${waiting}건의 결과가 8시간 넘게 오지 않음. 피클 앱의 예약과 한도 확인`);
  }

  for (const engine of ['codex', 'claude'] as const) {
    if (Number(ctx.store.getMeta(restKey(engine)) ?? 0) > now) add(`engine:${engine}`, `서버의 ${engine} 가 한도 또는 로그인 문제로 쉬는 중`, ENGINE_SETTLE_MS);
  }
  return found;
}

export async function health(ctx: Context): Promise<void> {
  const now = ctx.now().getTime();
  const known = JSON.parse(ctx.store.getMeta(HEALTH) ?? '{}') as Record<string, Known>;
  const current = troubles(ctx);
  const active = new Set(current.map((t) => t.key));
  const due = current.filter((t) => !known[t.key] || now - known[t.key]!.postedAt >= REMIND_MS);
  const solved = Object.entries(known).filter(([key, k]) => !active.has(key) && now - k.seenAt >= k.settleMs);

  if (due.length > 0) {
    const lines = due.map((t) => `- ${known[t.key] ? '계속됨: ' : ''}${t.text}`);
    await ctx.slack.post(ctx.ids.report, [`<@${ctx.ids.owner}> *확인이 필요한 문제 ${due.length}건*`, ...lines].join('\n'));
  }
  if (solved.length > 0) {
    await ctx.slack.post(ctx.ids.report, ['*해결된 문제*', ...solved.map(([, k]) => `- ${k.text}`)].join('\n'));
  }

  const posted = new Set(due.map((t) => t.key));
  const closed = new Set(solved.map(([key]) => key));
  const kept = Object.entries(known).filter(([key]) => !active.has(key) && !closed.has(key));
  const seen = current.map((t) => [t.key, { text: t.text, settleMs: t.settleMs, seenAt: now, postedAt: posted.has(t.key) ? now : known[t.key]!.postedAt }]);
  ctx.store.setMeta(HEALTH, JSON.stringify(Object.fromEntries([...kept, ...seen])));
}
