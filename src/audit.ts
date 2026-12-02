import { actor, latest, panelFor, rule, sorted, version } from './model.js';
import type { Desk } from './model.js';
import { available, coverage, eligible, loads } from './panels.js';
import { currentWorks } from './intake.js';
import { coverageAt } from './rights.js';
import { fingerprint, median, rounded } from './digest.js';

export function panelAudit(state: Desk, by: string, workId: string, versionId: number) {
  actor(state, by, 'editor');
  const found = latest(state, workId);
  rule(found, 'missing-work', '找不到此稿件', 404);
  const work = versionId ? version(state, workId, versionId) : found;
  const panel = panelFor(state, work);
  const data = coverage(state, panel);
  const possible = state.policy.actors.filter(item => eligible(state, work, item)).map(item => item.id);
  const materials = panel?.assignments.map(row => {
    const ballot = state.ballots.find(item => item.alias === row.alias);
    const admission = row.terminal === 'scored' && !panel.recused.includes(row.reviewer);
    return { ...row, scores: ballot?.scores ?? null, note: ballot?.note ?? null,
      consideration: !ballot ? 'not-submitted' : admission ? 'included' : 'excluded' };
  }) ?? [];
  const medians = Object.fromEntries(state.policy.criteria.map(criterion => {
    const samples = materials.filter(row => row.consideration === 'included')
      .map(row => row.scores![criterion.id]);
    return [criterion.id, samples.length ? median(samples) : null];
  }));
  const variations = state.policy.criteria.map(criterion => {
    const samples = materials.filter(row => row.consideration === 'included')
      .map(row => row.scores![criterion.id]);
    if (!samples.length) return { criterion: criterion.id, spread: null, mean: null };
    return { criterion: criterion.id, spread: Math.max(...samples) - Math.min(...samples),
      mean: rounded(samples.reduce((a,b)=>a+b,0)/samples.length) };
  });
  const body = { asOf: state.now, work: work.id, version: work.version,
    submittedAt: work.submittedAt, original: work === found, eligible: possible,
    coverage: data, panel: panel?.id ?? null, ballots: materials, medians, variations };
  return { ...body, digest: fingerprint(body) };
}

export function workload(state: Desk, by: string) {
  actor(state, by, 'editor');
  const busy = loads(state);
  const editorWorks = currentWorks(state).filter(work => work.withdrawnAt === undefined);
  const rows = state.policy.actors.filter(item => item.role === 'reviewer').map(person => {
    const compatible = editorWorks.filter(item => eligible(state, item, person));
    const assigned = state.panels.flatMap(panel => panel.assignments.filter(item => item.reviewer === person.id));
    const current = assigned.filter(item => available(item, state.now));
    const late = assigned.filter(item => item.ended === undefined && !available(item, state.now));
    const waiting = compatible.filter(work => {
      const panel = panelFor(state, work);
      return coverage(state,panel).missing > 0 && !panel?.assignments.some(item => item.reviewer === person.id);
    });
    return { reviewer: person.id, affiliation: person.affiliation, load: person.load,
      active: busy.get(person.id) ?? 0, slots: Math.max(0, person.load - current.length),
      late: late.map(row => ({ alias: row.alias, due: row.due })),
      recused: assigned.filter(row => row.terminal === 'recused').length,
      compatible: compatible.length, waiting: waiting.map(row => row.id).sort(sorted) };
  });
  const forecast = editorWorks.map(work => {
    const panel = panelFor(state, work);
    const current = coverage(state, panel);
    const available = rows.filter(row => row.slots > 0 && row.waiting.includes(work.id)).length;
    return { work: work.id, version: work.version, language: work.language,
      category:work.category, needed:current.missing, candidates:available,
      atRisk: current.missing > available };
  });
  return { asOf: state.now, rows, forecast };
}

export function rightsAudit(state: Desk, by: string, work: string, versionId: number, at: number) {
  actor(state, by, 'editor');
  const current = latest(state, work);
  rule(current, 'missing-work', '找不到该稿件', 404);
  const manuscript = versionId ? version(state,work,versionId) : current;
  rule(at >= manuscript.submittedAt, 'future-evidence', '不能查阅该版本提交前的授权', 409);
  const grants = state.grants.filter(row => row.work === work && row.version === manuscript.version && row.at <= at)
    .map(row => ({ ...row, effective: row.withdrawnAt === undefined || row.withdrawnAt > at }));
  const releases = state.deposits.filter(row => row.work === work && row.version === manuscript.version &&
    row.offeredAt <= at).map(row => {
    const accepted = row.acceptedAt !== undefined && row.acceptedAt <= at;
    return { id: row.id, storage: row.storage, started: row.offeredAt, accepted,
      currentStatus: row.status, changedSince: row.changedAt > at };
  });
  const coverage = coverageAt(state, work, manuscript.version, at, false);
  const forward = coverageAt(state, work, manuscript.version, at, true);
  return { asOf: at, work, version: manuscript.version, grants, releases, coverage, forward,
    digest: fingerprint({ work, revision: manuscript.version, at, coverage, forward, grants }) };
}
