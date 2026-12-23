import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withRender } from '../src/shared/render.ts';
import { extractFacts, inspectPages } from '../src/verify/page.ts';

test('입력란, 라벨, 응모 링크를 뽑고 숨은 값과 스크립트는 뺀다', () => {
  const facts = extractFacts('https://a.com/e/1', `
    <script>var secret = 1</script><!-- 옛 내용 -->
    <p>이벤트 &amp; 안내</p><label for="p">휴대폰 번호</label><input type="tel" name="phone" placeholder="숫자만">
    <input type="hidden" name="token"><a href="/apply?id=1">응모하기</a><a href="/">홈</a><a href="javascript:go()">참여</a>`);
  assert.equal(facts.text, '이벤트 & 안내 휴대폰 번호 응모하기 홈 참여');
  assert.deepEqual(facts.controls, ['tel phone 숫자만', '휴대폰 번호']);
  assert.deepEqual(facts.entryLinks, ['https://a.com/apply?id=1']);
});

test('구글폼의 뒷페이지 문항까지 읽는다', () => {
  const data = [null, ['안내', [
    [1, '유입 경로', null, 2, [[10, [['인스타그램'], ['블로그']], 1]]],
    [2, '응모 정보', null, 8, null],
    [3, '휴대폰 번호', '숫자만', 0, [[11, null, 1]]],
  ]]];
  const facts = extractFacts('https://docs.google.com/forms/x', `<script>var FB_PUBLIC_LOAD_DATA_ = ${JSON.stringify(data)};</script>`);
  assert.deepEqual(facts.formQuestions, ['[필수] 유입 경로 | 인스타그램, 블로그', '응모 정보', '[필수] 휴대폰 번호 | 숫자만']);
});

test('응모 링크를 한 단계 따라가고 막힌 주소는 건너뛴다', async () => {
  const bodies: Record<string, string> = {
    'https://a.com/': '<button onclick="window.open(\'https://form.test/1\', \'_blank\')">참여하기</button><a href="https://10.0.0.1/">응모</a>',
    'https://form.test/1': '<input type="text" name="이름">',
  };
  const pages = await inspectPages(async (url) => {
    const body = bodies[url];
    return body ? { kind: 'open', finalUrl: url, body } : { kind: 'blocked', reason: '로컬/사설 주소' };
  }, 'https://a.com/');
  assert.deepEqual(pages.map((p) => p.url), ['https://a.com/', 'https://form.test/1']);
  assert.deepEqual(pages[1]!.controls, ['text 이름']);
});

test('네이버폼만 렌더링하고 실패하면 원래 내용을 쓴다', async () => {
  const read = async (url: string) => ({ kind: 'open' as const, finalUrl: url, body: '원본' });
  const rendered = withRender(read, async () => '그린 화면');
  assert.equal((await rendered('https://form.naver.com/response/x') as { body: string }).body, '그린 화면');
  assert.equal((await rendered('https://form.naver.com.evil.test/x') as { body: string }).body, '원본');
  const broken = withRender(read, async () => { throw new Error('실패'); });
  assert.equal((await broken('https://form.naver.com/response/x') as { body: string }).body, '원본');
});

test('긴 페이지 맨 아래의 제세공과금 문구도 뽑는다', () => {
  const facts = extractFacts('https://a.com/e/1', `<p>${'안내 '.repeat(5_000)}</p><p>유의사항: 제세공과금 22%는 당첨자 본인 부담입니다.</p>`);
  assert.ok(!facts.text.includes('제세공과금'));
  assert.equal(facts.costNotes.length, 1);
  assert.match(facts.costNotes[0]!, /당첨자 본인 부담/);
});

test('유튜브 영상은 채널과 설명란, 설명란의 응모 폼을 읽는다', () => {
  const html = `<script>var data = {"title":"퀴즈","shortDescription":"댓글 이벤트\\nhttps://form.naver.com/response/a","ownerChannelName":"기관"};</script>`;
  const facts = extractFacts('https://www.youtube.com/watch?v=1', html);
  assert.match(facts.text, /기관[\s\S]*댓글 이벤트/);
  assert.deepEqual(facts.entryLinks, ['https://form.naver.com/response/a']);
});
