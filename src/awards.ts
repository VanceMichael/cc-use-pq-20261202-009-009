import { actor, award, categories, event, notify, panelFor, rule, sorted, version } from './model.js';
import { beforeDecision, mayReview } from './incidents.js';
import type { Desk, Ranked } from './model.js';
import { id, restrict } from './input.js';
import type { Inputs } from './input.js';
import { currentWorks } from './intake.js';
import { fingerprint, median, rounded } from './digest.js';

export function ranking(state: Desk) {
  const ranked: Ranked[] = [];
  for (const work of currentWorks(state)) {
    const panel = panelFor(state, work);
    const scores = state.ballots.filter(ballot => ballot.panel === panel?.id &&
      panel.assignments.some(item => item.alias === ballot.alias && item.terminal === 'scored') &&
      !panel.recused.includes(ballot.reviewer));
    const base = { work: work.id, version: work.version, category: work.category,
      complete: scores.length, score: null, rubric: {}, order: null };
    if (work.withdrawnAt !== undefined) {
      ranked.push({ ...base, result: 'withdrawn' });
      continue;
    }
    if (!mayReview(state,work.id,work.version)) {
      ranked.push({ ...base,result:'ineligible' });
      continue;
    }
    if (scores.length < state.policy.minimumScores) {
      ranked.push({ ...base, result: 'incomplete' });
      continue;
    }
    const rubric = Object.fromEntries(state.policy.criteria.map(c =>
      [c.id, median(scores.map(ballot => ballot.scores[c.id]))]));
    const total = rounded(state.policy.criteria.reduce((sum, c) => sum + rubric[c.id] * c.weight / 100, 0));
    ranked.push({ ...base, score: total, rubric, result: total >= state.policy.qualifyingScore ?
      'reserve' : 'below-threshold' });
  }
  for (const category of categories) {
    const viable = ranked.filter(row => row.category === category && row.result === 'reserve');
    viable.sort((a, b) => b.score! - a.score! || b.complete - a.complete ||
      version(state, a.work, a.version).submittedAt - version(state, b.work, b.version).submittedAt ||
      sorted(a.work, b.work));
    viable.forEach((row, index) => {
      row.order = index + 1;
      if (index < state.policy.slots[category]) row.result = 'selected';
    });
  }
  return ranked.sort((a, b) => sorted(a.category, b.category) ||
    (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || sorted(a.work, b.work));
}

export function freeze(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'editor');
  restrict(data, ['id'], 'decision');
  rule(state.now >= state.policy.reviewUntil && state.now < state.policy.decisionUntil,
    'decision-window', '评选尚未开放或已截止', 409);
  rule(!state.decisions.length, 'decision-frozen', '已签发评选结果', 409);
  beforeDecision(state);
  const key = id(data.id, 'decision');
  const body = { id: key, at: state.now, rows: ranking(state) };
  const row = { ...body, digest: fingerprint(body) };
  state.decisions.push(row);
  event(state, by, 'award-frozen', { decision: key, digest: row.digest });
  for (const item of row.rows) {
    const work = version(state, item.work, item.version);
    for (const author of work.authors) notify(state, author, 'award-' + item.result, item.work);
  }
  return row;
}

export function announce(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'editor');
  restrict(data, ['id', 'decision'], 'announcement');
  const idValue = id(data.id, 'id');
  const decision = award(state, id(data.decision, 'decision'));
  rule(!state.announcements.some(row => row.id === idValue || row.decision === decision.id),
    'announcement-frozen', '此决议已发布', 409);
  const selected = decision.rows.filter(row => row.result === 'selected').map(row => ({
    work: row.work, version: row.version, title: version(state, row.work, row.version).title, category: row.category,
  }));
  const body = { id: idValue, decision: decision.id, at: state.now, selected };
  const row = { ...body, digest: fingerprint(body) };
  state.announcements.push(row);
  event(state, by, 'announcement-published', { id: idValue, decision: decision.id });
  return row;
}
