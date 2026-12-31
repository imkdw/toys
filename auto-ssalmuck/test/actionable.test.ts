import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { intake } from '../src/collect/intake.ts';
import { discoveryLeads } from '../src/collect/leads.ts';
import { nextScouts } from '../src/collect/research.ts';
import { Store } from '../src/db/repository.ts';
import { publish } from '../src/dispatch/publisher.ts';
import { hours } from '../src/shared/time.ts';
import { verify } from '../src/verify/index.ts';
import { candidate, harness, IDS, seed, verdict } from './helpers.ts';

const form = 'https://form.naver.com/response/original';
const notice = 'https://example.com/news/event';
const catalog = 'https://www.eventhouse.kr/sites/catalog.php?no=12345';

test('소개 목록에서 찾은 행사는 원문이 실제 신청서를 연결하고 신청서가 열릴 때만 공식 공지를 전달한다', async () => {
  for (const source of [notice, catalog, null, 'https://news.google.com/rss/articles/1', 'https://example.com/wrong', 'https://example.com/unavailable']) {
    const h = harness(async (q) => q.schema.parse(verdict({ officialSource: source, entryUrl: form, requiredInfo: ['phone'] })));
    h.ctx.readPage = async (url) => ({
      kind: 'open', finalUrl: url,
      body: url === form ? (source?.endsWith('unavailable') ? '접수가 마감되었습니다.' : '<input name="phone">')
        : `퀴즈 참여: ${source?.endsWith('wrong') ? form + '2' : form}.`,
    });
    await intake(h.ctx, 'feed', [candidate({ officialUrl: catalog, requiredInfo: ['phone'] })]);
    await verify(h.ctx, 10);
    await publish(h.ctx);
    const messages = h.slack.messages(IDS.queue);
    if (source === notice) {
      assert.equal(messages.length, 1);
      assert.ok(messages[0]!.text!.includes(notice));
      assert.doesNotMatch(messages[0]!.text!, /eventhouse/);
      assert.equal(h.store.byStatus('queued')[0]?.entry_url, form);
    } else assert.equal(h.store.byStatus('rejected').length, 1);
  }
});

test('공식 근거만 빠진 미전달 후보는 한 번만 다시 찾고 기존 폼과 다른 신청서로 교체할 수 없다', async () => {
  for (const replacement of [form, `${form}2`, null]) {
    const h = harness(async (q) => q.schema.parse(verdict({ officialConfirmed: false, officialSource: null, entryUrl: form })));
    h.ctx.readPage = async (url) => ({ kind: 'open', finalUrl: url, body: url === notice ? `참여 링크: ${replacement}` : '<input name="name">' });
    await intake(h.ctx, 'blog', [candidate({ officialUrl: form })]);
    await verify(h.ctx, 1);
    assert.equal(h.store.byStatus('rejected').length, 1);
    h.store.queueSourceReviews(h.ctx.now(), 8);
    assert.equal(h.store.byStatus('found').length, 1);
    h.ctx.ask = async (q) => q.schema.parse(verdict({ officialConfirmed: !!replacement, officialSource: replacement && notice, entryUrl: replacement }));
    await verify(h.ctx, 1);
    h.store.queueSourceReviews(h.ctx.now(), 8);
    assert.equal(h.store.get('EVT-000001').status, replacement === form ? 'approved' : 'rejected');
  }
});

test('마케팅 필수, 경로 미확인, 결제 조건과 종료된 설문은 다시 전달하지 않는다', async () => {
  for (const extra of [{ humanSteps: ['marketing_consent'] as const }, { humanSteps: ['uncertain'] as const }, { rejectReasons: ['purchase_required'] as const }]) {
    const h = harness(async (q) => q.schema.parse({ ...verdict({ verdict: 'human' }), ...extra }));
    await intake(h.ctx, 'feed', [candidate()]);
    await verify(h.ctx, 1);
    h.store.queueSourceReviews(h.ctx.now(), 8);
    assert.equal(h.store.byStatus('rejected').length, 1);
  }
  const h = harness();
  h.ctx.readPage = async (url) => ({ kind: 'open', finalUrl: url, body: '이 양식은 더 이상 응답을 받지 않습니다.' });
  await intake(h.ctx, 'feed', [candidate({ officialUrl: form })]);
  await verify(h.ctx, 1);
  assert.equal(h.store.byStatus('rejected')[0]?.decision_reason, '응답 접수 종료');
  assert.deepEqual(h.ctx.problems, []);
});

test('영상 종류와 추적 링크가 달라도 한 번만 받고 다른 회차 쿼리는 구분한다', async () => {
  const h = harness();
  const urls = ['https://youtu.be/abcdefghijk', 'https://m.youtube.com/shorts/abcdefghijk?si=test', 'https://www.youtube.com/watch?list=ab&v=abcdefghijk',
    'https://www.example.com/quiz?round=5', 'https://example.com/quiz?round=5&utm_source=blog', 'https://example.com/quiz?round=6'];
  const result = await intake(h.ctx, 'multi', urls.map((officialUrl, i) => candidate({ officialUrl, title: `행사 ${i}` })));
  assert.deepEqual(result, { added: 3, duplicate: 3, rejected: 0 });
  assert.ok(h.store.byStatus('found').some((event) => event.canonical_url === 'https://www.youtube.com/watch?v=abcdefghijk'));
});

