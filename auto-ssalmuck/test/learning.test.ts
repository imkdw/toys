import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entriesOf, guessDeadline } from '../src/collect/entries.ts';
import { nextScouts } from '../src/collect/research.ts';
import { scan } from '../src/collect/scan.ts';
import { applyChanges, changesBetween, currentSources, parseChanges } from '../src/learn/changes.ts';
import { share } from '../src/learn/share.ts';
import { applyPlan, type Plan } from '../src/learn/index.ts';
import { chunk, postInventory } from '../src/report/inventory.ts';
import { radar } from '../src/radar/index.ts';
import { harness, IDS, seed, type Harness } from './helpers.ts';

const now = new Date('2026-12-22T03:00:00Z');
const plan = (over: Partial<Plan>): Plan => ({ feeds: [], strategies: [], rewrites: [], retire: [], ...over });

function serve(h: Harness, pages: Record<string, string>): void {
  h.ctx.readPage = async (url) => {
    const body = pages[url];
    return body === undefined ? { kind: 'dead', reason: 'HTTP 404' } : { kind: 'open', finalUrl: url, body };
  };
}

const listing = (n: number): string =>
  Array.from({ length: n }, (_, i) => `<a href="/e/${i}">퀴즈 이벤트 ${i}번 커피 쿠폰 12.${28 + (i % 3)} 마감</a>`).join('');

test('목록에서 이벤트 링크 묶음만 고르고 메뉴와 SNS 링크는 뺀다', () => {
  const html = `<a href="/login">로그인 하고 이벤트 보기</a><a href="https://t.me/x">이벤트 채널</a>
    <a href="https://form.naver.com/response/a">퀴즈 이벤트 응모</a><a href="https://form.naver.com/response/z">바로 가기</a>${listing(6)}`;
  const entries = entriesOf('https://hub.test/', html);
  assert.equal(entries.length, 7);
  assert.ok(entries.some((e) => e.direct && e.url === 'https://form.naver.com/response/a'));
});

test('RSS 와 글로만 적힌 목록도 읽는다', () => {
  const rss = '<rss><item><title>퀴즈</title><link>https://a.test/1</link><description>12월 27일 마감</description></item></rss>';
  assert.deepEqual(entriesOf('https://hub.test/rss', rss), [{ url: 'https://a.test/1', text: '퀴즈 12월 27일 마감', direct: true }]);
  const plain = entriesOf('https://hub.test/', '<p>1. [12/27 마감] 무주군 | 소원 이벤트 | https://form.naver.com/response/b 2. 끝</p>');
  assert.equal(plain[0]!.url, 'https://form.naver.com/response/b');
});

test('마감일 표기를 읽고 연말에는 다음 해로 넘긴다', () => {
  assert.equal(guessDeadline('커피 (85명) · 12.27 마감 댓글', now), '2026-12-27');
  assert.equal(guessDeadline('마감: 2027-01-03', now), '2027-01-03');
  assert.equal(guessDeadline('1월 5일 마감', now), '2027-01-05');
  assert.equal(guessDeadline('마감 미정', now), null);
});

test('소스를 읽어 공식 링크를 후보로 넣고 같은 글은 다시 읽지 않는다', async () => {
  const h = harness();
  h.ctx.settings.feeds = [{ url: 'https://hub.test/', name: '모음', kind: 'aggregator', include: null }];
  const pages: Record<string, string> = { 'https://hub.test/': `${listing(5)}<a href="/e/9">지난 퀴즈 이벤트 12.01 마감</a>` };
  for (let i = 0; i < 5; i++) pages[`https://hub.test/e/${i}`] = `<h1>퀴즈 이벤트 ${i}번 안내</h1><a href="https://form.naver.com/response/${i}">응모하기</a>`;
  serve(h, pages);
  await scan(h.ctx);
  assert.equal(h.store.byStatus('found').length, 5);
  assert.equal(h.store.byStatus('found')[0]!.canonical_url.startsWith('https://form.naver.com/'), true);
  assert.equal(h.store.learning.isSeen('https://hub.test/e/9'), true);
  await scan(h.ctx);
  assert.equal(h.store.foundBySource(new Date(0))[0]!.n, 5);
});

test('자기개선은 시험을 통과한 소스만 등록하고 전략을 추가하고 고친다', async () => {
  const h = harness();
  serve(h, { 'https://new.test/': listing(8), 'https://empty.test/': '<p>없음</p>' });
  const [first] = nextScouts(h.ctx);
  const scope = '도서관과 박물관 이벤트 게시판을 지역별로 검색해 온라인 참여 이벤트를 찾는다';
  const result = await applyPlan(h.ctx, plan({
    feeds: [
      { url: 'https://new.test/', name: '새 모음', kind: 'aggregator' },
      { url: 'https://empty.test/', name: '빈 곳', kind: 'aggregator' },
      { url: 'http://plain.test/', name: '암호화 없음', kind: 'aggregator' },
    ],
    strategies: [{ name: '도서관', engine: 'codex', scope }],
    rewrites: [{ key: first!.key, scope }],
  }));
  assert.deepEqual(result.feeds, ['새 모음(8)']);
  assert.deepEqual(result.strategies, ['도서관']);
  assert.deepEqual(result.rewritten, [first!.name]);
  assert.equal(h.store.learning.feeds().find((f) => f.url === 'https://empty.test/')!.status, 'unusable');
});

