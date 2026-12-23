import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyOnScreen, type AgentTurn } from '../src/naver/agent.ts';
import { applyNext, NAVER_STOPPED, type FormPlan, type Tools } from '../src/naver/apply.ts';
import { stateOf, type FormQuestion, type FormState, type NaverForm } from '../src/naver/form.ts';
import { describeProfile, fillTokens, hideProfile, type Profile } from '../src/naver/profile.ts';
import type { Screen, ScreenView } from '../src/naver/screen.ts';
import { days } from '../src/shared/time.ts';
import { harness, type Harness } from './helpers.ts';

const profile: Profile = { name: '홍길동', phone: '010-1234-5678', email: '', address: '', birth: '1990-01-31', gender: '남', region: '서울', job: '' };

const question = (over: Partial<FormQuestion>): FormQuestion => ({
  index: 0, title: '문항', description: '', kind: 'choice', required: true, visible: true, options: ['가', '나'], ...over,
});

class FakeForm implements NaverForm {
  readonly actions: string[] = [];
  page = 0;
  opened: FormState = 'answering';
  after: FormState = 'done';
  readonly pages: FormQuestion[][];

  constructor(pages: FormQuestion[][]) {
    this.pages = pages;
  }

  open = async (): Promise<FormState> => this.opened;
  intro = async (): Promise<string> => '안내';
  questions = async (): Promise<FormQuestion[]> => this.pages.flatMap((page, at) => page.map((q) => ({ ...q, visible: at === this.page })));
  choose = async (index: number, options: number[]): Promise<void> => void this.actions.push(`${index}:${options.join()}`);
  write = async (index: number, text: string): Promise<void> => void this.actions.push(`${index}:${text}`);
  buttons = async (): Promise<string[]> => [this.page === this.pages.length - 1 ? '제출' : '다음'];
  press = async (label: string): Promise<void> => {
    this.actions.push(label);
    if (label === '다음') this.page++;
  };
  submit = async (): Promise<FormState> => {
    this.actions.push('제출');
    return this.after;
  };
}

const onForm = (form: NaverForm): Tools => ({ form: (work) => work(form), screen: async () => undefined });

function setup(plan: Partial<FormPlan> = {}): { h: Harness; add: (n: number, url?: string) => string } {
  const h = harness(async (q) => {
    assert.ok(!q.prompt.includes(profile.name) && !q.prompt.includes(profile.phone));
    return q.schema.parse({ proceed: true, needsActivity: false, reason: '', answers: [{ index: 0, options: [1], text: '' }, { index: 1, options: [], text: '[[name]] [[phone]]' }], ...plan });
  });
  const add = (n: number, url = `https://form.naver.com/response/${n}`): string => {
    const { id } = h.store.add({
      title: `폼 ${n}`, organizer: '주최사', canonicalUrl: url, prize: '커피', winnerCount: 1,
      deadline: new Date('2027-01-31T00:00:00Z'), requiredInfo: [], loginProvider: null, source: 'codex', sourceUrl: 'https://example.com/',
    });
    h.store.transition(id, 'naver_wait', null, {
      entry_url: url, official_source: 'https://example.com/notice', required_info: ['name', 'phone'],
    });
    return id;
  };
  return { h, add };
}

const pages = (): FormQuestion[][] => [
  [question({ index: 0 })],
  [
    question({ index: 1, kind: 'text', options: [] }),
    question({ index: 2, kind: 'consent', options: ['동의합니다', '동의하지 않습니다'] }),
    question({ index: 3, kind: 'consent', required: false, description: '마케팅 정보 수신', options: ['동의합니다', '동의하지 않습니다'] }),
    question({ index: 4, kind: 'consent', required: false, description: '경품 발송', options: ['동의합니다', '동의하지 않습니다'] }),
  ],
];

test('폼을 쪽마다 채워 제출하고 개인정보는 AI 에게 보이지 않는다', async () => {
  const { h, add } = setup();
  const id = add(1);
  const form = new FakeForm(pages());
  await applyNext(h.ctx, profile, onForm(form));
  assert.equal(h.store.get(id).status, 'applied');
  assert.deepEqual(form.actions, ['0:1', '다음', '1:홍길동 010-1234-5678', '2:0', '3:1', '4:0', '제출']);
});

test('하루 상한을 지키고 다음 날 이어서 한다', async () => {
  const { h, add } = setup();
  h.ctx.settings.naverPerDay = 2;
  for (let n = 0; n < 4; n++) add(n);
  for (let n = 0; n < 4; n++) await applyNext(h.ctx, profile, onForm(new FakeForm(pages())));
  assert.equal(h.store.byStatus('applied').length, 2);
  h.advance(days(1));
  await applyNext(h.ctx, profile, onForm(new FakeForm(pages())));
  assert.equal(h.store.byStatus('applied').length, 3);
});

