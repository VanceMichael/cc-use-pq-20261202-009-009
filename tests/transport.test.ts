import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { application } from '../src/http.js';
import { desk, panel, submission } from './fixtures.js';

async function start(t: TestContext) {
  const fixture = desk();
  const server = application(fixture.store, error => assert.fail(String(error)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
    fixture.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  function headers(by?: string, content = 'application/json') {
    return { 'content-type': content, ...(by ? { 'x-desk-actor': by } : {}) };
  }
  return {
    fixture,
    get: (path: string, by?: string) => fetch(url + path, { headers: headers(by) }),
    post: (path: string, value: string | Uint8Array<ArrayBuffer>, by?: string, content?: string) =>
      fetch(url + path, { headers: headers(by, content), method: 'POST', body: value }),
  };
}

test('访问路径、方法、重复参数、请求格式和大小均通过实际 HTTP 验证', async t => {
  const app = await start(t);
  const health = await app.get('/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await health.json(), { status: 'ready', policy: 'SpringInk' });
  const wrong = await app.post('/health', '{}');
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'GET');
  assert.equal((await app.get('/repositories')).status, 404);
  assert.equal((await app.get('/works/%Z9', 'Jun')).status, 400);
  assert.equal((await app.get('/health?limit=2')).status, 400);
  assert.equal((await app.get('/inbox?limit=1&limit=2', 'Lark')).status, 400);
  assert.equal((await app.get('/inbox?unread=1', 'Lark')).status, 400);
  assert.equal((await app.post('/commands', '{}', 'Lark', 'text/plain')).status, 415);
  assert.equal((await app.post('/commands', 'broken', 'Lark')).status, 400);
  const invalid = await app.post('/commands', Uint8Array.of(255, 254), 'Lark');
  assert.equal((await invalid.json() as {code: string}).code, 'invalid-unicode');
  const excessive = await app.post('/commands', 'x'.repeat(600001), 'Lark');
  assert.equal(excessive.status, 413);
  assert.equal(app.fixture.state.revision, 0);
});

test('HTTP 路由绑定操作主体，评委只能读自己的匿名材料和待办', async t => {
  const app = await start(t);
  const f = app.fixture;
  const value = JSON.stringify({ action: 'submit', actor: 'Lark', key: 'Receive', at: 4, data: submission() });
  const refused = await app.post('/commands', value, 'Jun');
  assert.equal(refused.status, 403);
  assert.equal((await refused.json() as {code: string}).code, 'actor-mismatch');
  const accepted = await app.post('/commands', value, 'Lark');
  assert.equal(accepted.status, 200);
  const repeated = await app.post('/commands', value, 'Lark');
  assert.equal((await repeated.json() as {replay: boolean}).replay, true);
  const p = panel(f).panel;
  const { alias, reviewer } = p.assignments[0];
  for (const path of ['/reviews', '/reviews/' + alias, '/inbox']) {
    const response = await app.get(path, reviewer);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes(alias));
    for (const item of ['ManuscriptA', '雾中的图书馆', 'Lark', 'Jun', 'reviewer']) {
      assert.equal(body.includes(item), false);
    }
  }
  assert.equal((await app.get('/reviews/' + alias, p.assignments[1].reviewer)).status, 404);
  assert.equal((await app.get('/works/ManuscriptA', reviewer)).status, 404);
  assert.equal((await app.get('/works/ManuscriptA/unavailable', 'Lark')).status, 404);
  assert.equal((await app.get('/editors/queue', reviewer)).status, 403);
  assert.equal((await app.get('/works/ManuscriptA', 'Jun')).status, 200);
});

type Page = { items: { number: number; readAt?: number }[]; next: number | null };

test('通知游标在确认已读后稳定，不允许代他人确认', async t => {
  const app = await start(t);
  const f = app.fixture;
  f.op('submit', 'Lark', 1, submission());
  f.op('submit', 'Lark', 2, submission('Second'));
  const passage = await (await app.get('/inbox?limit=1', 'Jun')).json() as Page;
  assert.equal(passage.items.length, 1);
  assert.equal(passage.next, passage.items[0].number);
  const first = passage.next;
  assert.ok(first);
  const after = await (await app.get('/inbox?after=' + first + '&limit=1', 'Jun')).json() as Page;
  assert.equal(after.items.length, 1);
  assert.ok(after.items[0].number > first);
  assert.equal(after.next, null);
  const data = { number: first };
  const wrong = await app.post('/commands', JSON.stringify({ action: 'acknowledge', actor: 'Lark', at: 3, key: 'Read', data }), 'Lark');
  assert.equal(wrong.status, 404);
  f.op('acknowledge', 'Jun', 3, data);
  const unread = await (await app.get('/inbox', 'Jun')).json() as Page;
  const all = await (await app.get('/inbox?unread=false', 'Jun')).json() as Page;
  assert.deepEqual(unread.items.map((row: { number: number }) => row.number), [after.items[0].number]);
  assert.equal(all.items[0].readAt, 3);
});
