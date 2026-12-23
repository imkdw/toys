import type { SlackMessage } from '../shared/slack.ts';
import { escapeText, plainText } from '../shared/slack.ts';
import { kstDateTime } from '../shared/time.ts';
import type { EventRow } from '../types.ts';

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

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

const reasonHas = (event: EventRow, label: string): boolean => (event.decision_reason ?? '').startsWith(label);

const opening = (event: EventRow): string => `응모 요청 ${event.id}${event.attempt > 1 ? ` ${event.attempt}회차` : ''} `;

export function queueMessage(event: EventRow): string {
  const link = escapeText(event.canonical_url).replaceAll('|', '%7C');
  return `${opening(event)}<${link}|${escapeText(clip(event.title, 40))}>${shortDeadline(event)}${reasonHas(event, '공식 여부 확인') ? ' [공식 확인]' : ''}`;
}

export function findPosted(messages: SlackMessage[], managerId: string, event: EventRow): string | null {
  const head = `${opening(event)}http`;
  return messages.find((m) => m.user === managerId && plainText(m.text ?? '').startsWith(head))?.ts ?? null;
}

export type PickleOutcome = 'applied' | 'needs_human' | 'failed';

const OUTCOME: Record<string, PickleOutcome> = { APPLIED: 'applied', NEEDS_HUMAN: 'needs_human', FAILED: 'failed' };

export function parseResult(text: string): { id: string; outcome: PickleOutcome; note: string } | null {
  const line = plainText(text).split('\n')[0]!.replace(/`/g, '').trim();
  const match = /^RESULT (EVT-\d{6,}) (APPLIED|NEEDS_HUMAN|FAILED)(?:\s+(.*))?$/.exec(line);
  return match ? { id: match[1]!, outcome: OUTCOME[match[2]!]!, note: (match[3] ?? '').slice(0, 200) } : null;
}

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
