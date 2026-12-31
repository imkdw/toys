const HOUR = 3_600_000;
const KST_OFFSET = 9 * HOUR;

export const hours = (n: number): number => n * HOUR;
export const days = (n: number): number => n * 24 * HOUR;
export const UNDATED_EVENT_WINDOW = days(7);

export function kstDate(date: Date): string {
  return new Date(date.getTime() + KST_OFFSET).toISOString().slice(0, 10);
}

export function kstDateTime(date: Date): string {
  return new Date(date.getTime() + KST_OFFSET).toISOString().slice(0, 16).replace('T', ' ');
}

export function kstDayStart(date: Date): Date {
  return new Date(`${kstDate(date)}T00:00:00+09:00`);
}

export function parseDeadline(value: string | null): Date | null {
  if (!value) return null;
  const text = value.trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(text);
  const parsed = new Date(dateOnly ? `${text}T23:59:59+09:00` : hasZone ? text : `${text}+09:00`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function slackTs(date: Date): string {
  return (date.getTime() / 1000).toFixed(6);
}

export function byDeadline(a: { deadline_at: string | null }, b: { deadline_at: string | null }): number {
  if (!a.deadline_at) return b.deadline_at ? 1 : 0;
  if (!b.deadline_at) return -1;
  return Date.parse(a.deadline_at) - Date.parse(b.deadline_at);
}