test('성과가 있거나 덜 시험한 전략은 버리지 않는다', async () => {
  const h = harness();
  const [scout] = nextScouts(h.ctx);
  assert.deepEqual((await applyPlan(h.ctx, plan({ retire: [scout!.key] }))).retired, []);
  h.store.learning.markRun(scout!.key);
  h.store.learning.markRun(scout!.key);
  assert.deepEqual((await applyPlan(h.ctx, plan({ retire: [scout!.key] }))).retired, [scout!.name]);
  assert.ok(!h.store.learning.activeStrategies().some((s) => s.key === scout!.key));
  assert.equal(seed(h, 1), 'EVT-000001');
});

test('돈벌이 소식은 새 것만 한 번 올린다', async () => {
  const item = { title: 'AI 에이전트 <부업>', url: 'https://news.test/1', summary: '요약', automation: 'full' as const, cost: '무료', risk: '낮음', expected: '월 1만원', strategy: null };
  const h = harness(async (q) => q.schema.parse({ items: [item, { ...item, url: 'http://bad.test' }] }));
  await radar(h.ctx);
  await radar(h.ctx);
  assert.equal(h.slack.messages(IDS.radar).length, 1);
  assert.ok(!h.slack.messages(IDS.radar)[0]!.text!.includes('<부업>'));
});

test('탐색 현황은 한 글로 올리고 목록은 스레드에 나눠 붙인다', async () => {
  const h = harness();
  nextScouts(h.ctx);
  await postInventory(h.ctx);
  const [parent] = h.slack.messages(IDS.report);
  assert.equal(h.slack.messages(IDS.report).length, 1);
  assert.match(parent!.text!, /전략 \d+ \/ 소스 0/);
  assert.ok(h.slack.threads.get(parent!.ts)!.length >= 2);
  assert.ok(chunk(Array.from({ length: 500 }, () => '가'.repeat(30))).every((p) => p.length <= 3_500));
});

test('스스로 바꾼 내용을 슬랙에서 복사해 설정에 합치면 서버와 같아진다', async () => {
  const h = harness();
  serve(h, { 'https://new.test/': listing(8) });
  const [first, second] = nextScouts(h.ctx);
  await share(h.ctx);
  assert.equal(h.slack.messages(IDS.talk).length, 0);
  for (let i = 0; i < 3; i++) h.store.learning.markRun(second!.key);
  await applyPlan(h.ctx, plan({
    feeds: [{ url: 'https://new.test/', name: '새 모음', kind: 'aggregator' }],
    rewrites: [{ key: first!.key, scope: '새로 고쳐 쓴 <탐색> & 전략 설명으로 충분히 긴 문장' }],
    retire: [second!.key],
  }));
  await share(h.ctx);
  await share(h.ctx);
  assert.equal(h.slack.messages(IDS.talk).length, 1);
  const pasted = h.slack.threads.get(h.slack.messages(IDS.talk)[0]!.ts)!.map((m) => m.text).join('\n');
  const copied = pasted.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  const merged = applyChanges(h.ctx.settings, parseChanges(copied));
  assert.deepEqual(changesBetween(merged, currentSources(h.store.learning)), []);
  assert.equal(merged.scouts.some((s) => s.key === second!.key), false);
});

test('기간으로 적힌 마감일은 끝나는 날을 읽는다', () => {
  assert.equal(guessDeadline('12.01 ~ 12.31 마감', now), '2026-12-31');
  assert.equal(guessDeadline('2026.12.01 ~ 12.31 마감', now), '2026-12-31');
  assert.equal(guessDeadline('기간 2026.12.28 ~ 1.5', now), '2027-01-05');
});

test('JSON 목록을 읽고 자동 참여를 금지한 이벤트와 SNS 링크는 뺀다', () => {
  const body = JSON.stringify({ events: [
    { title: '구보 퀴즈', url: 'https://form.naver.com/response/a', prize: '커피', organizer: '구청', deadline_kst: '2026-12-26 18:00' },
    { title: '웹진 퀴즈', sourceUrl: 'https://webzine.test/1', reward: '쿠폰', deadline: '2026-12-27T23:30:00+09:00' },
    { title: '댓글 행사', page: 'https://hub.test/events/1', prizes: [{ name: '상품권' }], host: { name: '시청' }, endsAt: '2026-12-28', agentPolicy: 'unspecified' },
    { title: '금지 행사', page: 'https://hub.test/events/2', agentPolicy: 'forbidden' },
    { title: '인스타 행사', url: 'https://www.instagram.com/p/1' },
  ] });
  const entries = entriesOf('https://hub.test/events.json', body);
  assert.deepEqual(entries, [
    { url: 'https://form.naver.com/response/a', text: '[2026-12-26 마감] 구보 퀴즈 | 경품: 커피 | 주최: 구청', direct: true },
    { url: 'https://webzine.test/1', text: '[2026-12-27 마감] 웹진 퀴즈 | 경품: 쿠폰', direct: true },
    { url: 'https://hub.test/events/1', text: '[2026-12-28 마감] 댓글 행사 | 경품: 상품권 | 주최: 시청', direct: false },
  ]);
  assert.equal(guessDeadline(entries[0]!.text, now), '2026-12-26');
  assert.deepEqual(entriesOf('https://hub.test/events.json', '{"events": 1}'), []);
});
