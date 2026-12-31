import assert from 'node:assert/strict';
import { test } from 'node:test';
import { intake } from '../src/collect/intake.ts';
import { readSlackCandidates } from '../src/collect/slack-candidates.ts';
import { nextScouts } from '../src/collect/research.ts';
import type { Ask } from '../src/shared/ai.ts';
import { createProbe } from '../src/shared/net.ts';
import { CliError } from '../src/shared/process.ts';
import { withRender } from '../src/shared/render.ts';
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

test('공식 근거도 읽을 수 있는 페이지도 없거나 주최사·경품이 불분명하면 제외한다', async () => {
  const h = harness(answering(verdict({ verdict: 'human', officialConfirmed: false, humanSteps: ['uncertain'] })));
  await intake(h.ctx, 'codex', [candidate()]);
  await verify(h.ctx, 200);
  assert.equal(h.store.get('EVT-000001').status, 'rejected');
  assert.equal(await judged({ verdict: 'reject', rejectReasons: ['unclear_prize_or_organizer', 'daily_attendance'] }), 'rejected');
  assert.equal(await judged({ verdict: 'reject' }), 'rejected');
});

async function judged(over: Partial<Verdict>, from = {}): Promise<string> {
  const h = harness(answering(verdict(over)));
  h.ctx.readPage = async (url) => ({ kind: 'open', finalUrl: url, body: '<input name="phone">' });
  await intake(h.ctx, 'codex', [candidate(from)]);
  await verify(h.ctx, 200);
  return h.store.get('EVT-000001').status;
}

test('영상 제출은 제출처와 무관하게 제외하고 필수 여부와 제출처가 어긋나도 놓치지 않는다', async () => {
  assert.equal(await judged({ eventKind: 'restaurant_trial', videoRequired: true, videoPlace: 'social' }), 'rejected');
  assert.equal(await judged({ eventKind: 'restaurant_trial', videoRequired: true, videoPlace: 'blog' }), 'rejected');
  assert.equal(await judged({ verdict: 'human', videoRequired: true, videoPlace: 'file' }), 'rejected');
  assert.equal(await judged({ videoRequired: true, videoPlace: 'none' }), 'rejected');
  assert.equal(await judged({ eventKind: 'product_trial', videoRequired: false, videoPlace: 'blog', taxBurden: 'none' }), 'rejected');
  assert.equal(await judged({ verdict: 'human', reason: '영상 시청 후 댓글 작성, 영상 제출 선택' }), 'approved');
});

test('조건을 모두 채운 이벤트만 통과한다', async () => {
  assert.equal(await judged({}), 'approved');
  assert.equal(await judged({ humanSteps: ['captcha'] }), 'approved');
  assert.equal(await judged({ humanSteps: ['app_only'] }), 'rejected');
  assert.equal(await judged({ humanSteps: ['signup'], requiredInfo: ['email', 'password'], rewardKind: 'points' }), 'approved');
  assert.equal(await judged({ requiredInfo: ['name', 'password'] }), 'rejected');
  assert.equal(await judged({ humanSteps: ['signup'], requiredInfo: ['password', 'bank_account'] }), 'rejected');
  assert.equal(await judged({ humanSteps: ['signup'], requiredInfo: ['password'], rejectReasons: ['automation_prohibited'] }), 'rejected');
  assert.equal(await judged({ verdict: 'human', humanSteps: ['login', 'opinion_writing', 'address'] }), 'approved');
  assert.equal(await judged({ verdict: 'human' }), 'approved');
  assert.equal(await judged({ humanSteps: ['sns_activity'] }), 'rejected');
  assert.equal(await judged({ humanSteps: ['sns_activity'], rejectReasons: ['naver_login'] }), 'rejected');
  assert.equal(await judged({ rejectReasons: ['out_of_area'] }), 'rejected');
  assert.equal(await judged({ verdict: 'reject', rejectReasons: ['prior_activity'] }), 'rejected');
  assert.equal(await judged({ verdict: 'human', rewardKind: 'cash', prize: '좌담회 참석 사례비 80,000원', rejectReasons: ['attendance_required'] }), 'rejected');
  assert.equal(await judged({ verdict: 'reject', rejectReasons: ['naver_login'] }), 'rejected');
  assert.equal(await judged({}, { loginProvider: '네이버' }), 'rejected');
  assert.equal(await judged({}, { loginProvider: '카카오 또는 네이버' }), 'approved');
  assert.equal(await judged({ verdict: 'reject', rejectReasons: ['naver_login', 'extra_cost'] }), 'rejected');
  assert.equal(await judged({ taxBurden: 'winner' }), 'rejected');
  assert.equal(await judged({ eventKind: 'product_trial', prizeValueWon: 300_000 }), 'rejected');
  assert.equal(await judged({ eventKind: 'product_trial', prizeValueWon: null }), 'rejected');
  assert.equal(await judged({ eventKind: 'product_trial', prizeValueWon: 300_000, taxBurden: 'organizer' }), 'approved');
  assert.equal(await judged({ eventKind: 'product_trial', prizeValueWon: 30_000 }), 'approved');
  assert.equal(await judged({ requiredInfo: ['name', 'address'] }), 'approved');
  assert.equal(await judged({ officialConfirmed: false }), 'rejected');
  assert.equal(await judged({ deadline: null }, { deadline: null }), 'approved');
  assert.equal(await judged({ requiredInfo: ['id_number'] }), 'rejected');
  assert.equal(await judged({ requiredInfo: ['sns_account'] }), 'rejected');
  assert.equal(await judged({ eventKind: 'restaurant_trial', requiredInfo: ['sns_account'] }), 'approved');
  assert.equal(await judged({ rejectReasons: ['automation_prohibited'] }), 'rejected');
  assert.equal(await judged({ verdict: 'human', eventKind: 'survey_panel', rewardKind: 'points', humanSteps: ['signup'], requiredInfo: ['email', 'password'], rejectReasons: ['automation_prohibited'] }), 'approved');
  assert.equal(await judged({ eventKind: 'survey_panel', rejectReasons: ['automation_prohibited', 'impersonation'] }), 'rejected');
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
  for (let i = 0; i < Math.ceil(total / Math.ceil(ctx.settings.scoutsPerRun / 2)); i++) for (const s of nextScouts(ctx)) seen.add(s.key);
  assert.equal(seen.size, total);
});

