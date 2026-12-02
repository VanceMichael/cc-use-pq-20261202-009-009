import { actor, award, latest, panelFor, rule, version } from './model.js';
import type { Desk, InboxItem } from './model.js';
import { available, coverage, eligible, findAssignment, loads } from './panels.js';
import { currentWorks } from './intake.js';
import { coverageAt } from './rights.js';
import { ranking } from './awards.js';

export function assignmentView(state: Desk, reviewer: string, alias: string) {
  const { item, work } = findAssignment(state, reviewer, alias);
  rule(available(item, state.now), 'assignment-closed', '评审任务不可再查看', 409);
  return {
    alias, language: work.language, category: work.category, material: work.anonymousText,
    due: item.due, criteria: state.policy.criteria,
  };
}

export function personalQueue(state: Desk, reviewer: string) {
  actor(state, reviewer, 'reviewer');
  const items = state.panels.flatMap(panel => panel.assignments.filter(item =>
    item.reviewer === reviewer && available(item, state.now)));
  return {
    time: state.now,
    tasks: items.map(item => {
      const work = version(state, item.work, item.version);
      return { alias: item.alias, due: item.due, language: work.language, category: work.category };
    }),
  };
}

export function authorView(state: Desk, by: string, id: string) {
  const row = latest(state, id);
  rule(row && row.authors.includes(by), 'missing-work', '找不到可查的稿件', 404);
  return currentWorks(state).filter(item => item.id === id).map(work => ({
    work, history: state.works.filter(row => row.id === id).map(row => row.version),
    decision: state.decisions[0]?.rows.find(row => row.work === id) ?? null,
    grants: state.grants.filter(row => row.author === by && row.work === id),
    authorizations: coverageAt(state, work.id, work.version, state.now),
  }))[0];
}

export function editorQueue(state: Desk, by: string) {
  actor(state, by, 'editor');
  const usage = loads(state);
  const rows = currentWorks(state).map(work => {
    const panel = panelFor(state, work);
    const tried = new Set(panel?.assignments.map(row => row.reviewer) ?? []);
    return {
      work: work.id, version: work.version, title: work.title, language: work.language,
      withdrawn: work.withdrawnAt !== undefined, ...coverage(state, panel),
      eligibleAvailable: state.policy.actors.filter(person => eligible(state, work, person) &&
        !tried.has(person.id) && (usage.get(person.id) ?? 0) < person.load).length,
      panel: panel?.id ?? null,
    };
  });
  return { now: state.now, rows, loads: [...usage.entries()].map(([actor, active]) => ({ actor, active })) };
}

export function editorDecision(state: Desk, by: string, name?: string) {
  actor(state, by, 'editor');
  return name ? award(state, name) : { final: state.decisions[0] ?? null, projected: ranking(state), at: state.now };
}

export function notices(state: Desk, by: string, after: number, limit: number, unread: boolean) {
  actor(state, by);
  const data = state.inbox.filter(item => item.to === by && item.number > after &&
    (!unread || item.readAt === undefined));
  const visible = data.slice(0, limit);
  return { items: visible, next: data.length > limit ? visible.at(-1)!.number : null };
}

export function libraryView(state: Desk, by: string) {
  actor(state, by, 'library');
  return state.deposits.filter(row => row.storage === by).map(row => {
    const work = version(state, row.work, row.version);
    return { ...row, title: work.title, category: work.category, language: work.language,
      entitlement: coverageAt(state, row.work, row.version, state.now, true),
      receipt: state.events.findLast(event => event.type === 'deposit-accepted' &&
        typeof event.data === 'object' && event.data && 'deposit' in event.data &&
        event.data.deposit === row.id)?.data ?? null };
  });
}

export function publicNotice(state: Desk, name: string) {
  const value = state.announcements.find(item => item.id === name);
  rule(value, 'missing-announcement', '没有该公开结果', 404);
  return value;
}

export function traceWork(state: Desk, by: string, id: string, from: number, to: number) {
  actor(state, by, 'editor');
  rule(latest(state, id), 'missing-work', '找不到历史稿件', 404);
  return state.events.filter(item => item.work === id && item.at >= from && item.at < to);
}
