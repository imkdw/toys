import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publish } from '../src/dispatch/publisher.ts';
import { days } from '../src/shared/time.ts';
import { findTwin, isSameEvent, type Comparable } from '../src/verify/twin.ts';
import { harness, seed } from './helpers.ts';

const event = (title: string, organizer: string, prize: string, day: string | null = '2026-12-31', url = 'https://example.com/a'): Comparable => ({
  title, organizer, prize, deadline_at: day && `${day}T14:59:59.000Z`, canonical_url: url, entry_url: null,
});

test('이름이나 주최사 표기가 달라도 같은 행사를 알아본다', () => {
  const pairs: [Comparable, Comparable][] = [
    [event('2026년 지방자치단체 혁신 우수사례 투표', '행정안전부', '기계식 키보드 4명, 치킨 교환권 50명'), event('2026년 지방자치단체 혁신 우수사례를 뽑아주세요!', '수원특례시', '기계식 키보드 4명, 치킨 교환권 50명')],
    [event('2026년도 한국철도 베스트 서비스 국민투표', '한국철도공사', '아메리카노 1잔'), event('2026년 베스트 서비스 국민투표', '한국철도공사(코레일)', '아메리카노 기프티콘')],
    [event('2026년 정부24 개선의견 이벤트', '정부24', '네이버페이 1만 원권'), event('2026년 정부24 개선의견 이벤트', '행정안전부 정부24', '네이버페이 1만 원권')],
    [event('행복한교육 2026년 겨울호 이벤트', '교육부', '모바일 상품권'), event('행복한교육 2026년 겨울호 이벤트', '교육부', '모바일 상품권', null)],
  ];
  for (const [a, b] of pairs) {
    assert.equal(isSameEvent(a, b), true, `${a.title} / ${b.title}`);
    assert.equal(isSameEvent(b, a), true);
  }
});

test('비슷해 보여도 다른 행사는 합치지 않는다', () => {
  const pairs: [Comparable, Comparable][] = [
    [event('2026년 영화의전당 고객만족도조사(공연)', '영화의전당', '영화 관람권 1인 2매'), event('2026년 영화의전당 고객만족도조사(영화)', '영화의전당', '영화 관람권 1인 2매')],
    [event('글로벌 게임산업 트렌드 Vol.79 만족도 조사', '한국콘텐츠진흥원', '배달의민족 2만원권'), event('글로벌 게임산업 트렌드 Vol.80 만족도 조사', '한국콘텐츠진흥원', '배달의민족 2만원권')],
    [event('댓글 이벤트', '가나다 채널', '커피 쿠폰'), event('댓글 이벤트', '라마바 방송', '커피 쿠폰')],
    [event('2026년 문화예술 프로그램 만족도 조사', '서울문화재단', '커피 쿠폰'), event('2026년 문화예술 프로그램 만족도 조사', '부산문화재단', '문화상품권')],
    [event('2026년 문화예술 프로그램 만족도 조사', '서울문화재단', '커피 쿠폰'), event('2026년 문화예술 프로그램 만족도 조사', '부산문화재단', '커피 쿠폰')],
    [event('12월 퀴즈 이벤트', '월간 통상', '커피 기프티콘', '2026-12-30'), event('12월 퀴즈 이벤트', '월간 통상', '커피 기프티콘', '2026-12-31')],
    [event('2026년 고객만족도 조사', '노원문화재단', '추첨 기프티콘'), event('2026년 부산항만공사 홈페이지 만족도 조사', '부산항만공사', '모바일 커피쿠폰')],
    [event('시설 이용 만족도 조사 공연장', '시설공단', '커피쿠폰', '2026-12-31', 'https://form.naver.com/response/aaa'), event('시설 이용 만족도 조사 체육관', '시설공단', '커피쿠폰', '2026-12-31', 'https://form.naver.com/response/bbb')],
  ];
  for (const [a, b] of pairs) assert.equal(isSameEvent(a, b), false, `${a.title} / ${b.title}`);
});

test('제목과 주최사가 같아도 서로 다른 응모 폼이면 별개로 둔다', () => {
  const common = event('문화예술 프로그램 만족도 조사', '서울문화재단', '커피 쿠폰');
  const first = { ...common, entry_url: 'https://form.naver.com/response/aaa' };
  const second = { ...common, entry_url: 'https://form.naver.com/response/bbb' };
  assert.equal(isSameEvent(first, second), false);
  assert.equal(isSameEvent(first, { ...second, deadline_at: null }), false);
  assert.equal(isSameEvent(first, { ...second, organizer: '부산문화재단', prize: '문화상품권' }), false);
  assert.equal(isSameEvent(first, { ...first, entry_url: `${first.entry_url}?from=notice` }), true);
});

test('과거 마감은 제외하고 같은 한국 날짜 안의 진행 중인 행사만 비교한다', () => {
  const h = harness();
  const id = seed(h, 1, 'needs_human');
  const fresh = { ...h.store.get(id), id: 'new', deadline_at: '2026-12-22T14:59:59.999Z' };
  h.store.update(id, { deadline_at: h.ctx.now().toISOString() });
  assert.equal(findTwin(h.store, fresh, false), undefined);
  assert.equal(findTwin(h.store, { ...fresh, deadline_at: null }, false), undefined);
  h.store.update(id, { deadline_at: '2026-12-22T14:00:00.000Z' });
  assert.equal(findTwin(h.store, fresh, false)?.id, id);
  assert.equal(findTwin(h.store, { ...fresh, deadline_at: null }, false)?.id, id);
  h.store.update(id, { deadline_at: '2026-12-22T15:00:00.000Z' });
  assert.equal(findTwin(h.store, fresh, false), undefined);
});

test('마감 미상은 등록 후 일주일까지만 비교하고 검증할 때만 승인 대기도 포함한다', () => {
  const h = harness();
  const id = seed(h, 1);
  const fresh = { ...h.store.get(id), id: 'new' };
  h.store.update(id, { deadline_at: null });
  assert.equal(findTwin(h.store, fresh, false), undefined);
  assert.equal(findTwin(h.store, h.store.get(id), true), undefined);
  h.advance(days(7));
  assert.equal(findTwin(h.store, fresh, true)?.id, id);
  h.advance(1);
  h.store.update(id, { score: 2 });
  assert.equal(findTwin(h.store, fresh, true), undefined);
  assert.equal(findTwin(h.store, { ...fresh, deadline_at: null }, true), undefined);
  h.store.update(id, { deadline_at: fresh.deadline_at });
  assert.equal(findTwin(h.store, { ...fresh, deadline_at: null }, true), undefined);
  assert.equal(findTwin(h.store, fresh, true)?.id, id);
});

test('이미 전달한 행사와 같으면 게시하지 않고 건너뛴다', async () => {
  const h = harness();
  const first = seed(h, 1);
  await publish(h.ctx);
  assert.equal(h.store.get(first).status, 'queued');
  const second = seed(h, 2);
  h.store.update(second, { title: h.store.get(first).title });
  h.advance(24 * 60 * 60_000);
  await publish(h.ctx);
  assert.equal(h.store.get(second).status, 'skipped');
  assert.match(h.store.get(second).decision_reason ?? '', new RegExp(first));
});
