import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Ask } from '../src/shared/ai.ts';
import { hasNewTalk, meet, talk } from '../src/talk/index.ts';
import { relayWorkers } from '../src/talk/relay.ts';
import { PERSONAS } from '../src/talk/personas.ts';
import { harness, IDS } from './helpers.ts';

function talking(answer: { message: string | null; lesson: string | null; expansionQuestion?: string | null }) {
  const prompts: string[] = [];
  const ask: Ask = async (q) => {
    assert.equal(q.web, false);
    prompts.push(q.prompt);
    return q.schema.parse({ expansionQuestion: null, ...answer });
  };
  return { h: harness(ask), prompts };
}

test('새 글에 한 번씩만 답하고 자기들 글에는 반응하지 않는다', async () => {
  const { h, prompts } = talking({ message: '좋아요 <!channel>', lesson: null });
  assert.equal(await hasNewTalk(h.ctx), false);
  h.advance(1000);
  h.slack.write(IDS.talk, IDS.owner, '오늘 어땠어?');
  assert.equal(await hasNewTalk(h.ctx), true);
  await talk(h.ctx);
  assert.equal(prompts.length, PERSONAS.length);
  assert.match(prompts[1]!, /코덱스 \(브랜드 탐색\)","text":"좋아요/);
  assert.ok(h.slack.messages(IDS.talk).every((m) => !m.text!.includes('<!channel>')));
  assert.equal(await hasNewTalk(h.ctx), false);
  await talk(h.ctx);
  assert.equal(prompts.length, PERSONAS.length);
});

test('스레드 답글도 새 글로 읽는다', async () => {
  const { h } = talking({ message: null, lesson: null });
  const ts = h.slack.write(IDS.talk, IDS.manager, '질문');
  await hasNewTalk(h.ctx);
  h.advance(1000);
  h.slack.reply(IDS.talk, ts, IDS.owner, '[피클] 답변');
  assert.equal(await hasNewTalk(h.ctx), true);
});

test('회의는 두 바퀴 돌고 교훈을 남기며 하루 상한을 지킨다', async () => {
  const { h, prompts } = talking({ message: '의견', lesson: '웹진 퀴즈를 먼저 본다' });
  await meet(h.ctx);
  assert.equal(prompts.length, PERSONAS.length * 2);
  assert.deepEqual(h.store.lessons(10), ['웹진 퀴즈를 먼저 본다']);
  h.ctx.settings.talkCallsPerDay = prompts.length + 1;
  await meet(h.ctx);
  assert.equal(prompts.length, PERSONAS.length * 2 + 1);
});

test('피클이 응모 대기 채널에 남긴 말은 대화 채널로 한 번만 옮긴다', async () => {
  const { h, prompts } = talking({ message: null, lesson: null });
  await relayWorkers(h.ctx);
  await hasNewTalk(h.ctx);
  h.advance(1000);
  h.slack.write(IDS.queue, IDS.owner, '[피클] 캡차에서 막혔어요\n<!channel>');
  h.slack.write(IDS.queue, 'USTRANGER', '[피클] 가짜');
  h.slack.write(IDS.queue, IDS.owner, 'RESULT EVT-000001 APPLIED');
  await relayWorkers(h.ctx);
  await relayWorkers(h.ctx);
  assert.equal(h.slack.messages(IDS.talk).length, 1);
  assert.ok(!h.slack.messages(IDS.talk)[0]!.text!.includes('<!channel>'));
  assert.equal(await hasNewTalk(h.ctx), true);
  await talk(h.ctx);
  assert.equal(prompts.length, PERSONAS.length);
});

test('뮤즈가 응모 대기 채널에 남긴 말도 뮤즈 이름으로 옮긴다', async () => {
  const { h } = talking({ message: null, lesson: null });
  await relayWorkers(h.ctx);
  h.advance(1000);
  h.slack.write(IDS.queue, IDS.owner, '[뮤즈] 오늘 30건 신청');
  await relayWorkers(h.ctx);
  const [relayed] = h.slack.messages(IDS.talk);
  assert.equal(relayed!.username, '뮤즈 (전달)');
  assert.equal(relayed!.text, '오늘 30건 신청');
});

test('확장 질문만 하루 한 번 사용자를 태그한다', async () => {
  const { h } = talking({ message: '의견', lesson: null, expansionQuestion: '새 체험단 플랫폼에 가입할까요?' });
  await meet(h.ctx);
  assert.equal(h.slack.messages(IDS.talk).filter((m) => m.text!.includes(`<@${IDS.owner}>`)).length, 1);
});
