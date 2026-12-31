import { MISSING_SOURCE, SOURCE_REVIEW } from '../db/repository.ts';
import { isEventhouse, safeDestination } from './destination.ts';
import { hours, parseDeadline } from '../shared/time.ts';
import {
  HUMAN_STEP_LABEL, REJECT_LABEL, UNKNOWN, type Candidate, type EventRow, type HumanStep, type InfoField, type Verdict,
} from '../types.ts';

const NAVER_ONLY_LOGIN = /^(?:네이버|naver)\s*(?:로그인|계정|아이디|id|폼|블로그|카페)?$/i;
const FORBIDDEN_FIELDS: readonly InfoField[] = ['id_number', 'bank_account'];

export function expiresTooSoon(deadline: Date | null, now: Date, minHoursLeft: number): boolean {
  return deadline !== null && deadline.getTime() - now.getTime() <= hours(minHoursLeft);
}

export function prefilter(candidate: Candidate, deadline: Date | null, now: Date, minHoursLeft: number): string | null {
  if (!candidate.officialUrl.trim().toLowerCase().startsWith('https://')) return 'HTTPS 가 아닌 주소';
  if (!safeDestination(candidate.officialUrl)) return '의심스러운 응모 주소';
  if (candidate.purchaseRequired) return REJECT_LABEL.purchase_required;
  if (expiresTooSoon(deadline, now, minHoursLeft)) return '마감이 지났거나 임박함';
  return null;
}

const TAX_FREE_LIMIT_WON = 50_000;

function taxProblem(verdict: Verdict): string | null {
  if (verdict.taxBurden === 'winner') return '제세공과금 본인 부담';
  const taxable = verdict.prizeValueWon === null || verdict.prizeValueWon > TAX_FREE_LIMIT_WON;
  if (verdict.eventKind === 'product_trial' && verdict.taxBurden === 'unstated' && taxable) return '제세공과금 부담 주체 미확인';
  return null;
}

export interface Decision {
  status: 'approved' | 'rejected';
  reason: string;
  score: number;
  deadline: Date | null;
  winnerCount: number | null;
  requiredInfo: InfoField[];
  videoRequired: boolean;
}

function tier(value: number, steps: readonly (readonly [number, number])[]): number {
  return steps.find(([min]) => value >= min)?.[1] ?? 0;
}

const STEP_COST: Partial<Record<HumanStep, number>> = {
  identity_verification: 20, captcha: 15, signup: 8, opinion_writing: 5, login: 3, address: 2,
};
const UNOFFICIAL_COST = 5;
const PANEL_SCORE = 45;

export function worthOf(base: number, verdict: Pick<Verdict, 'humanSteps' | 'eventKind'>, confirmed: boolean): number {
  if (verdict.eventKind === 'survey_panel') return PANEL_SCORE;
  const cost = [...new Set(verdict.humanSteps)].reduce((sum, step) => sum + (STEP_COST[step] ?? 0), 0);
  return Math.max(0, base - cost - (confirmed ? 0 : UNOFFICIAL_COST));
}

export function scoreOf(input: {
  winnerCount: number | null;
  fieldCount: number;
  prizeValueWon: number | null;
  deadline: Date | null;
  now: Date;
}): number {
  const winners = tier(input.winnerCount ?? 0, [[1000, 40], [300, 32], [100, 24], [30, 16], [10, 10], [1, 5]]);
  const fields = Math.max(0, 25 - Math.max(0, input.fieldCount - 1) * 6);
  const prize = tier(input.prizeValueWon ?? 0, [[50_000, 20], [20_000, 16], [10_000, 12], [4_000, 8], [1, 4]]);
  const daysLeft = input.deadline ? (input.deadline.getTime() - input.now.getTime()) / hours(24) : Infinity;
  const urgency = daysLeft <= 2 ? 15 : daysLeft <= 5 ? 11 : daysLeft <= 10 ? 7 : daysLeft <= 20 ? 3 : 0;
  return winners + fields + prize + urgency;
}

