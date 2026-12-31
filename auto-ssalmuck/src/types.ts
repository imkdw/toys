import { z } from 'zod';

export const UNKNOWN = '미확인';

export const WORKERS = ['피클', '뮤즈', '버드'] as const;
export type Worker = (typeof WORKERS)[number];

export const INFO_FIELDS = [
  'name', 'phone', 'email', 'birthdate', 'address', 'sns_account', 'id_number', 'bank_account', 'password', 'other',
] as const;
export type InfoField = (typeof INFO_FIELDS)[number];

export const INFO_LABEL: Record<InfoField, string> = {
  name: '이름',
  phone: '연락처',
  email: '이메일',
  birthdate: '생년월일',
  address: '주소',
  sns_account: 'SNS 계정',
  id_number: '주민번호',
  bank_account: '계좌',
  password: '비밀번호',
  other: '기타 정보',
};

export const candidateSchema = z.object({
  title: z.string(),
  organizer: z.string(),
  officialUrl: z.string(),
  sourceUrl: z.string().nullable(),
  prize: z.string(),
  winnerCount: z.number().nullable(),
  deadline: z.string().nullable(),
  requiredInfo: z.array(z.enum(INFO_FIELDS)),
  loginProvider: z.string().nullable(),
  purchaseRequired: z.boolean().nullable(),
  evidence: z.string(),
});
export type Candidate = z.infer<typeof candidateSchema>;

export const candidateListSchema = z.object({ events: z.array(candidateSchema) });

export const HUMAN_STEPS = [
  'identity_verification', 'captcha', 'signup', 'login', 'address', 'sns_activity', 'marketing_consent', 'third_party_consent',
  'app_only', 'opinion_writing', 'uncertain',
] as const;
export type HumanStep = (typeof HUMAN_STEPS)[number];

export const HUMAN_STEP_LABEL: Record<HumanStep, string> = {
  identity_verification: '본인인증',
  captcha: '캡차',
  signup: '회원가입',
  login: '로그인',
  address: '주소 입력',
  sns_activity: 'SNS 활동',
  marketing_consent: '마케팅 수신 동의',
  third_party_consent: '제3자 제공 동의',
  app_only: '앱에서만 응모 가능',
  opinion_writing: '소감/설문 작성',
  uncertain: '정보 불확실',
};

export const REJECT_REASONS = [
  'impersonation', 'sensitive_info', 'forced_app_install', 'automation_prohibited', 'unclear_prize_or_organizer', 'expired',
  'purchase_required', 'daily_attendance', 'page_unavailable',
  'naver_login', 'extra_cost', 'out_of_area', 'ineligible', 'attendance_required', 'judged_entry', 'report_reward', 'in_game', 'business_only', 'prior_activity',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export const REJECT_LABEL: Record<RejectReason, string> = {
  impersonation: '사칭 의심',
  sensitive_info: '민감정보 요구',
  forced_app_install: '앱 설치 강제',
  automation_prohibited: '자동화 응모 금지',
  unclear_prize_or_organizer: '경품이나 주최사 불명',
  expired: '마감됨',
  purchase_required: '구매 필요',
  daily_attendance: '매일 참여형',
  page_unavailable: '페이지 없음',
  naver_login: '네이버 로그인 필수',
  extra_cost: '추가 비용 발생',
  out_of_area: '서울 2호선 밖',
  ineligible: '참가 자격 없음',
  attendance_required: '직접 참석 필요',
  judged_entry: '작품/제안 심사형 공모',
  report_reward: '신고/제보 포상금',
  in_game: '게임 안에서만 참여',
  business_only: '기업/사업자 대상 영업',
  prior_activity: '사전 활동 필요',
};

export const verdictSchema = z.object({
  verdict: z.enum(['approve', 'human', 'reject']),
  reason: z.string(),
  videoRequired: z.boolean(),
  videoPlace: z.enum(['none', 'file', 'blog', 'social']),
  rewardKind: z.enum(['cash', 'voucher', 'points', 'product', 'subscription', 'lol', 'maplestory', 'store_credit', 'baby_product', 'sample', 'book', 'fan_item', 'no_value', 'other_game', 'other']),
  officialConfirmed: z.boolean(),
  officialSource: z.string().nullable(),
  entryUrl: z.string().nullable(),
  humanSteps: z.array(z.enum(HUMAN_STEPS)),
  rejectReasons: z.array(z.enum(REJECT_REASONS)),
  requiredInfo: z.array(z.enum(INFO_FIELDS)),
  consents: z.array(z.string()),
  winnerCount: z.number().nullable(),
  deadline: z.string().nullable(),
  prizeValueWon: z.number().nullable(),
  eventKind: z.enum(['product_trial', 'restaurant_trial', 'survey_panel', 'other']),
  taxBurden: z.enum(['none', 'organizer', 'winner', 'unstated']),
  title: z.string().nullable(),
  organizer: z.string().nullable(),
  prize: z.string().nullable(),
});
export type Verdict = z.infer<typeof verdictSchema>;

export const STATUSES = [
  'found', 'rejected', 'approved', 'publishing', 'queued', 'needs_human', 'applied', 'failed', 'unknown', 'skipped', 'won', 'lost', 'naver_wait', 'submitting',
] as const;
export type Status = (typeof STATUSES)[number];

export const STATUS_LABEL: Record<Status, string> = {
  found: '검수 대기',
  rejected: '제외',
  approved: '게시 대기',
  publishing: '게시 중',
  queued: '응모 대기',
  needs_human: '확인 필요',
  applied: '응모 완료',
  failed: '실패',
  unknown: '결과 없음',
  skipped: '건너뜀',
  won: '당첨',
  lost: '미당첨',
  naver_wait: '네이버 보관',
  submitting: '제출 중',
};

export interface EventRow {
  id: string;
  title: string;
  organizer: string;
  canonical_url: string;
  fingerprint: string;
  prize: string;
  winner_count: number | null;
  deadline_at: string | null;
  required_info: InfoField[];
  login_provider: string | null;
  status: Status;
  score: number | null;
  decision_reason: string | null;
  official_source: string | null;
  entry_url: string | null;
  video_required: number;
  express: number;
  attempt: number;
  verify_attempts: number;
  worker: Worker | null;
  queue_ts: string | null;
  last_reply_ts: string | null;
  queued_at: string | null;
  applied_at: string | null;
  created_at: string;
  updated_at: string;
}
