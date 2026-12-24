import { z } from 'zod';
import type { Context } from '../context.ts';
import { renderPrompt } from '../prompts.ts';
import { isExhausted } from '../shared/fallback.ts';
import { byDeadline, kstDateTime, kstDayStart } from '../shared/time.ts';
import type { EventRow } from '../types.ts';
import { expiresTooSoon } from '../verify/rules.ts';
import { applyOnScreen } from './agent.ts';
import type { FormQuestion, NaverForm } from './form.ts';
import { holdForActivity, locateForm, type FormPlace } from './locate.ts';
import { describeProfile, fillTokens, GiveUp, profileFor, type Profile } from './profile.ts';
import type { Screen } from './screen.ts';

export const NAVER_STOPPED = 'naver_stopped';

const MAX_PAGES = 30;
const SENSITIVE = /주민\s*등록|주민\s*번호|계좌|비밀번호|여권|신분증|카드\s*번호|인증\s*(?:번호|코드)|일회용\s*비밀|OTP|password|CVC/i;

export const formPlanSchema = z.object({
  proceed: z.boolean(),
  needsActivity: z.boolean(),
  reason: z.string(),
  answers: z.array(z.object({ index: z.number().int(), options: z.array(z.number().int()), text: z.string() })),
});
export type FormPlan = z.infer<typeof formPlanSchema>;

export class NaverStopped extends Error {}

function consentAnswer(question: FormQuestion): number[] {
  const forPrize = /경품|당첨|추첨|이벤트/.test(question.description) && !/마케팅|광고|홍보/.test(question.description);
  const wanted = question.required || forPrize ? /^동의(?:합니다|함|$)/ : /동의하지|미동의|거부/;
  const at = question.options.findIndex((o) => wanted.test(o));
  if (at === -1 && question.required) throw new GiveUp('동의 항목을 고르지 못함');
  return at === -1 ? [] : [at];
}

async function answerVisible(form: NaverForm, plan: FormPlan, profile: Profile): Promise<void> {
  const answers = new Map(plan.answers.map((a) => [a.index, a]));
  const questions = await form.questions();
  if (questions.some((q) => SENSITIVE.test(q.title))) throw new GiveUp('민감정보 요구');
  for (const question of questions.filter((q) => q.visible)) {
    if (question.kind === 'consent') {
      await form.choose(question.index, consentAnswer(question));
      continue;
    }
    const answer = answers.get(question.index);
    const options = [...new Set(answer?.options ?? [])].filter((o) => o >= 0 && o < question.options.length);
    if (question.kind === 'choice' && options.length > 0) await form.choose(question.index, options);
    else if (question.kind === 'text' && answer?.text.trim()) await form.write(question.index, fillTokens(answer.text.trim(), profile));
    else if (question.required) throw new GiveUp(`답하지 못한 필수 문항: ${question.title.slice(0, 40)}`);
  }
}

export async function fillUntilSubmit(form: NaverForm, plan: FormPlan, profile: Profile): Promise<void> {
  for (let page = 0; page < MAX_PAGES; page++) {
    const before = JSON.stringify((await form.questions()).filter((q) => q.visible).map((q) => q.index));
    await answerVisible(form, plan, profile);
    const buttons = await form.buttons();
    if (buttons.includes('제출')) return;
    if (!buttons.includes('다음')) throw new GiveUp('다음 버튼을 찾지 못함');
    await form.press('다음');
    const after = JSON.stringify((await form.questions()).filter((q) => q.visible).map((q) => q.index));
    if (before === after && before !== '[]') throw new GiveUp('다음 쪽으로 넘어가지 못함');
  }
  throw new GiveUp('쪽이 너무 많음');
}

