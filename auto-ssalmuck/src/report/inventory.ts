import type { Context } from '../context.ts';
import type { Yield } from '../db/learning.ts';
import { escapeText } from '../shared/slack.ts';

const MAX_CHARS = 3_500;

interface Row {
  text: string;
  result: Yield;
}

const byResult = (a: Row, b: Row): number =>
  b.result.applied - a.result.applied || b.result.passed - a.result.passed || b.result.found - a.result.found;

const line = (row: Row): string => `${row.text} ${row.result.found}/${row.result.passed}/${row.result.applied}`;
const added = (origin: string): string => (origin === 'learned' ? '[추가] ' : '');

export function inventory(ctx: Context): { summary: string; sections: string[][] } {
  const { learning } = ctx.store;
  const strategies = learning.activeStrategies();
  const feeds = learning.activeFeeds();
  const learned = [...strategies, ...feeds].filter((s) => s.origin === 'learned').length;
  const strategyRows = strategies.map((s) => ({ text: `${added(s.origin)}${escapeText(s.name)}`, result: learning.yieldOf(s.key) }));
  const feedRows = feeds.map((f) => ({
    text: `${added(f.origin)}<${escapeText(f.url).replaceAll('|', '%7C')}|${escapeText(f.name)}>`,
    result: learning.yieldOf(`feed:${f.url}`),
  }));
  return {
    summary: `*탐색 현황* 전략 ${strategies.length} / 소스 ${feeds.length} / 스스로 추가 ${learned}`,
    sections: [
      ['*전략* 발견/통과/응모', ...strategyRows.sort(byResult).map(line)],
      ['*소스* 발견/통과/응모', ...feedRows.sort(byResult).map(line)],
    ],
  };
}

export function chunk(lines: string[]): string[] {
  const parts: string[] = [];
  for (const text of lines) {
    const last = parts.at(-1);
    if (last !== undefined && last.length + text.length < MAX_CHARS) parts[parts.length - 1] = `${last}\n${text}`;
    else parts.push(text);
  }
  return parts;
}

export async function postInventory(ctx: Context): Promise<void> {
  const { summary, sections } = inventory(ctx);
  const parent = await ctx.slack.post(ctx.ids.report, summary);
  for (const part of sections.flatMap(chunk)) await ctx.slack.post(ctx.ids.report, part, undefined, parent);
}
