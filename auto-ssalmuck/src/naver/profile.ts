import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import type { EventRow } from '../types.ts';
import { sameDestination } from '../verify/destination.ts';

const FIELDS = {
  name: '이름',
  phone: '휴대폰 번호 (010-0000-0000)',
  email: '이메일',
  address: '배송 주소',
  birth: '생년월일 (1990-01-31)',
  gender: '성별',
  region: '사는 시/구',
  job: '직업',
} as const;
type Field = keyof typeof FIELDS;

const profileSchema = z.object({
  name: z.string().min(1),
  phone: z.string().regex(/^01\d-\d{3,4}-\d{4}$/),
  email: z.string(),
  address: z.string(),
  birth: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/),
  gender: z.string(),
  region: z.string(),
  job: z.string(),
});
export type Profile = z.infer<typeof profileSchema>;

const PRIVATE: readonly Field[] = ['name', 'phone', 'email', 'address', 'birth'];

export function loadProfile(path: string): Profile | null {
  try {
    return profileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return null;
  }
}

export async function askProfile(path: string): Promise<void> {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const answers: Record<string, string> = {};
  for (const [field, label] of Object.entries(FIELDS)) answers[field] = (await input.question(`${label}: `)).trim();
  input.close();
  answers.phone = (answers.phone ?? '').replace(/\D/g, '').replace(/^(\d{3})(\d{3,4})(\d{4})$/, '$1-$2-$3');
  writeFileSync(path, JSON.stringify(profileSchema.parse(answers)), { mode: 0o600 });
}

export function describeProfile(profile: Profile): string {
  const tokens = PRIVATE.filter((f) => profile[f]).map((f) => `[[${f}]] = ${FIELDS[f].replace(/ \(.*/, '')}`);
  const age = profile.birth ? [`출생연도 ${profile.birth.slice(0, 4)}`] : [];
  const open = (['gender', 'region', 'job'] as const).filter((f) => profile[f]).map((f) => `${FIELDS[f]} ${profile[f]}`);
  return JSON.stringify({ tokens, facts: [...age, ...open] });
}

export function hideProfile(text: string, profile: Profile): string {
  const forms = PRIVATE.filter((f) => profile[f]).flatMap((f) => [profile[f], profile[f].replaceAll('-', '')].map((value) => [value, `[[${f}]]`] as const));
  return forms.reduce((masked, [value, token]) => masked.replaceAll(value, token), text);
}

export class GiveUp extends Error {}

export function profileFor(event: EventRow, url: string, profile: Profile): Profile {
  if (!sameDestination(event.entry_url, url)) throw new GiveUp('검수한 입력 주소와 다름');
  const allowed = (key: Field): boolean => {
    if (key === 'phone') return event.required_info.includes('phone');
    if (!event.official_source) return false;
    if (key === 'region' || key === 'job' || key === 'gender') return true;
    return event.required_info.includes(key === 'birth' ? 'birthdate' : key);
  };
  return Object.fromEntries(Object.entries(profile).map(([key, value]) => [key, allowed(key as Field) ? value : ''])) as Profile;
}

export function fillTokens(text: string, profile: Profile): string {
  const filled = text.replace(/\[\[(\w+)\]\]/g, (token, field: string) => Object.hasOwn(FIELDS, field) ? profile[field as Field] || token : token);
  if (/\[\[|\]\]/.test(filled)) throw new GiveUp('채울 개인정보가 없음');
  return filled;
}