export async function planForm(ctx: Context, form: NaverForm, profile: Profile, event: EventRow, notice: string): Promise<FormPlan> {
  return ctx.ask({
    engine: 'codex',
    task: 'naver',
    prompt: renderPrompt('naver', {
      NOW: kstDateTime(ctx.now()),
      PROFILE: describeProfile(profile),
      EVENT: JSON.stringify({ title: event.title, organizer: event.organizer, prize: event.prize, introducedAt: ctx.store.introducedAt(event.id) }),
      NOTICE: JSON.stringify(notice),
      INTRO: JSON.stringify(await form.intro()),
      QUESTIONS: JSON.stringify((await form.questions()).map(({ visible: _, ...q }) => q)),
    }),
    schema: formPlanSchema,
    web: true,
    timeoutMs: 8 * 60_000,
  });
}

export async function applyForm(ctx: Context, form: NaverForm, profile: Profile, event: EventRow, place: FormPlace & { url: string }): Promise<void> {
  const { store } = ctx;
  const opened = await form.open(place.url);
  if (opened === 'login') throw new NaverStopped('네이버 로그인이 풀림');
  if (opened === 'blocked') throw new NaverStopped('네이버가 추가 확인을 요구함');
  if (opened === 'already') return store.transition(event.id, 'applied', '기존 응모', { applied_at: ctx.now().toISOString() });
  if (opened === 'closed') return store.transition(event.id, 'skipped', '마감됨');
  if (opened !== 'answering') return store.transition(event.id, 'failed', '폼을 열지 못함');

  try {
    const allowed = profileFor(event, place.url, profile);
    const plan = await planForm(ctx, form, allowed, event, place.notice);
    if (plan.needsActivity) return void holdForActivity(ctx, event.id);
    if (!plan.proceed) return store.transition(event.id, 'skipped', plan.reason.slice(0, 200));
    await fillUntilSubmit(form, plan, allowed);
  } catch (err) {
    if (!(err instanceof GiveUp)) throw err;
    return store.transition(event.id, 'failed', err.message);
  }

  store.transition(event.id, 'submitting', null);
  const result = await form.submit();
  if (result === 'done' || result === 'already') store.transition(event.id, 'applied', '네이버폼 제출 완료', { applied_at: ctx.now().toISOString() });
  else store.transition(event.id, 'unknown', '제출 완료 화면을 확인하지 못함');
  if (result === 'blocked') throw new NaverStopped('제출 중 네이버가 추가 확인을 요구함');
}

export async function nextNaverEvent(ctx: Context): Promise<{ event: EventRow; place: FormPlace } | null> {
  const today = ctx.store.changesSince(kstDayStart(ctx.now())).filter((c) => c.to_status === 'submitting').length;
  if (today >= ctx.settings.naverPerDay) return null;
  const waiting = ctx.store
    .byStatus('naver_wait')
    .filter((e) => e.entry_url && !expiresTooSoon(e.deadline_at ? new Date(e.deadline_at) : null, ctx.now(), 0))
    .sort(byDeadline);
  const event = waiting[0];
  return event ? { event, place: await locateForm(ctx, event) } : null;
}

export interface Tools {
  form(work: (form: NaverForm) => Promise<void>): Promise<void>;
  screen(work: (screen: Screen) => Promise<void>): Promise<void>;
}

export async function applyNext(ctx: Context, profile: Profile, tools: Tools): Promise<void> {
  for (const event of ctx.store.byStatus('submitting')) ctx.store.transition(event.id, 'unknown', '제출 도중 끊김');
  if (ctx.store.getMeta(NAVER_STOPPED) === 'true') return;
  const next = await nextNaverEvent(ctx);
  if (!next) return;
  const { event, place } = next;
  try {
    const { url, notice } = place;
    if (url) await tools.form((form) => applyForm(ctx, form, profile, event, { url, notice }));
    if (ctx.store.get(event.id).status === 'naver_wait') await tools.screen((screen) => applyOnScreen(ctx, screen, profile, event));
    const { status, decision_reason: reason } = ctx.store.get(event.id);
    ctx.log(`${event.id} 네이버 신청 ${status} ${reason ?? ''}`);
  } catch (err) {
    if (err instanceof NaverStopped) ctx.store.setMeta(NAVER_STOPPED, 'true');
    else if (!isExhausted(err) && ctx.store.get(event.id).status === 'naver_wait') ctx.store.transition(event.id, 'failed', '신청 중 오류');
    throw err;
  }
}
