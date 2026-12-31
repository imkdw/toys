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
  const question = { engine: 'claude' as const, task: 'verify' as const, prompt: '', schema: z.string(), web: false, timeoutMs: 1 };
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

test('실행이 깨진 AI 는 쉬게 하지 않고 그 건만 다른 AI 에 넘긴다', async () => {
  const h = harness();
  const calls: string[] = [];
  const failing = new Map([['codex', 'exit' as const]]);
  const raw: Ask = async (q) => {
    calls.push(q.engine);
    const kind = failing.get(q.engine);
    if (kind) throw new CliError(q.engine, kind);
    return q.schema.parse('ok');
  };
  const ask = withFallback(raw, h.store, h.ctx.now, () => undefined);
  const question = { engine: 'codex' as const, task: 'verify' as const, prompt: '', schema: z.string(), web: false, timeoutMs: 1 };
  await ask(question);
  await ask(question);
  assert.deepEqual(calls, ['codex', 'claude', 'codex', 'claude']);
  failing.set('claude', 'exit');
  await assert.rejects(ask(question), /codex: 비정상 종료/);
});

test('쓰지 않기로 한 AI 는 부르지 않고 쉬는 것으로 기록하지도 않는다', async () => {
  const h = harness();
  const calls: string[] = [];
  const raw: Ask = async (q) => {
    calls.push(q.engine);
    return q.schema.parse('ok');
  };
  const ask = withFallback(raw, h.store, h.ctx.now, () => undefined, ['codex']);
  await ask({ engine: 'claude', task: 'verify', prompt: '', schema: z.string(), web: false, timeoutMs: 1 });
  assert.deepEqual(calls, ['codex']);
  assert.equal(h.store.getMeta('rest_until:claude'), null);
});
