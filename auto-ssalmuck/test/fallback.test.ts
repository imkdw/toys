import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import type { Ask } from '../src/shared/ai.ts';
import { withFallback } from '../src/shared/fallback.ts';
import { CliError } from '../src/shared/process.ts';
import { harness } from './helpers.ts';

test('한도에 걸린 AI 는 쉬고 다른 AI 가 이어받다가 시간이 지나면 복귀한다', async () => {
  const h = harness();
  const calls: string[] = [];
  const limited = new Set(['claude']);
  const raw: Ask = async (q) => {
    calls.push(q.engine);
    if (limited.has(q.engine)) throw new CliError(q.engine, 'quota');
    return q.schema.parse('ok');
  };
  const ask = withFallback(raw, h.store, h.ctx.now, () => undefined);
  const question = { engine: 'claude' as const, prompt: '', schema: z.string(), web: false, timeoutMs: 1 };
  await ask(question);
  await ask(question);
  assert.deepEqual(calls, ['claude', 'codex', 'codex']);
  limited.add('codex');
  await assert.rejects(ask(question), /사용량 한도/);
  await assert.rejects(ask(question), /사용량 한도/);
  assert.equal(calls.length, 4);
  limited.clear();
  h.advance(31 * 60_000);
  await ask(question);
  assert.equal(calls.at(-1), 'claude');
});
