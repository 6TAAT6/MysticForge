import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isMainThread, parentPort, workerData, Worker } from 'node:worker_threads';
import { applyCreditChange, getCreditsOverview, InsufficientCreditsError } from '../../server/credits.ts';
import { openDatabase } from '../../server/db.ts';

if (!isMainThread) {
  // 分别打开同一个磁盘库，等所有连接就绪后同时提交，避免在同一事件循环内串行模拟并发。
  const { dbPath, index, start } = workerData;
  const db = openDatabase({ dbPath });
  parentPort!.postMessage('ready');
  Atomics.wait(start, 0, 0);
  try {
    const result = applyCreditChange(db, {
      userId: 'u', delta: -30, bizType: 'consume', idempotencyKey: `charge-${index}`, note: '并发扣减',
    });
    parentPort!.postMessage(result.applied ? 'applied' : 'duplicate');
  } catch (error) {
    if (!(error instanceof InsufficientCreditsError)) throw error;
    parentPort!.postMessage('insufficient');
  } finally {
    db.close();
  }
} else {
  test('磁盘库启用 WAL，多连接同时扣款时只允许三笔成功且余额不为负', { timeout: 15000 }, async t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mf-concurrency-'));
    const dbPath = path.join(dir, 'mysticforge.db');
    const db = openDatabase({ dataDir: dir });
    const workers: Worker[] = [];
    t.after(async () => {
      await Promise.all(workers.map(worker => worker.terminate()));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    assert.equal(db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1);
    assert.equal(db.prepare('PRAGMA busy_timeout').get()!.timeout, 5000);
    db.exec(`INSERT INTO users VALUES ('u','13800000001','用户','admin',NULL,NULL,'2026-01-01');
      INSERT INTO credit_accounts (user_id, updated_at) VALUES ('u', '2026-01-01');`);
    applyCreditChange(db, { userId: 'u', delta: 100, bizType: 'welcome', idempotencyKey: 'welcome:u', note: '新人' });
    const start = new Int32Array(new SharedArrayBuffer(4));
    for (let index = 0; index < 6; index++) {
      workers.push(new Worker(new URL(import.meta.url), { workerData: { dbPath, index, start } }));
    }
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const pending = Promise.all(workers.map(worker => once(worker, 'message')));
    Atomics.store(start, 0, 1);
    Atomics.notify(start, 0);
    const results = (await pending).flat().sort();
    assert.deepEqual(results, ['applied', 'applied', 'applied', 'insufficient', 'insufficient', 'insufficient']);
    const overview = getCreditsOverview(db, 'u');
    assert.equal(overview.balance, 10);
    assert.equal(overview.totalSpent, 90);
    assert.deepEqual(overview.ledger.map(item => item.balanceAfter), [10, 40, 70, 100]);
  });
}