test('로그인이 풀리거나 추가 확인이 뜨면 멈추고 이벤트는 남긴다', async () => {
  const { h, add } = setup();
  const id = add(1);
  const form = new FakeForm(pages());
  form.opened = 'blocked';
  await assert.rejects(applyNext(h.ctx, profile, onForm(form)), /추가 확인/);
  assert.equal(h.store.get(id).status, 'naver_wait');
  assert.equal(h.store.getMeta(NAVER_STOPPED), 'true');
  let opened = false;
  await applyNext(h.ctx, profile, { form: async () => void (opened = true), screen: async () => void (opened = true) });
  assert.equal(opened, false);
});

test('민감정보나 답할 수 없는 필수 문항이 있으면 제출하지 않는다', async () => {
  for (const blocked of [question({ index: 0, title: '주민등록번호', kind: 'text' }), question({ index: 0, kind: 'unsupported' })]) {
    const { h, add } = setup();
    const id = add(1);
    const form = new FakeForm([[blocked]]);
    await applyNext(h.ctx, profile, onForm(form));
    assert.equal(h.store.get(id).status, 'failed');
    assert.ok(!form.actions.includes('제출'));
  }
});

test('제출 결과를 모르면 다시 제출하지 않는다', async () => {
  const { h, add } = setup();
  const id = add(1);
  const form = new FakeForm(pages());
  form.after = 'unknown';
  await applyNext(h.ctx, profile, onForm(form));
  assert.equal(h.store.get(id).status, 'unknown');
});

test('화면 상태와 자리표시를 구분한다', () => {
  assert.equal(stateOf('https://nid.naver.com/nidlogin.login', 'QR sign-in', false), 'login');
  assert.equal(stateOf('https://nid.naver.com/nidlogin.login', '자동입력 방지 문자 QR', false), 'blocked');
  assert.equal(stateOf('https://form.naver.com/response/a', '제출되었습니다', false), 'done');
  assert.throws(() => fillTokens('[[address]]', profile), /개인정보/);
  assert.ok(!describeProfile(profile).includes('01-31'));
});

test('블로그 글 안의 폼을 찾아가고, 먼저 할 활동이 있으면 보관한다', async () => {
  for (const [needsActivity, status] of [[false, 'applied'], [true, 'naver_wait']] as const) {
    const { h, add } = setup({ needsActivity, proceed: !needsActivity });
    const id = add(1, 'https://blog.naver.com/office/1');
    h.store.update(id, { entry_url: 'https://form.naver.com/response/xyz' });
    let reads = 0;
    h.ctx.readPage = async (url) => {
      reads++;
      return { kind: 'open', finalUrl: url, body: '<p>공지</p><a href="https://naver.me/abc">참여하기</a>' };
    };
    h.ctx.probe = async () => ({ kind: 'open', finalUrl: 'https://form.naver.com/response/xyz' });
    const form = new FakeForm(pages());
    await applyNext(h.ctx, profile, onForm(form));
    await applyNext(h.ctx, profile, onForm(form));
    assert.equal(h.store.get(id).status, status);
    assert.equal(form.actions.includes('제출'), !needsActivity);
    assert.equal(reads, 1);
  }
});

function onScreen(turns: Partial<AgentTurn>[], view: Partial<ScreenView> = {}): { h: Harness; id: string; actions: string[]; run: () => Promise<void> } {
  const actions: string[] = [];
  const h = harness(async (q) => {
    assert.ok(!q.prompt.includes(profile.name) && !q.prompt.includes(profile.phone));
    return q.schema.parse({ note: '', status: 'continue', actions: [], ...turns.shift() });
  });
  const { id } = h.store.add({
    title: '댓글 이벤트', organizer: '주최사', canonicalUrl: 'https://blog.naver.com/office/1', prize: '커피', winnerCount: 1,
    deadline: null, requiredInfo: [], loginProvider: null, source: 'codex', sourceUrl: 'https://example.com/',
  });
  h.store.transition(id, 'naver_wait', null);
  const element = (ref: number, kind: string, label: string) => ({ ref, kind, label, value: '', checked: false, options: [], href: '' });
  const screen: Screen = {
    open: async () => undefined,
    view: async () => ({
      url: 'https://m.blog.naver.com/office/1', title: '', text: profile.phone, dialogs: [],
      elements: [element(0, 'textarea', '댓글'), element(1, 'button', '등록'), element(2, 'button', '결제하기'), element(3, 'input password', '비밀번호'), element(4, 'a', '로그아웃')], ...view,
    }),
    click: async (ref) => void actions.push(`click ${ref}`),
    write: async (ref, text) => (actions.push(`write ${ref} ${text}`), true),
    select: async () => undefined,
    capture: async () => undefined,
    attach: async () => undefined,
    close: async () => undefined,
  };
  return { h, id, actions, run: () => applyOnScreen(h.ctx, screen, profile, h.store.get(id)) };
}