test('수집 시 제목과 주최사가 같아도 다른 신청서와 오래된 마감 미상 행사를 구분한다', async () => {
  const h = harness();
  const forms = ['a', 'b', 'a?share=1'].map((key) => candidate({ officialUrl: `https://form.naver.com/response/${key}` }));
  assert.deepEqual(await intake(h.ctx, 'feed', forms), { added: 2, duplicate: 1, rejected: 0 });
  const undated = candidate({ title: '구독자 설문', deadline: null });
  await intake(h.ctx, 'feed', [undated]);
  h.advance(hours(24 * 8));
  const result = await intake(h.ctx, 'feed', [{ ...undated, officialUrl: 'https://example.com/new' }]);
  assert.deepEqual(result, { added: 1, duplicate: 0, rejected: 0 });
});

test('기존 DB의 응모 주소도 재시작 시 중복 검사에 포함한다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssalmuck-links-'));
  const path = join(dir, 'events.db');
  const h = harness();
  try {
    const store = new Store(path, h.ctx.now);
    await intake({ ...h.ctx, store }, 'blog', [candidate()]);
    store.transition('EVT-000001', 'approved', '검수 완료', { entry_url: `${form}?src=share` });
    store.db.exec("DROP TABLE event_links; DELETE FROM meta WHERE key='links_indexed'");
    store.close();
    const reopened = new Store(path, h.ctx.now);
    try {
      const result = await intake({ ...h.ctx, store: reopened }, 'news', [
        candidate({ title: '다른 제목', officialUrl: form }),
        candidate({ title: '신규 제목', officialUrl: 'https://www.example.com/event/1' }),
      ]);
      assert.deepEqual(result, { added: 0, duplicate: 2, rejected: 0 });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('검수한 영상의 ID가 일치할 때만 영상 소유 채널을 추적한다', async () => {
  const h = harness(async (q) => q.schema.parse(verdict({ officialSource: 'https://www.youtube.com/watch?v=abcdefghijk' })));
  const channel = 'UCabcdefghijklmnopqrstuv';
  h.ctx.readPage = async (url) => ({
    kind: 'open', finalUrl: url,
    body: JSON.stringify({ videoDetails: { videoId: 'abcdefghijk', author: '공식 채널', channelId: url.endsWith('ijk') ? channel : 'UC0000000000000000000000' } }),
  });
  await intake(h.ctx, 'webzine', [candidate({ officialUrl: 'https://youtu.be/abcdefghijk' }), candidate({ title: '별도 이벤트', officialUrl: 'https://youtu.be/12345678901' })]);
  await verify(h.ctx, 2);
  const rows = h.store.db.prepare('SELECT channel_id FROM youtube_channels').all();
  assert.deepEqual(rows.map((row) => row.channel_id), [channel]);
});

test('실제 게시 직전 잔여 시간이 처리 주기 이하로 줄면 다음 후보에 자리를 넘긴다', async () => {
  const h = harness();
  h.ctx.settings.minHoursLeft = 3;
  const [first, late, next] = [1, 2, 3].map((n) => seed(h, n));
  for (const id of [first, late, next]) h.store.update(id!, { score: 1 });
  h.store.update(first!, { deadline_at: new Date(+h.ctx.now() + hours(3.25)).toISOString() });
  h.store.update(late!, { deadline_at: new Date(+h.ctx.now() + hours(3.5)).toISOString() });
  const post = h.slack.post.bind(h.slack);
  h.slack.post = async (...args) => {
    h.advance(hours(0.5));
    return post(...args);
  };
  await publish(h.ctx);
  assert.equal(h.store.get(late!).status, 'skipped');
  assert.deepEqual(h.store.byStatus('queued').map((e) => e.id).sort(), [first, next]);
});

test('뉴스 제목은 탐색 성공 뒤에만 제외하고 기존 주최사는 신청서가 아닌 공식 사이트로 순회한다', async () => {
  const h = harness();
  const id = seed(h, 1);
  await publish(h.ctx);
  h.store.transition(id, 'applied', null, { official_source: notice, applied_at: h.ctx.now().toISOString() });
  const rss = '<rss><channel><item><title>시는 시민 만족도 조사 실시</title><link>https://news.google.com/rss/articles/1</link></item><item><title>당첨자 발표</title><link>https://news.google.com/rss/articles/2</link></item></channel></rss>';
  h.ctx.readPage = async (url) => ({ kind: 'open', finalUrl: url, body: rss });
  const leads = await discoveryLeads(h.ctx);
  assert.match(leads.find((b) => b.key === 'returning_organizers')!.scope, /example.com/);
  const headlines = leads.find((b) => b.key === 'news_notices')!;
  assert.match(headlines.scope, /시민 만족도 조사/);
  assert.doesNotMatch(headlines.scope, /당첨자 발표|news.google.com/);
  assert.ok((await discoveryLeads(h.ctx)).some((b) => b.key === 'news_notices'));
  for (const batch of leads) batch.complete?.();
  assert.deepEqual(await discoveryLeads(h.ctx), []);
});

test('최근 응모가 성공한 전략은 오래 쉰 전략의 순서를 바꾸지 않고 우선 선택한다', async () => {
  const h = harness();
  h.ctx.settings.scoutsPerRun = 4;
  const key = h.ctx.settings.scouts.at(-1)!.key;
  await intake(h.ctx, key, [candidate()]);
  h.store.transition('EVT-000001', 'approved', '조건 확인');
  await publish(h.ctx);
  h.store.transition('EVT-000001', 'applied', null, { applied_at: h.ctx.now().toISOString() });
  const scouts = nextScouts(h.ctx);
  assert.deepEqual(scouts.slice(0, 3).map((s) => s.key), [h.ctx.settings.scouts[0]!.key, h.ctx.settings.scouts[1]!.key, key]);
});
