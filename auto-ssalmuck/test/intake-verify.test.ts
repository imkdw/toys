import assert from 'node:assert/strict';
import { test } from 'node:test';
import { intake } from '../src/collect/intake.ts';
import { readSlackCandidates } from '../src/collect/slack-candidates.ts';
import { nextScouts } from '../src/collect/research.ts';
import type { Ask } from '../src/shared/ai.ts';
import { CliError } from '../src/shared/process.ts';
import { verify } from '../src/verify/index.ts';
import type { Verdict } from '../src/types.ts';
import { candidate, harness, IDS, verdict } from './helpers.ts';

const answering = (answer: unknown): Ask => async (q) => q.schema.parse(answer);

test('같은 주소와 다른 주소의 같은 이벤트는 합치고 다른 이벤트는 남긴다', async () => {
  const { ctx, store } = harness();
  assert.equal((await intake(ctx, 'codex', [candidate()])).added, 1);
  const result = await intake(ctx, 'claude', [
    candidate({ officialUrl: 'https://example.com/event/1?utm_source=a', title: '다른 표기' }),
    candidate({ officialUrl: 'https://m.example.com/e/1', title: '커피  이벤트!', organizer: '(주)주최사' }),
    candidate({ officialUrl: 'https://example.com/event/2', title: '커피 이벤트 2탄' }),
  ]);
  assert.deepEqual(result, { added: 1, duplicate: 2, rejected: 0 });
  assert.equal(store.byStatus('found').length, 2);
  assert.deepEqual(store.foundBySource(new Date(0)).map((s) => s.source), ['claude', 'codex']);
});

test('마감일이 나중에 밝혀진 이벤트도 다시 등록하지 않고, 마감일이 다른 회차는 새로 받는다', async () => {
  const { ctx, store } = harness();
  await intake(ctx, 'codex', [candidate({ deadline: null })]);
  store.update('EVT-000001', { deadline_at: '2026-12-31T14:59:59.000Z' });
  const result = await intake(ctx, 'claude', [
    candidate({ officialUrl: 'https://example.com/form/1', deadline: '2026-12-31' }),
    candidate({ officialUrl: 'https://example.com/form/2', deadline: null }),
    candidate({ officialUrl: 'https://example.com/form/3', deadline: '2027-01-31' }),
  ]);
  assert.deepEqual(result, { added: 1, duplicate: 2, rejected: 0 });
});

test('구매, 마감 임박, HTTP, 죽은 링크는 AI 없이 제외한다', async () => {
  const { ctx, store } = harness();
  ctx.probe = async (url) => (url.includes('dead') ? { kind: 'dead', reason: 'HTTP 404' } : { kind: 'open', finalUrl: url });
  await intake(ctx, 'codex', [
    candidate({ title: 'a', officialUrl: 'https://e.com/1', purchaseRequired: true }),
    candidate({ title: 'b', officialUrl: 'https://e.com/2', deadline: '2026-12-22T09:30:00+09:00' }),
    candidate({ title: 'c', officialUrl: 'http://e.com/3' }),
    candidate({ title: 'd', officialUrl: 'https://e.com/dead' }),
  ]);
  assert.equal(store.byStatus('rejected').length, 4);
});

test('응모 페이지를 읽지 못했거나 경품이 불분명해도 피클에게 넘긴다', async () => {
  const h = harness(answering(verdict({ verdict: 'human', officialConfirmed: false, humanSteps: ['uncertain'] })));
  await intake(h.ctx, 'codex', [candidate()]);
  await verify(h.ctx, 200);
  assert.equal(h.store.get('EVT-000001').status, 'approved');
  assert.equal(await judged({ verdict: 'reject', rejectReasons: ['unclear_prize_or_organizer', 'daily_attendance'] }), 'approved');
  assert.equal(await judged({ verdict: 'reject' }), 'rejected');
});

async function judged(over: Partial<Verdict>, from = {}): Promise<string> {
  const h = harness(answering(verdict(over)));
  h.ctx.readPage = async (url) => ({ kind: 'open', finalUrl: url, body: '<input name="phone">' });
  await intake(h.ctx, 'codex', [candidate(from)]);
  await verify(h.ctx, 200);
  return h.store.get('EVT-000001').status;
}

