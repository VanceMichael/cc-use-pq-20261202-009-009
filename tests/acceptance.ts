import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Inputs } from '../src/input.js';
import type { Decision, Panel } from '../src/model.js';
import { application } from '../src/http.js';
import { Store } from '../src/store.js';
import { samplePolicy } from '../src/sample.js';
import { digest, submission } from './fixtures.js';

const temporary = mkdtempSync(join(tmpdir(), 'prize-scenario-'));
const database = join(temporary, 'activity.sqlite');
const store = new Store(database, samplePolicy);
const server = application(store);
let step = 0;

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const listening = server.address();
  assert.ok(listening && typeof listening !== 'string');
  const origin = 'http://127.0.0.1:' + listening.port;
  async function get<T>(path: string, role?: string, status = 200): Promise<T> {
    const response = await fetch(origin + path, { headers: role ? { 'x-desk-actor': role } : {} });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value as T;
  }
  async function op<T = unknown>(action: string, actor: string, at: number, data: Inputs, status = 200) {
    const response = await fetch(origin + '/commands', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-desk-actor': actor },
      body: JSON.stringify({ action, actor, at, data, key: 'Step' + (++step) }),
    });
    const value = await response.json() as { receipt?: {result: unknown} };
    assert.equal(response.status, status, JSON.stringify(value));
    return (status === 200 ? value.receipt?.result : value) as T;
  }
  await get('/health');
  await op('submit', 'Lark', 3, submission());
  const panel = await op<{ panel: Panel }>('fillPanel', 'Editor', 20, { work: 'ManuscriptA', version: 1, due: 70 });
  const [a, b, c] = panel.panel.assignments;
  const anonymous = await get<{ material: string }>('/reviews/' + a.alias, a.reviewer);
  assert.equal(anonymous.material, '无署名的评阅文本。');
  await get('/reviews/' + a.alias, b.reviewer, 404);
  for (const item of [a, b, c]) {
    await op('cast', item.reviewer, 23, { alias: item.alias, scores: { voice: 91, structure: 88 }, note: '通过评阅' });
  }
  await op('recuse', a.reviewer, 24, { alias: a.alias, reason: '核查后回避本稿' });
  const selection = await op<Decision>('freeze', 'Editor', 90, { id: 'Final' });
  assert.deepEqual(selection.rows.map(item => [item.result, item.complete, item.score]), [['selected', 2, 89.8]]);
  await get('/announcements/Gazette', undefined, 404);
  await op('announce', 'Editor', 92, { id: 'Gazette', decision: 'Final' });
  const notice = await get<{ selected: { title: string }[] }>('/announcements/Gazette');
  assert.equal(notice.selected[0].title, '雾中的图书馆');
  for (const by of ['Lark', 'Jun']) {
    for (const [index, scope] of samplePolicy.demand.entries()) {
      if (by === 'Jun' && index === 1) continue;
      await op('registerGrant', by, 100, { work: 'ManuscriptA', version: 1, id: by + index, ...scope });
    }
  }
  const dispatch = {
    id: 'ReadingRoom', work: 'ManuscriptA', version: 1, storage: 'Library', checksum: digest, decision: 'Final',
  };
  const rejected = await op<{ code: string }>('offer', 'Editor', 103, dispatch, 409);
  assert.equal(rejected.code, 'insufficient-rights');
  assert.equal(store.snapshot().deposits.length, 0);
  await op('registerGrant', 'Jun', 104,
    { work: 'ManuscriptA', version: 1, id: 'MissingConsent', ...samplePolicy.demand[1] });
  await op('offer', 'Editor', 105, dispatch);
  const material = { id: 'ReadingRoom', checksum: digest };
  await op('accept', 'Branch', 107, material, 404);
  const receipt = await op('accept', 'Library', 108, material);
  const proof = await get<{ receipt: unknown }>('/deposits/ReadingRoom/proof', 'Library');
  assert.deepEqual(proof.receipt, receipt);
  const checked = await fetch(origin + '/verify', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(proof),
  });
  assert.equal(checked.status, 200);
  assert.equal((await checked.json() as {valid: boolean}).valid, true);
  const acceptedVersion = store.snapshot().revision;
  await op('revokeGrant', 'Jun', 180, { id: 'MissingConsent', reason: '撤回后续公开利用权' });
  const outlook = await get<{ report: { status: string }[] }>('/decisions/Final/handoff', 'Editor');
  assert.equal(outlook.report[0].status, 'withdrawal-unconfirmed');
  await op('acknowledgeRecall', 'Library', 181, { ...material, note: '已下架' });
  const manifest = await get<{ rows: { currentStatus: string; withdrawalConfirmedAt: number; futureUse: boolean }[] }>(
    '/deposits/manifest?from=180&to=182', 'Library');
  assert.deepEqual(manifest.rows.map(row => [row.currentStatus, row.withdrawalConfirmedAt, row.futureUse]),
    [['recalled', 181, false]]);
  assert.deepEqual(await get('/announcements/Gazette'), notice);
  assert.deepEqual(await get('/deposits/ReadingRoom/proof', 'Library'), proof);
  const compare = store.compare('Editor', acceptedVersion, store.snapshot().revision);
  assert.deepEqual(compare.deposits.map(row => [row.old, row.current]), [['accepted', 'recalled']]);
  await new Promise<void>(resolve => server.close(() => resolve()));
  const reopen = new Store(database, samplePolicy);
  try {
    const version = reopen.snapshot().revision;
    assert.equal(reopen.replay('Editor', version).deposits, 1);
    assert.equal(reopen.snapshot().deposits[0].status, 'recalled');
  } finally {
    reopen.close();
  }
  console.log(JSON.stringify({ acceptance: 'passed', selection: 'Final', custody: 'recalled', replay: 'verified' }));
} finally {
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(temporary, { recursive: true, force: true });
}
