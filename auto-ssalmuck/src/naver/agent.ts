import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Context } from '../context.ts';
import { renderPrompt } from '../prompts.ts';
import { kstDateTime } from '../shared/time.ts';
import type { EventRow } from '../types.ts';
import { safeDestination, sameDestination } from '../verify/destination.ts';
import { readableUrl } from '../verify/page.ts';
import { NaverStopped } from './apply.ts';
import { describeProfile, fillTokens, hideProfile, profileFor, type Profile } from './profile.ts';
import type { Screen, ScreenElement, ScreenView } from './screen.ts';

const MAX_TURNS = 25;
const MAX_IDLE = 3;
const IDLE_MS = 3_000;
const FORBIDDEN_CLICK = /로그아웃|logout|결제|구매하기|주문하기|송금|충전하기|탈퇴|본인\s*인증|휴대폰\s*인증|계좌/i;
const FORBIDDEN_FIELD = /주민\s*(?:등록|번호)|계좌|비밀번호|여권|카드\s*번호|인증\s*(?:번호|코드)|신분증|OTP|CVC|password/i;
const FORBIDDEN_PLACE = /^https:\/\/([\w-]+\.)*(pay|mail|order|orders|bill|talk|cafe24pay)\.naver\.com\/|^https:\/\/nid\.naver\.com\/user2\/(?!.*oauth)/;
const PUBLIC_WRITING = /^https:\/\/([\w-]+\.)*(blog|cafe|post|tv)\.naver\.com\//;
const CAPTCHA = /자동입력 방지|보안문자|로봇이 아닙니다|captcha/i;

export const agentTurnSchema = z.object({
  note: z.string(),
  status: z.enum(['continue', 'applied', 'already', 'give_up']),
  actions: z.array(
    z.object({
      type: z.enum(['click', 'write', 'select', 'open', 'capture', 'attach']),
      ref: z.number().int(),
      text: z.string(),
      final: z.boolean(),
    }),
  ),
});
export type AgentTurn = z.infer<typeof agentTurnSchema>;
type Action = AgentTurn['actions'][number];

function guard(action: Action, element: ScreenElement | undefined, view: ScreenView, visited: Set<string>): void {
  if (action.type === 'open') {
    const known = visited.has(action.text) || [view.text, ...view.elements.map((e) => e.href)].some((s) => s.includes(action.text)) || PUBLIC_WRITING.test(action.text);
    if (!safeDestination(action.text) || /logout/i.test(action.text) || FORBIDDEN_PLACE.test(action.text) || !known) throw new Error('열 수 없는 주소');
    return;
  }
  if (action.type === 'capture') return;
  if (!element) throw new Error('없는 요소 번호');
  if (action.type === 'click' && FORBIDDEN_CLICK.test(`${element.label} ${element.href}`)) throw new Error('누를 수 없는 버튼');
  if (action.type === 'write' && (FORBIDDEN_FIELD.test(`${element.kind} ${element.label}`) || (PUBLIC_WRITING.test(view.url) && action.text.includes('[[')))) throw new Error('쓸 수 없는 칸');
}

async function perform(screen: Screen, action: Action, profile: Profile | null): Promise<string> {
  if (action.type === 'click') await screen.click(action.ref);
  else if (action.type === 'open') await screen.open(action.text);
  else if (action.type === 'select') await screen.select(action.ref, action.text);
  else if (action.type === 'capture') await screen.capture();
  else if (action.type === 'attach') await screen.attach(action.ref);
  else if (!(await screen.write(action.ref, profile ? fillTokens(action.text, profile) : action.text))) return '입력값이 다르게 들어감';
  return '됨';
}