test('조건을 모두 채운 이벤트만 통과한다', async () => {
  assert.equal(await judged({}), 'approved');
  assert.equal(await judged({ humanSteps: ['captcha'] }), 'approved');
  assert.equal(await judged({ humanSteps: ['app_only'] }), 'rejected');
  assert.equal(await judged({ verdict: 'human', humanSteps: ['login', 'opinion_writing', 'address'] }), 'approved');
  assert.equal(await judged({ verdict: 'human' }), 'approved');
  assert.equal(await judged({ humanSteps: ['sns_activity'] }), 'rejected');
  assert.equal(await judged({ rejectReasons: ['out_of_area'] }), 'rejected');
  assert.equal(await judged({ verdict: 'reject', rejectReasons: ['naver_login'] }), 'naver_wait');
  assert.equal(await judged({}, { loginProvider: '네이버' }), 'naver_wait');
  assert.equal(await judged({ verdict: 'reject', rejectReasons: ['naver_login', 'extra_cost'] }), 'rejected');
  assert.equal(await judged({ taxBurden: 'winner' }), 'rejected');
  assert.equal(await judged({ eventKind: 'product_trial', prizeValueWon: 300_000 }), 'rejected');
  assert.equal(await judged({ eventKind: 'product_trial', prizeValueWon: null }), 'rejected');
  assert.equal(await judged({ eventKind: 'product_trial', prizeValueWon: 300_000, taxBurden: 'organizer' }), 'approved');
  assert.equal(await judged({ eventKind: 'product_trial', prizeValueWon: 30_000 }), 'approved');
  assert.equal(await judged({ requiredInfo: ['name', 'address'] }), 'approved');
  assert.equal(await judged({ officialConfirmed: false }), 'approved');
  assert.equal(await judged({ deadline: null }, { deadline: null }), 'approved');
  assert.equal(await judged({ requiredInfo: ['id_number'] }), 'rejected');
  assert.equal(await judged({ requiredInfo: ['sns_account'] }), 'rejected');
  assert.equal(await judged({ eventKind: 'restaurant_trial', requiredInfo: ['sns_account'] }), 'approved');
  assert.equal(await judged({ rejectReasons: ['automation_prohibited'] }), 'rejected');
  assert.equal(await judged({ deadline: '2026-12-20' }), 'rejected');
});

test('검수가 계속 실패하면 제외하고 로그인 만료면 바로 멈춘다', async () => {
  const broken = harness(async () => { throw new CliError('claude', 'timeout'); });
  await intake(broken.ctx, 'codex', [candidate()]);
  for (let i = 0; i < 3; i++) await verify(broken.ctx, 200);
  assert.equal(broken.store.get('EVT-000001').status, 'rejected');

  let calls = 0;
  const expired = harness(async () => { calls++; throw new CliError('claude', 'auth'); });
  expired.ctx.settings.verifyConcurrency = 1;
  await intake(expired.ctx, 'codex', [candidate(), candidate({ title: '둘', officialUrl: 'https://example.com/2' })]);
  await verify(expired.ctx, 200);
  assert.equal(calls, 1);
  assert.equal(expired.store.byStatus('found').length, 2);
});

test('뮤즈 글은 한 번만 읽고 처리에 실패하면 다시 읽는다', async () => {
  const h = harness(answering({ events: [candidate()] }));
  h.slack.write(IDS.candidates, IDS.owner, '이벤트명: 커피 이벤트');
  assert.equal((await readSlackCandidates(h.ctx)).candidates.length, 1);
  const again = await readSlackCandidates(h.ctx);
  assert.equal(again.candidates.length, 1);
  again.commit();
  assert.equal((await readSlackCandidates(h.ctx)).candidates.length, 0);
});

test('탐색 분야를 돌아가며 모두 맡는다', () => {
  const { ctx } = harness();
  const total = ctx.settings.scouts.length;
  const seen = new Set<string>();
  for (let i = 0; i < Math.ceil(total / ctx.settings.scoutsPerRun); i++) for (const s of nextScouts(ctx)) seen.add(s.key);
  assert.equal(seen.size, total);
});
