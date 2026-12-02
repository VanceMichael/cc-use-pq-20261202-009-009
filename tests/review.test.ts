import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewAllocation } from '../src/allocation.js';
import { ranking } from '../src/awards.js';
import { concernBoard } from '../src/incidents.js';
import { policy } from '../src/input.js';
import type { Contestant, Decision } from '../src/model.js';
import { coverage, loads } from '../src/panels.js';
import { samplePolicy } from '../src/sample.js';
import { assignmentView, publicNotice } from '../src/views.js';
import { desk, fails, panel, score, submission } from './fixtures.js';

test('规程校验权重、日期和身份，规范化结果不修改原对象', () => {
  const raw = structuredClone(samplePolicy);
  const reverse = raw.actors.map(person => person.id).reverse();
  raw.actors.reverse();
  const result = policy(raw);
  assert.deepEqual(raw.actors.map(item => item.id), reverse);
  assert.deepEqual(result.criteria.map(item => item.id), ['structure', 'voice']);
  assert.deepEqual(result.actors.map(item => item.id), [...reverse].sort());
  fails(() => policy({ ...raw, reviewUntil: 20 }), 'invalid-integer');
  fails(() => policy({ ...raw, minimumScores: 4 }), 'invalid-integer');
  fails(() => policy({ ...raw, criteria: [{ id: 'voice', weight: 99 }] }), 'invalid-weights');
  fails(() => policy({ ...raw, actors: raw.actors.filter(item => item.role !== 'library') }), 'missing-role');
});

test('收稿记录版本、重传前件和真实作者列表', t => {
  const f = desk();
  t.after(() => f.close());
  const first = f.op<Contestant>('submit', 'Lark', 3, submission());
  assert.equal(first.version, 1);
  assert.deepEqual(first.authors, ['Jun', 'Lark']);
  fails(() => f.op('submit', 'Jun', 4, submission('ManuscriptA', { previous: 1 })), 'missing-work');
  fails(() => f.op('submit', 'Lark', 4, submission()), 'stale-version');
  fails(() => f.op('submit', 'Lark', 4, submission('ManuscriptA', { previous: 1, authors: ['Lark'] })), 'author-change');
  const second = f.op<Contestant>('submit', 'Lark', 6, submission('ManuscriptA', {
    previous: 1, title: '修订标题', text: '修改后的正文。',
  }));
  assert.equal(second.version, 2);
  assert.equal(second.title, '修订标题');
  assert.equal(f.state.works[0].title, first.title);
  assert.equal(f.state.now, 6);
  fails(() => f.op('submit', 'Lark', 20, submission('Late')), 'intake-closed');
  assert.equal(f.state.revision, 2);
});

test('撤稿立即撤销活跃匿名评阅，已撤稿不参加排名', t => {
  const f = desk();
  t.after(() => f.close());
  f.op('submit', 'Lark', 1, submission());
  const { panel: group } = panel(f);
  f.op('withdraw', 'Lark', 21, { id: 'ManuscriptA', version: 1, reason: '作者撤稿' });
  assert.ok(f.state.panels[0].assignments.every(item => item.terminal === 'withdrawn'));
  assert.equal(loads(f.state).size, 0);
  fails(() => score(f, group.assignments[0], 22), 'assignment-closed');
  fails(() => panel(f, 'ManuscriptA', 70, 22), 'stale-version');
  assert.equal(ranking(f.state)[0].result, 'withdrawn');
  assert.ok(f.state.inbox.some(row => row.type === 'review-ended' && row.to === group.assignments[0].reviewer));
});

test('先检核冲突和作者指定回避，评委仅可查看本人的匿名文本', t => {
  const f = desk();
  t.after(() => f.close());
  f.op('submit', 'Lark', 2, submission('PrivateCode', { exclusions: ['Oak'] }));
  const { panel: group, missing } = panel(f, 'PrivateCode');
  assert.equal(missing, 0);
  assert.deepEqual(group.assignments.map(row => row.reviewer), ['Elm', 'Pine', 'Reed']);
  const one = group.assignments[0];
  assert.match(one.alias, /^M[a-f0-9]{32}$/);
  const item = assignmentView(f.state, one.reviewer, one.alias);
  const view = JSON.stringify(item);
  assert.match(view, /无署名的评阅文本/);
  for (const secret of ['PrivateCode', '雾中的图书馆', 'Lark', 'Jun', 'Pine', 'Reed']) {
    assert.equal(view.includes(secret), false, secret);
  }
  fails(() => assignmentView(f.state, 'Oak', one.alias), 'missing-assignment');
  fails(() => assignmentView(f.state, 'Lark', one.alias), 'not-authorized');
});

test('到期后释放容量，不能迟交，也不会给相同评委重派同稿', t => {
  const f = desk();
  t.after(() => f.close());
  f.op('submit', 'Lark', 2, submission());
  const original = panel(f, 'ManuscriptA', 30).panel;
  assert.equal(loads(f.state).get(original.assignments[0].reviewer), 1);
  fails(() => score(f, original.assignments[0], 30), 'assignment-closed');
  const refreshed = panel(f, 'ManuscriptA', 80, 30);
  assert.equal(refreshed.missing, 2);
  assert.equal(refreshed.panel.assignments.length, 4);
  assert.equal(new Set(refreshed.panel.assignments.map(item => item.reviewer)).size, 4);
  assert.ok(refreshed.panel.assignments.slice(0, 3).every(item => item.terminal === 'replaced'));
  assert.equal(loads(f.state).size, 1);
});

