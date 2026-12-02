import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { samplePolicy } from '../src/sample.js';
import { fingerprint } from '../src/digest.js';
import { Store } from '../src/store.js';
import { desk, fails, panel, score, submission } from './fixtures.js';

test('重启后回执与匿名身份不变，冲突请求和乱序时钟不改变状态', t => {
  const path = mkdtempSync(join(tmpdir(), 'prize-durable-'));
  const file = join(path, 'books.sqlite');
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const original = desk(file);
  const request = { action: 'submit', actor: 'Lark', key: 'Receive', at: 5, data: submission() };
  const receipt = original.store.dispatch(request);
  const group = panel(original).panel;
  score(original, group.assignments[0], 22);
  const checkpoint = original.state;
  original.close();
  const recovered = new Store(file, samplePolicy);
  try {
    assert.deepEqual(recovered.snapshot(), checkpoint);
    assert.deepEqual(recovered.dispatch(request), { ...receipt, replay: true });
    assert.equal(recovered.replay('Editor', 0).works, 0);
    assert.equal(recovered.replay('Editor', 3).digest, fingerprint(checkpoint));
    assert.deepEqual(recovered.compare('Editor', 0, 3).versionChanges,
      [{ id: 'ManuscriptA', previous: null, current: 1, withdrawn: false }]);
    assert.equal(recovered.compare('Editor', 1, 3).newBallots, 1);
    fails(() => recovered.replay('Lark', 3), 'not-authorized');
    fails(() => recovered.replay('Editor', 4), 'missing-revision');
    fails(() => recovered.dispatch({ ...request, at: 6 }), 'key-conflict');
    fails(() => recovered.dispatch({ ...request, key: 'OldClock' }), 'clock-regression');
    assert.equal(recovered.snapshot().revision, 3);
  } finally {
    recovered.close();
  }
  fails(() => new Store(file, { ...samplePolicy, qualifyingScore: 88 }), 'policy-conflict');
});

test('篡改日志不会通过重放，直接修改台账也会报完整性错误', t => {
  const path = mkdtempSync(join(tmpdir(), 'prize-corrupt-'));
  const file = join(path, 'books.sqlite');
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const f = desk(file);
  f.op('submit', 'Lark', 2, submission());
  f.close();
  const edit = new DatabaseSync(file);
  edit.prepare('UPDATE receipts SET body=? WHERE revision=1').run('{}');
  const inspection = new Store(file, samplePolicy);
  try {
    assert.equal(inspection.snapshot().revision, 1);
    fails(() => inspection.replay('Editor', 1), 'integrity-error');
    edit.prepare('UPDATE state SET hash=?').run('bad');
    fails(() => inspection.snapshot(), 'integrity-error');
  } finally {
    inspection.close();
    edit.close();
  }
});

test('导入先做全文件结构校验，业务失败后以原编号重跑已登记的前缀', t => {
  const path = mkdtempSync(join(tmpdir(), 'prize-import-'));
  const file = join(path, 'books.sqlite');
  const input = join(path, 'commands.jsonl');
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const first = { action: 'submit', actor: 'Lark', key: 'First', at: 2, data: submission() };
  const second = { action: 'submit', actor: 'Lark', key: 'Next', at: 3, data: submission() };
  const third = { action: 'submit', actor: 'Lark', key: 'Third', at: 4, data: submission('Separate') };
  const write = (...events: unknown[]) => writeFileSync(input, events.map(x => JSON.stringify(x)).join('\r\n'));
  function run(...args: string[]) {
    return spawnSync(process.execPath, ['dist/src/local.js', ...args], {
      encoding: 'utf8',
      env: { ...process.env, PRIZE_DB: file, PRIZE_POLICY: '' },
    });
  }
  write(first, first);
  const duplicated = run('apply', input);
  assert.equal(duplicated.status, 1);
  assert.match(duplicated.stderr, /"line":2,"code":"duplicate-input"/);
  assert.equal(duplicated.stdout, '');
  write(first, second, third);
  const interrupted = run('apply', input);
  assert.equal(interrupted.status, 1);
  assert.match(interrupted.stderr, /"line":2,"code":"stale-version"/);
  const registered = JSON.parse(interrupted.stdout.trim());
  assert.equal(registered.key, 'First');
  assert.equal(registered.replay, false);
  write(first, { ...second, data: submission('ManuscriptA', { previous: 1 }) }, third);
  const resumed = run('apply', input);
  assert.equal(resumed.status, 0, resumed.stderr);
  const lines = resumed.stdout.trim().split('\n').map(value => JSON.parse(value));
  assert.equal(lines[0].replay, true);
  assert.deepEqual(lines.at(-1), { imported: 2, replayed: 1, completed: 3 });
  const replay = run('replay', 'Editor', '3');
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).works, 3);
});
