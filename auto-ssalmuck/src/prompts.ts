import { readFileSync } from 'node:fs';
import { ROOT } from './config.ts';

export function renderPrompt(name: string, values: Record<string, string>): string {
  const template = readFileSync(`${ROOT}prompts/${name}.md`, 'utf8');
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`프롬프트 값 없음: ${key}`);
    return value;
  });
}
