import assert from 'node:assert/strict';
import type { Inputs } from '../src/input.js';
import type { Assignment, Decision, Panel } from '../src/model.js';
import { samplePolicy } from '../src/sample.js';
import { Store } from '../src/store.js';

export const digest = 'f'.repeat(64);

export function desk(file = ':memory:') {
  const store = new Store(file, samplePolicy);
  let next = 0;
  return {
    store,
    get state() { return store.snapshot(); },
    op<T = unknown>(action: string, actor: string, at: number, data: Inputs, key = 'K' + ++next) {
      return store.dispatch({ action, actor, at, data, key }).receipt.result as T;
    },
    close() { store.close(); },
  };
}

export type DeskFixture = ReturnType<typeof desk>;

export function submission(id = 'ManuscriptA', fields: Inputs = {}) {
  return {
    id, previous: 0, title: '雾中的图书馆', text: '无署名的评阅文本。',
    authors: ['Lark', 'Jun'], language: 'zh', category: 'novel', ...fields,
  };
}

export function panel(f: DeskFixture, work = 'ManuscriptA', due = 65, at = 20) {
  return f.op<{ panel: Panel; missing: number }>('fillPanel', 'Editor', at, { work, version: 1, due });
}

export function score(f: DeskFixture, item: Assignment, at: number, voice = 92, structure = 84) {
  return f.op('cast', item.reviewer, at, {
    alias: item.alias, scores: { voice, structure }, note: '人物推进和叙述节奏。',
  });
}

export function winner(f: DeskFixture) {
  f.op('submit', 'Lark', 4, submission());
  const { panel: row } = panel(f);
  score(f, row.assignments[0], 22);
  score(f, row.assignments[1], 23, 88, 86);
  return f.op<Decision>('freeze', 'Editor', 90, { id: 'Awards' });
}

export function grant(f: DeskFixture, id: string, author: string, fields: Inputs = {}, at = 100) {
  f.op('registerGrant', author, at, {
    id, work: 'ManuscriptA', version: 1,
    language: 'zh', use: 'reading-room', region: 'Local', starts: 140, ends: 300,
    ...fields,
  });
}

export const catalog = { language: 'en', use: 'public-catalog', starts: 160, ends: 250 };

export function completeRights(f: DeskFixture) {
  grant(f, 'LarkOne', 'Lark', { ends: 220 });
  grant(f, 'LarkTwo', 'Lark', { starts: 220 });
  grant(f, 'JunRead', 'Jun');
  grant(f, 'LarkCatalog', 'Lark', catalog);
  grant(f, 'JunCatalog', 'Jun', catalog);
}

export function offer(f: DeskFixture, id = 'DepositOne', at = 120, storage = 'Library') {
  return f.op('offer', 'Editor', at,
    { id, work: 'ManuscriptA', version: 1, decision: 'Awards', storage, checksum: digest });
}

export function fails(handler: () => unknown, code: string) {
  assert.throws(handler, { key: code });
}
