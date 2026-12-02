import { categories, languages, actor, event, latest, notify, panelFor, rule } from './model.js';
import type { Contestant, Desk } from './model.js';
import { enumeration, id, ids, integer, restrict, string } from './input.js';
import type { Inputs } from './input.js';

function endPanel(state: Desk, work: Contestant, why: 'replaced' | 'withdrawn') {
  const panel = panelFor(state, work);
  for (const assignment of panel?.assignments ?? []) {
    if (assignment.ended !== undefined) continue;
    assignment.ended = state.now;
    assignment.terminal = why;
    notify(state, assignment.reviewer, 'review-ended', assignment.alias);
  }
}

export function submit(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'author');
  restrict(data, ['id', 'previous', 'title', 'text', 'authors', 'language', 'category', 'exclusions'], 'submission');
  rule(state.now < state.policy.intakeUntil, 'intake-closed', '已过收稿时间', 409);
  const work = id(data.id, 'id');
  const predecessor = integer(data.previous, 'previous', 0, 1000);
  const current = latest(state, work);
  rule(!current || current.owner === by, 'missing-work', '找不到该申请的可编辑稿件', 404);
  rule((current?.version ?? 0) === predecessor && current?.withdrawnAt === undefined,
    'stale-version', '稿件版本已变更或撤下', 409);
  const authors = ids(data.authors, 'authors', 1, 12);
  rule(authors.includes(by), 'not-owner', '登记人须在作者名单内');
  for (const person of authors) actor(state, person, 'author');
  if (current) {
    rule(current.authors.join('/') === authors.join('/'), 'author-change', '修订不得改变已登记作者', 409);
    endPanel(state, current, 'replaced');
  }
  const exclusions = ids(data.exclusions ?? [], 'exclusions', 0, 30);
  for (const person of exclusions) actor(state, person, 'reviewer');
  const row = {
    id: work, version: predecessor + 1, owner: by, authors,
    title: string(data.title, 'title', 160),
    anonymousText: string(data.text, 'text', 30000),
    language: enumeration(data.language, languages, 'language'),
    category: enumeration(data.category, categories, 'category'),
    exclusions, submittedAt: state.now,
  };
  state.works.push(row);
  event(state, by, 'work-submitted', { version: row.version, authors }, work);
  for (const person of authors) notify(state, person, 'work-registered', work);
  return row;
}

export function withdraw(state: Desk, by: string, data: Inputs) {
  restrict(data, ['id', 'version', 'reason'], 'withdrawal');
  const idValue = id(data.id, 'id');
  const row = latest(state, idValue);
  rule(row?.owner === by, 'missing-work', '找不到可撤回的稿件', 404);
  rule(row.version === integer(data.version, 'version', 1, 1000),
    'stale-version', '稿件版本已变更', 409);
  rule(state.decisions.length === 0 && row.withdrawnAt === undefined, 'withdrawal-closed', '目前不能撤下稿件', 409);
  const reason = string(data.reason, 'reason');
  row.withdrawnAt = state.now;
  endPanel(state, row, 'withdrawn');
  event(state, by, 'work-withdrawn', { version: row.version, reason }, row.id);
  for (const person of row.authors) notify(state, person, 'work-withdrawn', row.id);
  return row;
}

export function currentWorks(state: Desk) {
  return [...new Map(state.works.map(item => [item.id, item])).values()];
}