const click = (ref: number, final = false) => ({ type: 'click' as const, ref, text: '', final });
const writes = (ref: number, text: string) => ({ type: 'write' as const, ref, text, final: false });

test('화면에서 댓글을 등록하고 완료를 확인하면 응모 완료가 된다', async () => {
  const s = onScreen([{ actions: [writes(0, '응원합니다'), click(1, true)] }, { status: 'applied', note: '댓글이 보임' }]);
  await s.run();
  assert.deepEqual(s.actions, ['write 0 응원합니다', 'click 1']);
  assert.equal(s.h.store.get(s.id).status, 'applied');
});

test('결제, 비밀번호, 공개 댓글의 개인정보는 AI 가 시켜도 실행하지 않는다', async () => {
  const s = onScreen([{ actions: [click(2, true)] }, { actions: [click(4)] }, { actions: [writes(3, 'x')] }, { actions: [writes(0, '[[phone]]')] }, { status: 'give_up', note: '불가' }]);
  await s.run();
  assert.deepEqual(s.actions, []);
  assert.equal(s.h.store.get(s.id).status, 'failed');
});

test('제출 없이 완료라고 하면 믿지 않고, 제출 뒤 확인을 못 하면 다시 하지 않는다', async () => {
  const claimed = onScreen([{ status: 'applied' }]);
  await claimed.run();
  assert.equal(claimed.h.store.get(claimed.id).status, 'failed');
  const unsure = onScreen([{ actions: [click(1, true)] }, { status: 'give_up', note: '확인 못 함' }]);
  await unsure.run();
  assert.equal(unsure.h.store.get(unsure.id).status, 'unknown');
});

test('로그인 화면이 나오면 멈춘다', async () => {
  const s = onScreen([], { url: 'https://nid.naver.com/nidlogin.login' });
  await assert.rejects(s.run(), /로그인이 풀림/);
  assert.equal(hideProfile('01012345678 홍길동', profile), '[[phone]] [[name]]');
});

test('공식 미확인 폼에서는 전화번호만 허용하고 다른 폼이나 추가 정보는 차단한다', async () => {
  for (const mode of ['phone', 'name', 'changed'] as const) {
    const { h, add } = setup({ answers: [
      { index: 0, options: [1], text: '' },
      { index: 1, options: [], text: mode === 'name' ? '[[name]]' : '[[phone]]' },
    ] });
    const id = add(1);
    h.store.update(id, { official_source: null, required_info: ['phone'], ...(mode === 'changed' ? { entry_url: 'https://form.naver.com/response/2' } : {}) });
    const form = new FakeForm(pages());
    await applyNext(h.ctx, profile, onForm(form));
    assert.equal(h.store.get(id).status, mode === 'phone' ? 'applied' : 'failed');
    assert.equal(form.actions.some((v) => v.includes(profile.phone)), mode === 'phone');
    assert.ok(!form.actions.some((v) => v.includes(profile.name)));
  }
  assert.equal(stateOf('https://form.naver.com.invalid/response/1', '', true), 'unknown');
});

test('다른 사이트로 이동한 뒤 개인정보를 쓰지 않는다', async () => {
  const s = onScreen([{ actions: [writes(0, '[[phone]]')] }, { status: 'give_up' }], { url: 'https://other.example/form' });
  await s.run();
  assert.deepEqual(s.actions, []);
});

test('화면에 내 전화번호가 보이면 캡처 전에 중단한다', async () => {
  const s = onScreen([{ actions: [{ type: 'capture', ref: -1, text: '', final: false }] }]);
  s.h.store.update(s.id, { official_source: 'https://example.com/notice' });
  await s.run();
  assert.match(s.h.store.get(s.id).decision_reason!, /캡처/);
});

test('뒤에 인증번호를 요구하는 문항이 있으면 앞의 전화번호도 입력하지 않는다', async () => {
  const { h, add } = setup();
  const id = add(1);
  const form = new FakeForm([[
    question({ index: 1, title: '연락처', kind: 'text' }),
    question({ index: 2, title: '인증번호', kind: 'text' }),
  ]]);
  await applyNext(h.ctx, profile, onForm(form));
  assert.equal(h.store.get(id).status, 'failed');
  assert.deepEqual(form.actions, []);
});

test('검수 주소가 없는 기존 건은 보존하고 마감이 빠른 화면 작업부터 처리한다', async () => {
  const { h, add } = setup();
  const legacy = add(1);
  h.store.update(legacy, { entry_url: null });
  const first = add(2, 'https://blog.naver.com/office/2');
  h.store.update(first, { deadline_at: '2026-12-25T00:00:00Z' });
  add(3);
  let opened = false;
  await applyNext(h.ctx, profile, { form: async () => assert.fail('늦은 폼부터 처리함'), screen: async () => void (opened = true) });
  assert.ok(opened);
  assert.equal(h.store.get(legacy).status, 'naver_wait');
});
