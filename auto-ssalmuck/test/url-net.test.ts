import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProbe, guardedLookup, isPublicAddress, type Visit } from '../src/shared/net.ts';
import { canonicalize, chooseCanonical, formConflict } from '../src/shared/url.ts';

test('추적 쿼리는 지우고 이벤트 번호는 남긴다', () => {
  assert.equal(
    canonicalize('https://Example.com/event/?no=12&utm_source=x&fbclid=1&NaPm=z#top'),
    'https://example.com/event?no=12',
  );
  assert.notEqual(canonicalize('https://a.com/e?no=1'), canonicalize('https://a.com/e?no=2'));
  assert.equal(canonicalize('https://a.com/#/event/3'), 'https://a.com/#/event/3');
});

test('안내 주소와 응모 주소에서 직접 확인한 폼 번호만 비교한다', () => {
  const form = { canonical_url: 'https://docs.google.com/forms/d/e/aaa/viewform', entry_url: 'https://example.com/notice' };
  const other = { canonical_url: 'https://example.com/event', entry_url: 'https://docs.google.com/forms/d/e/bbb/viewform' };
  assert.equal(formConflict(form, other), true);
  assert.equal(formConflict(form, { ...other, entry_url: 'https://docs.google.com/forms/u/0/d/e/aaa/viewform?usp=header' }), false);
  assert.equal(formConflict(form, { canonical_url: 'https://example.com/notice/2' }), false);
});

test('로그인이나 첫 화면으로 튕기면 원래 주소를 쓴다', () => {
  assert.equal(chooseCanonical('https://a.com/e/1', 'https://a.com/login?next=1'), 'https://a.com/e/1');
  assert.equal(chooseCanonical('https://a.com/e/1', 'https://a.com/'), 'https://a.com/e/1');
  assert.equal(chooseCanonical('https://bit.ly/x', 'https://a.com/e/1?utm_medium=q'), 'https://a.com/e/1');
});

test('로컬과 사설 주소를 구분한다', () => {
  for (const ip of ['127.0.0.1', '10.1.1.1', '172.20.0.1', '192.168.0.2', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
});

test('사설 IP 로 풀리는 도메인을 막는다', async () => {
  const lookup = guardedLookup(async () => [{ address: '8.8.8.8', family: 4 }, { address: '192.168.0.1', family: 4 }]);
  const err = await new Promise((resolve) => lookup('evil.test', { all: true }, (e) => resolve(e)));
  assert.equal((err as { code: string }).code, 'BLOCKED_ADDRESS');
});

test('리다이렉트를 따라가되 사설 주소와 HTTP 로 가면 막는다', async () => {
  const hops: Record<string, string> = {
    'https://a.com/1': 'https://b.com/2', 'https://a.com/private': 'https://192.168.0.1/', 'https://a.com/http': 'http://b.com/',
    'https://a.com/loop': 'https://a.com/loop', 'https://a.com/v6': 'https://[::1]/',
  };
  const visited: string[] = [];
  const visit: Visit = async (url) => {
    visited.push(url.href);
    const location = hops[url.href];
    return location ? { status: 302, location } : { status: url.pathname === '/gone' ? 404 : 200, location: null };
  };
  const probe = createProbe(visit, []);
  assert.deepEqual(await probe('https://a.com/1'), { kind: 'open', finalUrl: 'https://b.com/2' });
  assert.equal((await probe('https://a.com/private')).kind, 'blocked');
  assert.equal((await probe('https://a.com/v6')).kind, 'blocked');
  assert.equal((await probe('https://a.com/http')).kind, 'blocked');
  assert.equal((await probe('https://a.com/loop')).kind, 'dead');
  assert.equal((await probe('https://a.com/gone')).kind, 'dead');
  assert.ok(!visited.some((u) => u.includes('192.168') || u.includes('::1')));
});

test('페이지를 읽지 못한 이유를 남긴다', async () => {
  const failing = (err: Error): Visit => async () => { throw err; };
  const troubleOf = async (visit: Visit): Promise<string | undefined> => {
    const page = await createProbe(visit, [])('https://a.com/1');
    return 'trouble' in page ? page.trouble : undefined;
  };
  assert.equal(await troubleOf(async () => ({ status: 503, location: null })), 'HTTP 503');
  assert.equal(await troubleOf(failing(Object.assign(new Error('끊김'), { code: 'ECONNRESET' }))), '연결 실패 (ECONNRESET)');
  assert.equal(await troubleOf(failing(new Error('중단', { cause: new DOMException('시간 초과', 'TimeoutError') }))), '응답 시간 초과');
});
