import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publish } from '../src/dispatch/publisher.ts';
import { NAVER_STOPPED } from '../src/naver/apply.ts';
import { health, troubles } from '../src/report/health.ts';
import { execute } from '../src/runner.ts';
import { restKey } from '../src/shared/fallback.ts';
import { hours } from '../src/shared/time.ts';
import { harness, IDS, seed, type Harness } from './helpers.ts';

const reports = (h: Harness): string[] => h.slack.messages(IDS.report).map((m) => m.text ?? '');
const keys = (h: Harness): string[] => troubles(h.ctx).map((t) => t.key);

test('네이버 로그인이 풀리면 멘션하고 하루마다 다시 알리다가 해결되면 한 번 알린다', async () => {
  const h = harness();
  h.store.setMeta(NAVER_STOPPED, 'true');
  await health(h.ctx);
  assert.match(reports(h)[0]!, /^<@UOWNER>[\s\S]*naver:login/);
  h.advance(hours(23));
  await health(h.ctx);
  assert.equal(reports(h).length, 1);
  h.advance(hours(1));
  await health(h.ctx);
  assert.equal(reports(h).length, 2);
  assert.match(reports(h)[0]!, /계속됨/);
  h.store.setMeta(NAVER_STOPPED, 'false');
  await health(h.ctx);
  await health(h.ctx);
  assert.equal(reports(h).length, 3);
  assert.match(reports(h)[0]!, /^\*해결된 문제\*/);
});

test('수집이 멈추거나 새 이벤트가 끊기면 알린다', () => {
  const h = harness();
  h.store.finishRun(h.store.startRun('gather'), 'ok', null);
  seed(h, 1);
  h.advance(hours(2));
  assert.deepEqual(keys(h), []);
  h.advance(hours(3));
  h.store.finishRun(h.store.startRun('gather'), 'aborted', null);
  assert.deepEqual(keys(h), ['run:gather', 'supply']);
});

test('피클 결과가 8시간 넘게 없을 때만 알린다', async () => {
  const h = harness();
  const first = seed(h, 1);
  seed(h, 2);
  await publish(h.ctx);
  h.advance(hours(7));
  assert.ok(!keys(h).includes('answers'));
  h.advance(hours(2));
  assert.ok(keys(h).includes('answers'));
  h.store.transition(first, 'applied', null);
  assert.ok(!keys(h).includes('answers'));
});

test('쉬는 AI 는 잠깐 돌아온 것만으로 해결됐다고 하지 않는다', async () => {
  const h = harness();
  h.store.setMeta(restKey('codex'), String(h.ctx.now().getTime() + hours(0.5)));
  await health(h.ctx);
  h.advance(hours(1));
  await health(h.ctx);
  assert.equal(reports(h).length, 1);
  h.advance(hours(1));
  await health(h.ctx);
  assert.equal(reports(h).length, 2);
});

test('장애 알림을 보내지 못하면 비정상 종료로 남긴다', async () => {
  const h = harness();
  h.slack.failNextPost = 'before';
  await assert.rejects(execute(h.ctx, 'process', ['collect']), /연결 끊김/);
  assert.equal(h.store.runsSince(new Date(0))[0]!.outcome, 'problem');
});
