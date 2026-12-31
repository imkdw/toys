import { collect, collectMuse } from './collect/index.ts';
import { scan } from './collect/scan.ts';
import { search } from './collect/search.ts';
import { reportProblem, type Context } from './context.ts';
import { publish } from './dispatch/publisher.ts';
import { sync } from './dispatch/result-sync.ts';
import { requestSurveys } from './dispatch/surveys.ts';
import { learn } from './learn/index.ts';
import { share } from './learn/share.ts';
import { naver } from './naver/index.ts';
import { radar } from './radar/index.ts';
import { alert, report } from './report/daily.ts';
import { health } from './report/health.ts';
import { postInventory } from './report/inventory.ts';
import { meet, talk } from './talk/index.ts';
import { verify } from './verify/index.ts';
import { wins } from './wins/index.ts';

const DRAIN_BATCH = 16;

async function drain(ctx: Context): Promise<void> {
  await publish(ctx);
  for (let left = ctx.settings.verifyPerRun; left > 0; left -= DRAIN_BATCH) {
    const decided = await verify(ctx, Math.min(left, DRAIN_BATCH));
    if (decided === 0) return;
    await publish(ctx);
  }
}

const verifyAll = async (ctx: Context): Promise<void> => void (await verify(ctx, ctx.settings.verifyPerRun));

const STEPS = {
  sync, muse: collectMuse, scan, search, collect, learn, radar, share, naver, verify: verifyAll, publish, surveys: requestSurveys, drain, health, report, inventory: postInventory, talk, meet, wins,
};
export type Step = keyof typeof STEPS;

export const ROUTINES: Record<string, readonly Step[]> = {
  gather: ['scan', 'search', 'collect'],
  process: ['sync', 'surveys', 'drain', 'health'],
  learn: ['learn', 'radar', 'share'],
  night: ['report', 'inventory', 'meet'],
  talk: ['talk'],
  naver: ['naver', 'health'],
  wins: ['wins'],
};

const STEP_LABEL: Record<Step, string> = {
  sync: '결과 반영',
  muse: '뮤즈 후보 읽기',
  scan: '소스 읽기',
  search: '최신글 검색',
  collect: '후보 수집',
  learn: '자기개선',
  radar: '돈벌이 소식',
  share: '변경 공유',
  verify: '검수',
  publish: '게시',
  surveys: '설문 요청',
  drain: '검수와 게시',
  health: '상태 점검',
  report: '일일 보고',
  inventory: '탐색 현황',
  talk: '대화',
  naver: '네이버 신청',
  meet: '저녁 회의',
  wins: '당첨 확인',
};

const LANES: Record<string, string> = {
  gather: 'gather', muse: 'gather', scan: 'gather', search: 'gather', collect: 'gather',
  process: 'process', sync: 'process', verify: 'process', publish: 'process', surveys: 'process', drain: 'process', health: 'process',
  learn: 'learn', radar: 'learn', share: 'learn',
  naver: 'naver', 'naver-login': 'naver',
  wins: 'wins',
};

export const laneOf = (command: string): string => LANES[command] ?? 'talk';

export const isStep = (name: string): name is Step => Object.hasOwn(STEPS, name);

export async function execute(ctx: Context, command: string, steps: readonly Step[]): Promise<boolean> {
  for (const run of ctx.store.closeAbandonedRuns(command)) {
    ctx.problems.push(`이전 실행 ${run.command} (${run.started_at}) 이 끝나지 못하고 종료됨`);
  }
  const runId = ctx.store.startRun(command);
  let syncFailed = false;
  for (const step of steps) {
    if ((step === 'publish' || step === 'surveys' || step === 'drain') && syncFailed) continue;
    try {
      await STEPS[step](ctx);
    } catch (err) {
      if (step === 'sync') syncFailed = true;
      reportProblem(ctx, `${STEP_LABEL[step]} 실패`, err);
    }
  }
  let alertError: unknown = null;
  if (ctx.problems.length > 0) {
    try {
      await alert(ctx, command, ctx.problems);
    } catch (err) {
      alertError = err;
      reportProblem(ctx, '장애 알림 실패', err);
    }
  }
  const ok = ctx.problems.length === 0;
  ctx.store.finishRun(runId, ok ? 'ok' : 'problem', ok ? null : ctx.problems.join('\n').slice(0, 4_000));
  if (alertError) throw alertError;
  return ok;
}
