import type { SlackMessage } from '../shared/slack.ts';
import { escapeText, plainText } from '../shared/slack.ts';
import { kstDateTime } from '../shared/time.ts';
import type { SurveyOutcome } from '../db/surveys.ts';
import type { EventRow } from '../types.ts';

export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

export function shortReason(event: EventRow): string {
  const parts = (event.decision_reason ?? '').replace(/\s+/g, ' ').trim().split(' / ');
  const sentence = parts.findIndex((p) => p.length > 20);
  const labels = sentence === -1 ? parts : parts.slice(0, sentence);
  return labels.filter(Boolean).slice(0, 4).join(', ') || clip(parts[0] ?? '', 60) || '이유 없음';
}

function shortDeadline(event: EventRow): string {
  if (!event.deadline_at) return '';
  const [date, time] = kstDateTime(new Date(event.deadline_at)).split(' ');
  return ` ~${date!.slice(5).replace('-', '/')}${time === '23:59' ? '' : ` ${time}`}`;
}

const opening = (event: EventRow): string => `응모 요청 ${event.id}${event.attempt > 1 ? ` ${event.attempt}회차` : ''} `;

export function queueMessage(event: EventRow): string {
  const link = escapeText(event.canonical_url).replaceAll('|', '%7C');
  const restriction = event.official_source ? '' : ' [공식 미확인 · 전화번호만 허용]';
  const prize = escapeText(clip(event.prize, 50));
  return `${opening(event)}<${link}|${escapeText(clip(event.title, 40))}>${shortDeadline(event)} · ${prize}${event.video_required ? ' [영상 제출]' : ''}${restriction}`;
}

export function findPosted(messages: SlackMessage[], managerId: string, event: EventRow): string | null {
  const head = `${opening(event)}http`;
  return messages.find((m) => m.user === managerId && plainText(m.text ?? '').startsWith(head))?.ts ?? null;
}

export type PickleOutcome = 'applied' | 'needs_human' | 'failed';

const OUTCOME: Record<string, PickleOutcome> = { APPLIED: 'applied', NEEDS_HUMAN: 'needs_human', FAILED: 'failed' };

export function parseResult(text: string): { id: string; outcome: PickleOutcome; note: string } | null {
  const line = firstLine(text);
  const match = /^RESULT (EVT-\d{6,}) (APPLIED|NEEDS_HUMAN|FAILED)(?:\s+(.*))?$/.exec(line);
  return match ? { id: match[1]!, outcome: OUTCOME[match[2]!]!, note: (match[3] ?? '').slice(0, 200) } : null;
}

const firstLine = (text: string): string => plainText(text).split('\n')[0]!.replace(/`/g, '').trim();

const idAfter = (word: string, text: string): string | null =>
  new RegExp(`^${word} (EVT-\\d{6,})(?:\\s|$)`).exec(firstLine(text))?.[1] ?? null;

export const parseStart = (text: string): string | null => idAfter('START', text);
export const parseHandoff = (text: string): string | null => idAfter('HANDOFF', text);

const SURVEY_OUTCOME: Record<string, SurveyOutcome> = { DONE: 'done', NONE: 'none', STOP: 'stop' };

export function parseSurvey(text: string): { id: string; outcome: SurveyOutcome; note: string } | null {
  const line = firstLine(text);
  const match = /^SURVEY (EVT-\d{6,}) (DONE|NONE|STOP)(?:\s+(.*))?$/.exec(line);
  return match ? { id: match[1]!, outcome: SURVEY_OUTCOME[match[2]!]!, note: (match[3] ?? '').slice(0, 200) } : null;
}

export type ReplyKind = 'failed' | 'needs_human' | 'handoff' | 'panel' | 'none' | 'stop';

const REPLY_KIND: Record<string, ReplyKind> = {
  실패: 'failed',
  '확인 필요': 'needs_human',
  넘김: 'handoff',
  '설문 패널': 'panel',
  없음: 'none',
  중단: 'stop',
};

export function parseReply(text: string): { kind: ReplyKind; note: string } | null {
  const match = /^(실패|확인 필요|넘김|설문 패널|없음|중단)(?:[\s:,/.-]+(.*))?$/.exec(firstLine(text).normalize('NFC'));
  return match ? { kind: REPLY_KIND[match[1]!]!, note: (match[2] ?? '').slice(0, 200) } : null;
}

const DONE_EMOJI: readonly string[] = ['white_check_mark', 'heavy_check_mark', 'ballot_box_with_check'];

export const isChecked = (message: SlackMessage, users: readonly string[]): boolean =>
  (message.reactions ?? []).some((r) => DONE_EMOJI.includes(r.name) && (r.users ?? []).some((u) => users.includes(u)));

export type OwnerCommand = 'applied' | 'skipped' | 'retry' | 'won' | 'lost';

const COMMANDS: Record<string, OwnerCommand> = {
  완료: 'applied',
  건너뛰기: 'skipped',
  다시: 'retry',
  당첨: 'won',
  미당첨: 'lost',
  꽝: 'lost',
};

export function parseCommand(text: string): OwnerCommand | null {
  return COMMANDS[plainText(text).normalize('NFC').trim().replace(/[.!]+$/, '')] ?? null;
}