export async function applyOnScreen(ctx: Context, screen: Screen, profile: Profile, event: EventRow): Promise<void> {
  const { store } = ctx;
  let submitted = false;
  let enteredPersonalData = false;
  const finish = (status: 'applied' | 'failed' | 'unknown', reason: string): void =>
    store.transition(event.id, status, hideProfile(reason, profile).slice(0, 200), status === 'applied' ? { applied_at: ctx.now().toISOString() } : {});
  const giveUp = (reason: string): void => finish(submitted ? 'unknown' : 'failed', reason);

  const history: string[] = [];
  let idle = 0;
  const visited = new Set([event.canonical_url, readableUrl(event.canonical_url)]);
  await screen.open(readableUrl(event.canonical_url));
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const view = await screen.view();
    visited.add(view.url);
    const onNaver = /^https:\/\/([\w-]+\.)*naver\.com\//.test(view.url);
    if (/^https:\/\/nid\.naver\.com\/nidlogin/.test(view.url)) {
      if (submitted) giveUp('제출 뒤 로그인이 풀림');
      throw new NaverStopped('네이버 로그인이 풀림');
    }
    if (CAPTCHA.test(view.elements.map((e) => e.label).join(' '))) {
      giveUp('캡차');
      if (onNaver) throw new NaverStopped('네이버가 추가 확인을 요구함');
      return;
    }
    if (!safeDestination(view.url) || FORBIDDEN_PLACE.test(view.url)) return giveUp('허용하지 않는 화면으로 이동함');

    const matched = sameDestination(event.entry_url, view.url);
    const allowed = matched ? profileFor(event, view.url, profile) : null;
    const snapshot = JSON.stringify(view);
    const masked = hideProfile(snapshot, profile);
    const plan = await ctx.ask({
      engine: 'codex',
      task: 'naver',
      prompt: renderPrompt('naver-screen', {
        NOW: kstDateTime(ctx.now()),
        PROFILE: allowed ? describeProfile(allowed) : '{"tokens":[],"facts":[]}',
        EVENT: JSON.stringify({ title: event.title, organizer: event.organizer, prize: event.prize, note: event.decision_reason, introducedAt: store.introducedAt(event.id) }),
        HISTORY: hideProfile(JSON.stringify(history.slice(-40)), profile),
        SCREEN: masked,
        VISITED: hideProfile(JSON.stringify([...visited].slice(-10)), profile),
        SUBMITTED: String(submitted),
      }),
      schema: agentTurnSchema,
      web: true,
      timeoutMs: 5 * 60_000,
    });
    if (plan.status === 'already') return finish('applied', '기존 응모');
    if (plan.status === 'applied') return submitted ? finish('applied', plan.note) : giveUp('제출 기록 없이 끝남');
    if (plan.status === 'give_up') return giveUp(plan.note);
    if (plan.actions.length === 0) {
      if (++idle > MAX_IDLE) return giveUp(plan.note);
      await sleep(IDLE_MS);
      continue;
    }

    for (const action of plan.actions) {
      const element = view.elements.find((e) => e.ref === action.ref);
      ctx.log(`${event.id} ${action.type} ${hideProfile(element?.label ?? '', profile).slice(0, 30)}${action.final ? ' (제출)' : ''}`);
      const label = `${action.type} ${element?.label.slice(0, 40) ?? ''} ${action.text.slice(0, 80)}`.trim();
      try {
        guard(action, element, view, visited);
        if (action.type === 'capture' && (enteredPersonalData || snapshot !== masked || !event.official_source)) return giveUp('개인정보 노출 우려가 있는 캡처');
        if (action.type === 'attach' && (!matched || !event.official_source)) return giveUp('첨부 수신처 미확인');
        if (action.type === 'write' && (hideProfile(action.text, profile) !== action.text || (!allowed && action.text.includes('[[')))) {
          throw new Error('허용되지 않은 개인정보 입력');
        }
        if (action.type === 'write' && action.text.includes('[[')) {
          if (view.elements.some((e) => /input|textarea/i.test(e.kind) && FORBIDDEN_FIELD.test(`${e.kind} ${e.label}`))) {
            return giveUp('민감정보 요구');
          }
          enteredPersonalData = true;
        }
        if (action.final) {
          if (!submitted) store.transition(event.id, 'submitting', null);
          submitted = true;
        }
        history.push(`${label}: ${await perform(screen, action, allowed)}`);
      } catch (err) {
        history.push(`${label}: 실패 ${(err as Error).message}`);
        break;
      }
      if (action.type === 'click' || action.type === 'open') break;
    }
  }
  giveUp('단계가 너무 많음');
}
