import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, ROOT } from './config.ts';
import type { Context } from './context.ts';
import { Store } from './db/repository.ts';
import { setPaused } from './dispatch/publisher.ts';
import { loginNaver, LOGIN_PORT } from './naver/index.ts';
import { askProfile } from './naver/profile.ts';
import { execute, isStep, laneOf, ROUTINES } from './runner.ts';
import { formatChanges } from './learn/changes.ts';
import { unsyncedChanges } from './learn/share.ts';
import { hasNewTalk } from './talk/index.ts';
import { relayWorkers } from './talk/relay.ts';
import { createAsk } from './shared/ai.ts';
import { withFallback } from './shared/fallback.ts';
import { acquireLock } from './shared/lock.ts';
import { createPacer, createProbe, visitAndRead } from './shared/net.ts';
import { createRender, withRender } from './shared/render.ts';
import { createSlack, type Slack } from './shared/slack.ts';
import { kstDateTime } from './shared/time.ts';
import { youtubeGate } from './shared/youtube.ts';
import { STATUS_LABEL, STATUSES, type Status } from './types.ts';

const ALERTED_EXIT = 3;

const HOST_GAP_MS = 700;
const USAGE = `사용법: node src/cli.ts <명령> [--dry-run]
  run gather|process|naver|learn|night|talk|wins
  muse | scan | search | collect | learn | radar | share | verify | publish | surveys | drain | sync | health | report | inventory | talk | meet | wins
  pause | resume
  naver | naver-login | profile
  status | export
  list [${STATUSES.join('|')}]`;

const log = (message: string): void => console.log(`${kstDateTime(new Date())} ${message}`);

function previewSlack(slack: Slack): Slack {
  let count = 0;
  return {
    ...slack,
    async post(channel, text, as) {
      console.log(`[dry-run] ${channel}${as ? ` ${as.name}` : ''}\n${text}\n`);
      return `${Math.floor(Date.now() / 1000)}.${String(++count).padStart(6, '0')}`;
    },
  };
}

function openStore(dataDir: string, dryRun: boolean): { store: Store; dispose: () => void } {
  const store = new Store(join(dataDir, 'events.db'));
  if (!dryRun) return { store, dispose: () => store.close() };
  const dir = mkdtempSync(join(tmpdir(), 'ssalmuck-dry-'));
  const path = join(dir, 'events.db');
  store.db.prepare('VACUUM INTO ?').run(path);
  store.close();
  const copy = new Store(path);
  return {
    store: copy,
    dispose: () => {
      copy.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function printEvents(store: Store, filter: string | undefined): void {
  const statuses = STATUSES.filter((s) => !filter || s === filter);
  for (const e of store.byStatus(...(statuses as Status[]))) {
    const deadline = e.deadline_at ? kstDateTime(new Date(e.deadline_at)) : '마감 미확인';
    console.log(`${e.id} [${STATUS_LABEL[e.status]}] ${e.score ?? '-'}점 ${e.title} | ${e.organizer} | ${e.prize} | ${deadline}`);
    console.log(`  ${e.canonical_url}`);
    if (e.decision_reason) console.log(`  ${e.decision_reason}`);
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const [command, target] = args.filter((a) => a !== '--dry-run');
  const steps = command === 'run' ? ROUTINES[target ?? ''] : command && isStep(command) ? [command] : undefined;
  const known = steps || ['pause', 'resume', 'status', 'export', 'list', 'naver-login', 'profile'].includes(command ?? '');
  if (!known) {
    console.error(USAGE);
    return 64;
  }

  const config = loadConfig();
  const dataDir = process.env.DATA_DIR ?? join(ROOT, 'data');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const polling = command === 'run' && target === 'talk';
  let release = (): void => undefined;
  if (steps || command === 'naver-login') {
    try {
      release = acquireLock(join(dataDir, `lock-${laneOf(command === 'run' ? target! : command!)}.db`), command === 'run' && !polling ? 60 * 60_000 : 0);
    } catch (err) {
      if (polling) return 0;
      throw err;
    }
  }
  const { store, dispose } = openStore(dataDir, dryRun);
  try {
    const slack = createSlack(config.slackToken);
    const problems: string[] = [];
    const now = (): Date => new Date();
    const careful = youtubeGate(store, now, (message) => {
      problems.push(message);
      log(message);
    });
    const paced = createPacer(HOST_GAP_MS);
    const ctx: Context = {
      store,
      slack: dryRun ? previewSlack(slack) : slack,
      ask: withFallback(createAsk({ ...config.settings, env: process.env }), store, () => new Date(), log, config.engines),
      probe: careful(paced(createProbe())),
      readPage: careful(paced(withRender(createProbe(visitAndRead), config.chromium ? createRender(config.chromium) : null))),
      settings: config.settings,
      ids: config.ids,
      pickleEnabled: config.pickleEnabled,
      chromium: dryRun ? null : config.chromium,
      profilePath: join(dataDir, 'profile.json'),
      now,
      log,
      problems,
    };
    if (polling) {
      await relayWorkers(ctx);
      if (!(await hasNewTalk(ctx))) return 0;
    }
    if (steps) return (await execute(ctx, command === 'run' ? target! : command!, steps)) ? 0 : ALERTED_EXIT;
    if (command === 'profile') {
      await askProfile(ctx.profilePath);
      log('저장함');
    } else if (command === 'naver-login') {
      log(`http://localhost:${LOGIN_PORT} 에서 QR코드 생성을 누르고 네이버 앱으로 찍으세요`);
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => process.exit(1));
      const loggedIn = await loginNaver(ctx);
      log(loggedIn ? '네이버 로그인됨' : '시간 안에 로그인하지 않음');
      return loggedIn ? 0 : 1;
    } else if (command === 'pause' || command === 'resume') {
      setPaused(ctx, command === 'pause');
      log(command === 'pause' ? '새 게시를 멈춤' : '게시를 재개함');
    } else if (command === 'status') {
      for (const { status, n } of store.countByStatus()) console.log(`${STATUS_LABEL[status]}: ${n}`);
    } else if (command === 'export') {
      console.log(formatChanges(unsyncedChanges(ctx)).join('\n'));
    } else printEvents(store, target);
    return 0;
  } finally {
    dispose();
    release();
  }
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