test('全局分配能把唯一合格评委留给受限稿，也能拒绝过时计划', t => {
  const f = desk();
  t.after(() => f.close());
  f.op('submit', 'Lark', 2, submission('Broad'));
  f.op('submit', 'Lark', 3, submission('Narrow', { exclusions: ['Elm', 'Oak', 'Pine'] }));
  f.op('submit', 'Moss', 4, submission('Other', { authors: ['Moss'], exclusions: ['Oak', 'Pine', 'Rook'] }));
  f.op('tick', 'Editor', 20, {});
  const first = previewAllocation(f.state, 'Editor', {});
  assert.equal(first.filled, 5);
  assert.equal(first.count, 9);
  assert.equal(first.distribution.find(x => x.work === 'Narrow')?.assigned, 1);
  assert.equal(first.distribution.find(x => x.work === 'Other')?.assigned, 1);
  assert.equal(first.picks.filter(item => item.reviewer === 'Reed').length, 2);
  assert.equal(first.picks.find(item => item.work === 'Narrow')?.reviewer, 'Reed');
  assert.deepEqual(first, previewAllocation(f.state, 'Editor', {}));
  fails(() => f.op('applyAllocation', 'Editor', 21, { basis: first.basis, revision: first.revision, due: 80 }), 'plan-stale');
  assert.equal(f.state.now, 20);
  const subset = previewAllocation(f.state, 'Editor', { works: ['Narrow'] });
  assert.equal(subset.filled, 1);
  f.op('applyAllocation', 'Editor', 20, { basis: first.basis, revision: first.revision, due: 80 });
  for (const work of f.state.works) {
    const supply = f.state.panels.find(item => item.work === work.id);
    assert.ok(supply);
    assert.equal(new Set(supply.assignments.map(item => item.reviewer)).size, supply.assignments.length);
  }
  assert.ok([...loads(f.state).values()].every(count => count <= 2));
  fails(() => f.op('applyAllocation', 'Editor', 20, { basis: first.basis, revision: first.revision, due: 80 }), 'plan-stale');
});

test('评委提交后回避使票数低于门槛，旧票留档，补评才可入选', t => {
  const f = desk();
  t.after(() => f.close());
  f.op('submit', 'Lark', 1, submission());
  const first = panel(f).panel;
  score(f, first.assignments[0], 22, 100, 98);
  score(f, first.assignments[1], 23, 80, 83);
  fails(() => score(f, first.assignments[1], 24), 'assignment-closed');
  f.op('recuse', first.assignments[0].reviewer, 25,
    { alias: first.assignments[0].alias, reason: '确认身份关联' });
  assert.equal(ranking(f.state)[0].result, 'incomplete');
  assert.deepEqual(coverage(f.state, f.state.panels[0]), { scored: 1, assigned: 1, missing: 1, ignored: 1 });
  const next = panel(f, 'ManuscriptA', 85, 26).panel;
  score(f, next.assignments[3], 27, 86, 88);
  assert.equal(f.state.ballots.length, 3);
  const award = f.op<Decision>('freeze', 'Editor', 90, { id: 'Award' });
  assert.deepEqual(award.rows.map(item => [item.complete, item.score, item.result]), [[2, 84, 'selected']]);
});

test('同分按有效票数与投稿时点排序，公开清单只在单独发布后可读', t => {
  const f = desk();
  t.after(() => f.close());
  f.op('submit', 'Lark', 2, submission('Earlier'));
  f.op('submit', 'Lark', 3, submission('Later'));
  const a = panel(f, 'Earlier').panel;
  const b = panel(f, 'Later').panel;
  for (const item of [a.assignments[0], a.assignments[1], b.assignments[0], b.assignments[1]]) score(f, item, 28, 80, 90);
  const award = f.op<Decision>('freeze', 'Editor', 90, { id: 'Award' });
  assert.deepEqual(award.rows.map(item => [item.work, item.score, item.result]),
    [['Earlier', 84, 'selected'], ['Later', 84, 'reserve']]);
  fails(() => publicNotice(f.state, 'Issue'), 'missing-announcement');
  f.op('announce', 'Editor', 91, { id: 'Issue', decision: 'Award' });
  const notice = publicNotice(f.state, 'Issue');
  assert.deepEqual(notice.selected.map(item => item.work), ['Earlier']);
  assert.equal(JSON.stringify(notice).includes('reviewer'), false);
  fails(() => f.op('announce', 'Editor', 92, { id: 'Duplicate', decision: 'Award' }), 'announcement-frozen');
});

test('举报人与最终裁定人分离，排除直接销去活动席位并影响已评分稿排名', t => {
  const f = desk();
  t.after(() => f.close());
  f.op('submit', 'Lark', 1, submission());
  const p = panel(f).panel;
  score(f, p.assignments[0], 28);
  score(f, p.assignments[1], 29);
  const request = { id: 'ConcernA', work: 'ManuscriptA', version: 1, kind: 'prior-publication', evidence: '核查已刊版本。' };
  f.op('raiseConcern', 'Editor', 30, request);
  const conclusion = { id: 'ConcernA', result: 'excluded', note: '发布信息核对相同。' };
  fails(() => f.op('concludeConcern', 'Editor', 31, conclusion), 'not-independent');
  fails(() => f.op('freeze', 'Editor', 90, { id: 'Award' }), 'concern-pending');
  assert.equal(concernBoard(f.state, 'Editor').counts.open, 1);
  f.op('concludeConcern', 'EditorTwo', 40, conclusion);
  assert.equal(concernBoard(f.state, 'Editor').counts.excluded, 1);
  assert.equal(loads(f.state).size, 0);
  assert.equal(f.state.ballots.length, 2);
  const award = f.op<Decision>('freeze', 'Editor', 90, { id: 'Award' });
  assert.equal(award.rows[0].result, 'ineligible');
});
