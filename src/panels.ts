import { mayReview } from './incidents.js';
import { createHmac } from 'node:crypto';
import { actor, event, latest, notify, panelFor, rule, sorted, version } from './model.js';
import type { Actor, Assignment, Contestant, Desk, Panel } from './model.js';
import { id, integer, object, restrict, string } from './input.js';
import type { Inputs } from './input.js';

export function eligible(state: Desk, work: Contestant, reviewer: Actor) {
  if (!mayReview(state,work.id,work.version)) return false;
  if (reviewer.role !== 'reviewer' || reviewer.load <= 0 || !reviewer.languages.includes(work.language) ||
      !reviewer.categories.includes(work.category) || work.exclusions.includes(reviewer.id)) return false;
  const affiliations = new Set(work.authors.map(person => actor(state, person).affiliation));
  return !affiliations.has(reviewer.affiliation);
}

export function available(assignment: Assignment, now: number) {
  return assignment.ended === undefined && now < assignment.due;
}

export function loads(state: Desk) {
  const result = new Map<string, number>();
  for (const panel of state.panels) {
    for (const item of panel.assignments) {
      if (available(item, state.now)) result.set(item.reviewer, 1 + (result.get(item.reviewer) ?? 0));
    }
  }
  return result;
}

function closeStale(state: Desk, panel: Panel) {
  for (const assignment of panel.assignments) {
    if (assignment.ended === undefined && assignment.due <= state.now) {
      assignment.terminal = 'replaced';
      assignment.ended = state.now;
      notify(state, assignment.reviewer, 'review-ended', assignment.alias);
    }
  }
}

export function coverage(state: Desk, panel: Panel | undefined) {
  if (!panel) return { scored: 0, assigned: 0, missing: state.policy.panelSize, ignored: 0 };
  const complete = state.ballots.filter(ballot => ballot.panel === panel.id &&
    panel.assignments.some(item => item.alias === ballot.alias && item.terminal === 'scored') &&
    !panel.recused.includes(ballot.reviewer));
  const active = panel.assignments.filter(item => available(item, state.now));
  return { scored: complete.length, assigned: active.length,
    missing: Math.max(0, state.policy.panelSize - complete.length - active.length),
    ignored: state.ballots.filter(b => b.panel === panel.id).length - complete.length };
}

function opaque(secret: string, work: Contestant, sequence: number, reviewer: string) {
  return 'M' + createHmac('sha256', secret)
    .update(JSON.stringify([work.id, work.version, sequence, reviewer])).digest('hex').slice(0, 32);
}

function reviewWindow(state: Desk) {
  rule(state.now >= state.policy.intakeUntil && state.now < state.policy.reviewUntil,
    'review-window', '当前不在评阅期', 409);
}

export function fillPanel(state: Desk, by: string, data: Inputs, secret: string) {
  actor(state, by, 'editor');
  reviewWindow(state);
  restrict(data, ['work', 'version', 'due'], 'panel');
  const work = version(state, id(data.work, 'work'), integer(data.version, 'version', 1, 1000));
  rule(latest(state, work.id) === work && work.withdrawnAt === undefined, 'stale-version', '版本已失效', 409);
  rule(mayReview(state,work.id,work.version),'excluded-work','该稿已由核查决定排除',409);
  const due = integer(data.due, 'due', state.now + 1, state.policy.reviewUntil);
  let panel = panelFor(state, work);
  if (!panel) {
    panel = { id: 'P' + (++state.serial), work: work.id, version: work.version,
      recused: [], assignments: [], createdAt: state.now };
    state.panels.push(panel);
  }
  closeStale(state, panel);
  const missing = coverage(state, panel).missing;
  const seen = new Set(panel.assignments.map(item => item.reviewer));
  const used = loads(state);
  const options = state.policy.actors.filter(person => eligible(state, work, person) &&
    !seen.has(person.id) && !panel!.recused.includes(person.id) && (used.get(person.id) ?? 0) < person.load);
  options.sort((a, b) => (used.get(a.id) ?? 0) - (used.get(b.id) ?? 0) || sorted(a.id, b.id));
  for (const reviewer of options.slice(0, missing)) {
    const alias = opaque(secret, work, ++state.serial, reviewer.id);
    const item = { alias, work: work.id, version: work.version, reviewer: reviewer.id,
      assignedAt: state.now, due };
    panel.assignments.push(item);
    notify(state, reviewer.id, 'review-assigned', alias);
    event(state, by, 'review-assigned', { panel: panel.id, alias, reviewer: reviewer.id }, work.id);
  }
  return { panel, ...coverage(state, panel) };
}

export function findAssignment(state: Desk, by: string, alias: string) {
  actor(state, by, 'reviewer');
  for (const panel of state.panels) {
    const item = panel.assignments.find(value => value.alias === alias && value.reviewer === by);
    if (item) return { item, panel, work: version(state, item.work, item.version) };
  }
  rule(false, 'missing-assignment', '找不到此评审任务', 404);
}

export function cast(state: Desk, by: string, data: Inputs) {
  reviewWindow(state);
  restrict(data, ['alias', 'scores', 'note'], 'ballot');
  const { item, panel, work } = findAssignment(state, by, id(data.alias, 'alias'));
  rule(available(item, state.now) && !panel.recused.includes(by), 'assignment-closed', '评审任务无效或已提交', 409);
  const raw = object(data.scores, 'scores');
  restrict(raw, state.policy.criteria.map(item => item.id), 'scores');
  const scores = Object.fromEntries(state.policy.criteria.map(criterion =>
    [criterion.id, integer(raw[criterion.id], criterion.id, 0, 100)]));
  const ballot = { alias: item.alias, panel: panel.id, work: work.id, version: work.version, reviewer: by,
    scores, note: string(data.note, 'note', 1500), at: state.now };
  item.ended = state.now;
  item.terminal = 'scored';
  state.ballots.push(ballot);
  event(state, by, 'ballot-received', { alias: item.alias }, work.id);
  return { alias: item.alias, received: ballot.at };
}

export function recuse(state: Desk, by: string, data: Inputs) {
  reviewWindow(state);
  restrict(data, ['alias', 'reason'], 'recusal');
  const { item, panel, work } = findAssignment(state, by, id(data.alias, 'alias'));
  rule(item.terminal === 'scored' || available(item, state.now), 'assignment-closed', '该任务不能申报回避', 409);
  rule(!panel.recused.includes(by), 'already-recused', '本稿已申报回避', 409);
  const reason = string(data.reason, 'reason', 500);
  panel.recused.push(by);
  panel.recused.sort(sorted);
  item.terminal = 'recused';
  item.ended = state.now;
  event(state, by, 'review-recused', { alias: item.alias, reason }, work.id);
  for (const editor of state.policy.actors.filter(person => person.role === 'editor')) {
    notify(state, editor.id, 'review-gap', panel.id);
  }
  return { alias: item.alias, recused: true };
}
