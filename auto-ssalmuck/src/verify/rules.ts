import { hours, parseDeadline } from '../shared/time.ts';
import {
  HUMAN_STEP_LABEL, REJECT_LABEL, type Candidate, type EventRow, type InfoField, type RejectReason, type Verdict,
} from '../types.ts';

const LEFT_TO_APPLICANT: readonly RejectReason[] = ['naver_login', 'unclear_prize_or_organizer', 'daily_attendance'];
const FORBIDDEN_FIELDS: readonly InfoField[] = ['id_number', 'bank_account', 'password'];

export function expiresTooSoon(deadline: Date | null, now: Date, minHoursLeft: number): boolean {
  return deadline !== null && deadline.getTime() - now.getTime() <= hours(minHoursLeft);
}

export function prefilter(candidate: Candidate, deadline: Date | null, now: Date, minHoursLeft: number): string | null {
  if (!candidate.officialUrl.trim().toLowerCase().startsWith('https://')) return 'HTTPS 가 아닌 주소';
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
  status: 'approved' | 'rejected' | 'naver_wait';
  reason: string;
  score: number;
  deadline: Date | null;
  winnerCount: number | null;
  requiredInfo: InfoField[];
}

function tier(value: number, steps: readonly (readonly [number, number])[]): number {
  return steps.find(([min]) => value >= min)?.[1] ?? 0;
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
  const seenOnPage = verdict.officialConfirmed && verdict.requiredInfo.length > 0;
  const requiredInfo = [...new Set([...verdict.requiredInfo, ...(seenOnPage ? [] : event.required_info)])];
  const base = {
    deadline,
    winnerCount,
    requiredInfo,
    score: scoreOf({ winnerCount, fieldCount: requiredInfo.length, prizeValueWon: verdict.prizeValueWon, deadline, now }),
  };
  const note = verdict.reason.replace(/\s+/g, ' ').trim().slice(0, 200);
  const withNote = (labels: string[]): string => [...new Set(labels), ...(note ? [note] : [])].join(' / ');

  const needsNaver = verdict.rejectReasons.includes('naver_login') || /naver|네이버/i.test(event.login_provider ?? '');
  const rejects = verdict.rejectReasons.filter((r) => !LEFT_TO_APPLICANT.includes(r)).map((r) => REJECT_LABEL[r]);
  if (requiredInfo.some((f) => FORBIDDEN_FIELDS.includes(f))) rejects.push(REJECT_LABEL.sensitive_info);
  const tax = taxProblem(verdict);
  if (tax) rejects.push(tax);
  for (const step of ['sns_activity', 'app_only'] as const) if (verdict.humanSteps.includes(step)) rejects.push(HUMAN_STEP_LABEL[step]);
  if (verdict.eventKind === 'other' && !needsNaver && requiredInfo.includes('sns_account')) rejects.push(HUMAN_STEP_LABEL.sns_activity);
  if (expiresTooSoon(deadline, now, minHoursLeft)) rejects.push('마감이 지났거나 임박함');
  const rejectedOutright = verdict.verdict === 'reject' && verdict.rejectReasons.length === 0;
  if (rejectedOutright || rejects.length > 0) return { ...base, status: 'rejected', reason: withNote(rejects) };

  if (needsNaver) return { ...base, status: 'naver_wait', reason: withNote([REJECT_LABEL.naver_login]) };

  const work = verdict.humanSteps.map((s) => HUMAN_STEP_LABEL[s]);
  if (!verdict.officialConfirmed) work.unshift(pageRead ? '공식 여부 확인' : '응모 페이지 확인');
  if (verdict.rejectReasons.includes('daily_attendance')) work.push(REJECT_LABEL.daily_attendance);
  if (event.login_provider) work.push(`${event.login_provider} 로그인`);
  return { ...base, status: 'approved', reason: withNote(work.length > 0 ? work : ['단순 응모']) };
}
