import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/db/repository.ts';

test('기존 당첨 확인 일정과 대기 상태를 유지하며 새 게시 및 발표 방식 필드를 추가한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssalmuck-upgrade-'));
  const path = join(dir, 'events.db');
  try {
    const old = new Store(path);
    const { id } = old.add({
      title: '응모', organizer: '주최사', canonicalUrl: 'https://example.com/quiz', prize: '커피', winnerCount: 1,
      deadline: null, requiredInfo: [], loginProvider: null, source: 'feed', sourceUrl: 'https://example.com/',
    });
    old.transition(id, 'approved', null);
    old.transition(id, 'publishing', null);
    old.transition(id, 'queued', null);
    old.db.exec('ALTER TABLE events DROP COLUMN express; ALTER TABLE win_checks DROP COLUMN method; ALTER TABLE win_checks DROP COLUMN reply_checked_at');
    old.db.prepare("INSERT INTO win_checks (event_id, state, next_at, updated_at) VALUES (?, 'waiting', ?, ?)").run(id, '2027-01-02', '2027-01-01');
    old.close();
    const upgraded = new Store(path);
    try {
      assert.equal(upgraded.get(id).status, 'queued');
      assert.equal(upgraded.get(id).express, 0);
      assert.equal(upgraded.wins.find(id)?.method, 'unknown');
      assert.equal(upgraded.wins.find(id)?.next_at, '2027-01-02');
      upgraded.wins.markThreadChecked(id);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const HOLD_LOCK = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('BEGIN EXCLUSIVE; CREATE TABLE held (id INTEGER)');
process.stdout.write('held');
setTimeout(() => { db.exec('COMMIT'); db.close(); }, 500);
`;

test('다른 실행이 DB 를 잠그고 있으면 풀릴 때까지 기다려 연다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssalmuck-lock-'));
  const path = join(dir, 'events.db');
  const holder = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', HOLD_LOCK, path], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(holder, 'exit');
  try {
    await once(holder.stdout, 'data');
    const store = new Store(path);
    store.setMeta('opened', 'yes');
    assert.equal(store.getMeta('opened'), 'yes');
    store.close();
  } finally {
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