test('전화번호 예외는 사칭이나 추가 정보 요구를 허용하지 않는다', async () => {
  const phone = { requiredInfo: ['phone'] as const };
  const limited = { officialConfirmed: false, officialSource: null, requiredInfo: [...phone.requiredInfo] };
  assert.equal(await judged(limited, phone), 'approved');
  assert.equal(await judged({ ...limited, rejectReasons: ['impersonation'] }, phone), 'rejected');
  assert.equal(await judged({ ...limited, humanSteps: ['address'] }, phone), 'rejected');
  assert.equal(await judged({ ...limited, requiredInfo: ['birthdate'] }, phone), 'rejected');
  assert.equal(await judged({ officialSource: null, requiredInfo: ['email'] }), 'rejected');
  assert.equal(await judged({ entryUrl: 'https://form.naver.com.invalid/response/1' }), 'rejected');
  assert.equal(await judged({ entryUrl: 'https://brand.example@other.example/' }), 'rejected');
  assert.equal(await judged({ entryUrl: 'http://example.com/form' }), 'rejected');
});

test('보상 종류와 외식 예외를 적용한다', async () => {
  for (const rewardKind of ['cash', 'voucher', 'points', 'product', 'subscription', 'lol', 'maplestory', 'fan_item'] as const) {
    assert.equal(await judged({ rewardKind }), 'approved');
  }
  assert.equal(await judged({ rewardKind: 'other', prize: '손글씨 폰트' }), 'rejected');
  assert.equal(await judged({ rewardKind: 'other_game', prize: '리니지 전용 재화' }), 'rejected');
  assert.equal(await judged({ rewardKind: 'baby_product', prize: '기저귀 1박스' }), 'rejected');
  assert.equal(await judged({ rewardKind: 'baby_product', eventKind: 'product_trial', prizeValueWon: 30_000 }), 'rejected');
  assert.equal(await judged({ rewardKind: 'sample', prize: 'A4 인테리어필름 샘플 5종' }), 'rejected');
  assert.equal(await judged({ rewardKind: 'book', prize: '신간 도서 1권' }), 'rejected');
  assert.equal(await judged({ rewardKind: 'book', eventKind: 'product_trial', prize: '서평단 도서 1권', prizeValueWon: 18_000 }), 'rejected');
  assert.equal(await judged({ rewardKind: 'sample', eventKind: 'product_trial', prize: '화장품 샘플', prizeValueWon: 5_000 }), 'rejected');
  assert.equal(await judged({ verdict: 'human', rewardKind: 'product', prize: '단체 도시락 시식', rejectReasons: ['business_only'] }), 'rejected');
  assert.equal(await judged({ verdict: 'human', rewardKind: 'cash', prize: '대상 300만원', rejectReasons: ['judged_entry'] }), 'rejected');
  assert.equal(await judged({ verdict: 'human', rewardKind: 'cash', prize: '신고포상금 5만원', rejectReasons: ['report_reward'] }), 'rejected');
  assert.equal(await judged({ verdict: 'human', rewardKind: 'maplestory', humanSteps: ['login'], rejectReasons: ['in_game'] }), 'rejected');
  assert.equal(await judged({ verdict: 'human', rewardKind: 'voucher', rejectReasons: ['in_game'] }), 'rejected');
  assert.equal(await judged({ verdict: 'human', rewardKind: 'maplestory', humanSteps: ['login'] }), 'approved');
  assert.equal(await judged({ rewardKind: 'no_value', prize: '시향지' }), 'rejected');
  assert.equal(await judged({ prize: null }, { prize: '미확인' }), 'rejected');
  assert.equal(await judged({ prize: '커피 기프티콘' }, { prize: '미확인' }), 'approved');
  assert.equal(await judged({ rewardKind: 'store_credit', prize: '신규가입 적립금 3,000원' }), 'rejected');
  assert.equal(await judged({ rewardKind: 'store_credit', verdict: 'human', humanSteps: ['signup'], rejectReasons: ['naver_login'] }), 'rejected');
  assert.equal(await judged({ rewardKind: 'other', eventKind: 'restaurant_trial' }), 'approved');
});

