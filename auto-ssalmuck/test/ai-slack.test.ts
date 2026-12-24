import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { loadSettings } from '../src/config.ts';
import { createAsk } from '../src/shared/ai.ts';
import { acquireLock } from '../src/shared/lock.ts';
import { classifyFailure, CliError, runCli, type CliRequest } from '../src/shared/process.ts';
import { createSlack } from '../src/shared/slack.ts';

const schema = z.object({ n: z.number() });
const question = { task: 'verify' as const, prompt: 'p', schema, web: false, timeoutMs: 1000 };
const base = { claudeModel: 'sonnet', codexModels: loadSettings().codexModels, env: { PATH: '/bin', SLACK_BOT_TOKEN: 'secret' } };

test('AI 에게 슬랙 토큰을 넘기지 않고 구조화 출력을 읽는다', async () => {
  const seen: CliRequest[] = [];
  const ask = createAsk({
    ...base,
    run: async (req) => {
      seen.push(req);
      if (req.command === 'codex') await writeFile(req.args[req.args.indexOf('-o') + 1]!, '{"n":1}');
      return JSON.stringify({ is_error: false, structured_output: { n: 2 } });
    },
  });
  assert.deepEqual(await ask({ ...question, engine: 'codex' }), { n: 1 });
  assert.deepEqual(await ask({ ...question, engine: 'claude' }), { n: 2 });
  assert.ok(seen.every((r) => !('SLACK_BOT_TOKEN' in r.env)));
  await ask({ ...question, engine: 'codex', task: 'naver' });
  const models = seen.filter((r) => r.command === 'codex').map((r) => r.args[r.args.indexOf('--model') + 1]);
  assert.deepEqual(models, [base.codexModels.verify.model, base.codexModels.naver.model]);
});

test('잘못된 JSON 은 한 번 더 묻고 로그인 만료는 바로 실패한다', async () => {
  let calls = 0;
  const bad = createAsk({ ...base, run: async () => { calls++; return 'not json'; } });
  await assert.rejects(bad({ ...question, engine: 'claude' }), (e: CliError) => e.kind === 'invalid_output');
  assert.equal(calls, 2);
  calls = 0;
  const auth = createAsk({ ...base, run: async () => { calls++; return JSON.stringify({ is_error: true, result: 'Not logged in' }); } });
  await assert.rejects(auth({ ...question, engine: 'claude' }), (e: CliError) => e.kind === 'auth');
  assert.equal(calls, 1);
  for (const message of ['You have hit your limit', "You've hit your session limit", 'Weekly limit reached', "You've hit your usage limit"]) {
    assert.equal(classifyFailure(message), 'quota');
  }
});

test('오래 걸리는 명령은 끝낸다', async () => {
  const req = { command: 'sleep', args: ['30'], input: '', cwd: '/', env: { PATH: '/bin:/usr/bin' }, timeoutMs: 200 };
  await assert.rejects(runCli(req), (e: CliError) => e.kind === 'timeout');
});

test('게시는 연결이 안 됐을 때만 다시 보낸다', async () => {
  const replyOk = (): Response => Response.json({ ok: true, ts: '1.0' });
  let calls = 0;
  const connect = createSlack('t', async () => {
    if (++calls === 1) throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    return replyOk();
  }, [0, 0]);
  assert.equal(await connect.post('C', 'x'), '1.0');
  assert.equal(calls, 2);

  calls = 0;
  const dropped = createSlack('t', async () => { calls++; throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); }, [0, 0]);
  await assert.rejects(dropped.post('C', 'x'));
  assert.equal(calls, 1);
});

test('두 실행이 동시에 잠금을 얻지 못한다', () => {
  const path = join(tmpdir(), `ssalmuck-lock-${process.pid}.db`);
  const release = acquireLock(path, 0);
  assert.throws(() => acquireLock(path, 0), /다른 실행/);
  release();
  acquireLock(path, 0)();
});
