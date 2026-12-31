import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mayConnect } from '../src/shared/gate.ts';
import { createProbe } from '../src/shared/net.ts';
import { limited, reachToRender, withRender } from '../src/shared/render.ts';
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
  const original = '원본 '.repeat(100);
  const read = async (url: string) => ({ kind: 'open' as const, finalUrl: url, body: original });
  const rendered = withRender(read, async (finalUrl) => ({ finalUrl, status: 200, body: '그린 화면' }));
  assert.equal((await rendered('https://form.naver.com/response/x') as { body: string }).body, '그린 화면');
  assert.equal((await rendered('https://form.naver.com.evil.test/x') as { body: string }).body, original);
  const broken = withRender(read, async () => { throw new Error('실패'); });
  assert.equal((await broken('https://form.naver.com/response/x') as { body: string }).body, original);
});

test('HTTP 이동을 마친 실제 주소에서 그린 공지만 읽고 상대 응모 링크도 그 주소를 기준으로 찾는다', async () => {
  const start = 'https://short.example/link';
  const notice = 'https://brand.example/events/notice';
  const entry = 'https://brand.example/events/apply';
  const read = createProbe(async (url) => {
    if (url.href === start) return { status: 302, location: notice };
    return { status: 200, location: null, body: url.href === entry ? '<input name="phone">' : '<div></div>' };
  });
  const pages = await inspectPages(withRender(read, async (finalUrl) => ({
    finalUrl, status: 200, body: '<a href="apply">응모하기</a>',
  })), start);
  assert.deepEqual(pages.map((page) => page.url), [notice, entry]);
  assert.deepEqual(pages[1]!.controls, ['phone']);
});

test('브라우저가 다른 주소로 이동하거나 오류 화면을 표시하면 원본도 렌더링 결과도 근거로 쓰지 않는다', async () => {
  const notice = 'https://brand.example/news?event=1';
  const body = '<a href="https://tally.so/r/form">응모하기</a>';
  const read = createProbe(async () => ({ status: 200, location: null, body }));
  for (const finalUrl of [
    'https://other.example/news?event=1', 'https://brand.example/login', 'https://brand.example/news?event=2',
    `${notice}#/other`, 'https://user@brand.example/news?event=1', 'http://brand.example/news?event=1',
    'https://127.0.0.1/', 'chrome-error://chromewebdata/', 'about:blank',
  ]) {
    const probe = withRender(read, async () => ({ finalUrl, status: 200, body }));
    assert.deepEqual(await inspectPages(probe, notice), [], finalUrl);
  }
  for (const status of [0, 403, 500]) {
    const probe = withRender(read, async (finalUrl) => ({ finalUrl, status, body }));
    assert.deepEqual(await inspectPages(probe, notice), []);
  }
  assert.deepEqual(await inspectPages(withRender(read, async () => null), notice), []);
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

test('네이버폼, 스크립트로 그리는 폼, 글이 거의 없는 페이지만 브라우저로 연다', () => {
  assert.equal(reachToRender('https://form.naver.com/response/abc', undefined), 'naver');
  assert.equal(reachToRender('http://form.naver.com/response/abc', undefined), null);
  assert.equal(reachToRender('https://user@form.naver.com/response/abc', undefined), null);
  assert.equal(reachToRender('https://walla.my/v/abc', `<p>${'가'.repeat(300)}</p>`), 'web');
  assert.equal(reachToRender('https://example.com/event', '<div id="root"></div>'), 'web');
  assert.equal(reachToRender('https://example.com/event', `<p>${'가'.repeat(300)}</p>`), null);
  assert.equal(reachToRender('https://example.com/event', undefined), null);
  assert.equal(reachToRender('http://example.com/event', '<div id="root"></div>'), null);
  assert.equal(reachToRender('https://www.youtube.com/watch?v=abc', '<div></div>'), null);
});

test('브라우저는 정한 수까지만 함께 열고 실패해도 자리를 돌려준다', async () => {
  let running = 0;
  let peak = 0;
  const render = limited(async (url) => {
    peak = Math.max(peak, ++running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
    if (url === '2') throw new Error('실패');
    return { finalUrl: url, status: 200, body: '완료' };
  }, 2);
  const results = await Promise.allSettled(['1', '2', '3', '4', '5'].map((url) => render(url, 'web')));
  assert.equal(peak, 2);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
});

test('브라우저 연결은 공개 주소의 HTTPS 만 허용한다', () => {
  assert.deepEqual(mayConnect('example.com:443'), { host: 'example.com', port: 443 });
  for (const target of ['127.0.0.1:443', '10.0.0.1:443', '100.64.0.1:443', '172.20.0.1:443', '[::1]:443', '2130706433:443', 'example.com:80', 'example.com:8443', '']) {
    assert.equal(mayConnect(target), null, target);
  }
});