test('공식 공지가 연결한 외부 폼만 인정하고 다른 폼은 전화번호만 요구해도 차단한다', async () => {
  const entryUrl = 'https://form.naver.com/response/expected';
  const officialSource = 'https://brand.example/notice';
  for (const linked of ['expected', 'different']) {
    const h = harness(answering(verdict({ officialSource, entryUrl, requiredInfo: ['phone'] })));
    h.ctx.readPage = async (url) => ({
      kind: 'open', finalUrl: url,
      body: url === officialSource ? `<a href="https://form.naver.com/response/${linked}">신청</a>` : '<input name="phone">',
    });
    await intake(h.ctx, 'codex', [candidate({ officialUrl: entryUrl, requiredInfo: ['phone'] })]);
    await verify(h.ctx, 1);
    const event = h.store.get('EVT-000001');
    assert.equal(event.status, linked === 'expected' ? 'approved' : 'rejected');
    assert.equal(event.official_source, linked === 'expected' ? officialSource : null);
  }
  assert.equal(await judged({ officialSource: entryUrl, entryUrl }), 'rejected');
});

test('공식 공지나 연결한 신청서의 브라우저 이동은 공식 판정이나 전화번호 예외로 통과하지 못한다', async () => {
  const officialSource = 'https://brand.example/notice';
  const entryUrl = 'https://tally.so/r/original';
  const read = createProbe(async () => ({ status: 200, location: null, body: '<div></div>' }));
  for (const moved of [officialSource, entryUrl, null]) {
    const h = harness(answering(verdict({ officialSource, entryUrl, requiredInfo: ['phone'] })));
    h.ctx.readPage = withRender(read, async (url) => ({
      finalUrl: url === moved ? `${url}/other` : url,
      status: 200,
      body: url === officialSource ? `<a href="${entryUrl}">응모하기</a>` : '<input name="phone">',
    }));
    await intake(h.ctx, 'codex', [candidate({ officialUrl: moved === officialSource ? entryUrl : officialSource, requiredInfo: ['phone'] })]);
    await verify(h.ctx, 1);
    const event = h.store.get('EVT-000001');
    assert.equal(event.status, moved ? 'rejected' : 'approved');
    assert.equal(event.official_source, moved ? null : officialSource);
  }
});

test('같은 사이트의 공식 응모라도 브라우저 오류 화면으로는 승인하지 않는다', async () => {
  const officialSource = 'https://brand.example/notice';
  const h = harness(answering(verdict({ officialSource, entryUrl: officialSource })));
  const read = createProbe(async () => ({ status: 200, location: null, body: '<div></div>' }));
  h.ctx.readPage = withRender(read, async (finalUrl) => ({ finalUrl, status: 0, body: '연결 실패 '.repeat(100) }));
  await intake(h.ctx, 'codex', [candidate({ officialUrl: officialSource })]);
  await verify(h.ctx, 1);
  const event = h.store.get('EVT-000001');
  assert.equal(event.status, 'rejected');
  assert.equal(event.official_source, null);
});

test('같은 신청서는 주소 꼬리와 안내 페이지가 달라도 한 번만 전달한다', async () => {
  const form = 'https://docs.google.com/forms/d/e/1FAIabc/viewform';
  const h = harness(answering(verdict({ entryUrl: form })));
  h.ctx.readPage = async (url) => ({ kind: 'open', finalUrl: url, body: `<input name="phone"><a href="${form}">응모하기</a>` });
  assert.equal((await intake(h.ctx, 'codex', [candidate({ officialUrl: `${form}?usp=dialog` })])).added, 1);
  assert.equal((await intake(h.ctx, 'codex', [candidate({ officialUrl: `${form}?usp=header`, title: '다른 이름' })])).duplicate, 1);
  await verify(h.ctx, 200);
  assert.notEqual(h.store.get('EVT-000001').status, 'rejected');
  await intake(h.ctx, 'codex', [candidate({ officialUrl: 'https://example.com/notice/9', title: '안내 페이지로 찾은 이름' })]);
  await verify(h.ctx, 200);
  assert.equal(h.store.get('EVT-000002').status, 'rejected');
  assert.match(h.store.get('EVT-000002').decision_reason ?? '', /같은 신청서/);
});