export function decide(event: EventRow, verdict: Verdict, now: Date, minHoursLeft: number, pageRead: boolean): Decision {
  const deadline = parseDeadline(verdict.deadline) ?? (event.deadline_at ? new Date(event.deadline_at) : null);
  const winnerCount = verdict.winnerCount === null ? event.winner_count : Math.max(0, Math.round(verdict.winnerCount));
  const confirmed = verdict.officialConfirmed && !!verdict.officialSource && safeDestination(verdict.officialSource);
  const seenOnPage = confirmed && verdict.requiredInfo.length > 0;
  const requiredInfo = [...new Set([...verdict.requiredInfo, ...(seenOnPage ? [] : event.required_info)])];
  const base = {
    deadline,
    winnerCount,
    requiredInfo,
    videoRequired: verdict.videoRequired || verdict.videoPlace !== 'none',
    score: worthOf(scoreOf({ winnerCount, fieldCount: requiredInfo.length, prizeValueWon: verdict.prizeValueWon, deadline, now }), verdict, confirmed),
  };
  const note = verdict.reason.replace(/\s+/g, ' ').trim().slice(0, 200);
  const withNote = (labels: string[]): string => [...new Set(labels), ...(note ? [note] : [])].join(' / ');

  const rejects = verdict.rejectReasons
    .filter((r) => r !== 'daily_attendance' && !(r === 'automation_prohibited' && verdict.eventKind === 'survey_panel'))
    .map((r) => REJECT_LABEL[r]);
  if (verdict.humanSteps.includes('marketing_consent')) rejects.push('마케팅 수신 동의 필수');
  if (verdict.humanSteps.includes('uncertain')) rejects.push('참여 조건 미확인');
  if (isEventhouse(verdict.officialSource ?? '') || isEventhouse(verdict.entryUrl ?? '')) rejects.push('소개 사이트는 응모처가 아님');
  if (!confirmed && (isEventhouse(event.canonical_url) || event.decision_reason === SOURCE_REVIEW)) rejects.push('공식 공지 대조 실패');
  if (NAVER_ONLY_LOGIN.test(event.login_provider?.trim() ?? '')) rejects.push(REJECT_LABEL.naver_login);
  if (verdict.eventKind !== 'restaurant_trial' && ['other', 'other_game'].includes(verdict.rewardKind)) rejects.push('대상 보상 없음');
  if (verdict.eventKind !== 'restaurant_trial' && [verdict.prize?.trim() || UNKNOWN, event.prize].every((prize) => prize === UNKNOWN)) rejects.push('경품 미확인');
  if (verdict.eventKind !== 'restaurant_trial' && verdict.rewardKind === 'no_value') rejects.push('현금 가치 없는 실물');
  if (verdict.eventKind !== 'restaurant_trial' && verdict.rewardKind === 'store_credit') rejects.push('자사 전용 적립금/크레딧');
  if (verdict.eventKind !== 'restaurant_trial' && verdict.rewardKind === 'baby_product') rejects.push('유아용품');
  if (verdict.eventKind !== 'restaurant_trial' && verdict.rewardKind === 'sample') rejects.push('샘플/견본');
  if (verdict.eventKind !== 'restaurant_trial' && verdict.rewardKind === 'book') rejects.push('책');
  if (base.videoRequired) rejects.push('영상 제출 필수');
  if (!safeDestination(event.canonical_url) || !safeDestination(verdict.entryUrl ?? event.canonical_url)) rejects.push('의심스러운 응모 주소');
  if (!confirmed) {
    const organizer = (verdict.organizer || event.organizer).trim();
    if (!pageRead || !organizer || organizer === UNKNOWN) rejects.push('주최사 또는 응모 페이지 미확인');
    if (requiredInfo.some((field) => field !== 'phone') ||
        verdict.humanSteps.some((step) => ['address', 'signup', 'identity_verification', 'third_party_consent'].includes(step))) {
      rejects.push(MISSING_SOURCE);
    }
  }
  const passwordOutsideSignup = requiredInfo.includes('password') && !verdict.humanSteps.includes('signup');
  if (passwordOutsideSignup || requiredInfo.some((f) => FORBIDDEN_FIELDS.includes(f))) rejects.push(REJECT_LABEL.sensitive_info);
  const tax = taxProblem(verdict);
  if (tax) rejects.push(tax);
  for (const step of ['sns_activity', 'app_only'] as const) if (verdict.humanSteps.includes(step)) rejects.push(HUMAN_STEP_LABEL[step]);
  if (verdict.eventKind === 'other' && requiredInfo.includes('sns_account')) rejects.push(HUMAN_STEP_LABEL.sns_activity);
  if (expiresTooSoon(deadline, now, minHoursLeft)) rejects.push('마감이 지났거나 임박함');
  if (verdict.verdict === 'reject' && !verdict.rejectReasons.length && !rejects.length) rejects.push('응모 불가');
  if (rejects.length > 0) return { ...base, status: 'rejected', reason: withNote(rejects) };

  const work = verdict.humanSteps.map((s) => HUMAN_STEP_LABEL[s]);
  if (!confirmed) work.unshift('공식 미확인 · 전화번호만 허용');
  if (verdict.rejectReasons.includes('daily_attendance')) work.push(REJECT_LABEL.daily_attendance);
  if (event.login_provider) work.push(`${event.login_provider} 로그인`);
  return { ...base, status: 'approved', reason: withNote(work.length > 0 ? work : ['단순 응모']) };
}
