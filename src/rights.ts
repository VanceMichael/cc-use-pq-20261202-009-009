import { actor, event, notify, rule, sorted, version } from './model.js';
import type { Desk, Grant, Requirement } from './model.js';
import { id, integer, requirement, restrict, string } from './input.js';
import type { Inputs } from './input.js';

interface Interval { starts: number; ends: number }

function sameUse(grant: Requirement, requirement: Requirement) {
  return grant.language === requirement.language && grant.use === requirement.use && grant.region === requirement.region;
}

export function cover(grants: Grant[], need: Requirement, when: number) {
  const usable = grants.filter(grant => (grant.withdrawnAt === undefined || grant.withdrawnAt > when) &&
    grant.at <= when && sameUse(grant, need) && grant.starts < need.ends && need.starts < grant.ends)
    .sort((a, b) => a.starts - b.starts || b.ends - a.ends || sorted(a.id, b.id));
  const missing: Interval[] = [];
  const used: string[] = [];
  let next = need.starts;
  for (const grant of usable) {
    if (grant.ends <= next) continue;
    if (grant.starts > next) missing.push({ starts: next, ends: grant.starts });
    used.push(grant.id);
    next = Math.min(need.ends, grant.ends);
    if (next === need.ends) break;
  }
  if (next < need.ends) missing.push({ starts: next, ends: need.ends });
  return { missing, used };
}

export function coverageAt(state: Desk, work: string, revision: number, when: number, remaining = false) {
  const manuscript = version(state, work, revision);
  const grants = state.grants.filter(row => row.work === work && row.version === revision);
  const all = [];
  const used = new Set<string>();
  for (const author of manuscript.authors) {
    for (const entry of state.policy.demand) {
      if (remaining && entry.ends <= when) continue;
      const need = remaining ? { ...entry, starts: Math.max(entry.starts, when) } : entry;
      const result = cover(grants.filter(g => g.author === author), need, when);
      for (const id of result.used) used.add(id);
      if (result.missing.length) all.push({ author, language: need.language, use: need.use,
        region: need.region, missing: result.missing });
    }
  }
  return { complete: all.length === 0, gaps: all, grantIds: [...used].sort(sorted) };
}

export function registerGrant(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'author');
  restrict(data, ['id', 'work', 'version', 'language', 'use', 'region', 'starts', 'ends'], 'grant');
  const key = id(data.id, 'grant.id');
  const manuscript = version(state, id(data.work, 'work'), integer(data.version, 'version', 1, 1000));
  rule(manuscript.authors.includes(by), 'not-author', '只有该稿件作者可提交本人的授权', 403);
  rule(manuscript.withdrawnAt === undefined, 'stale-version', '此稿已撤下', 409);
  rule(!state.grants.some(item => item.id === key), 'grant-conflict', '该授权编号已使用', 409);
  const row = { id: key, work: manuscript.id, version: manuscript.version, author: by,
    at: state.now, ...requirement(data) };
  state.grants.push(row);
  event(state, by, 'right-granted', { id: key, version: manuscript.version }, manuscript.id);
  return row;
}

export function revokeGrant(state: Desk, by: string, data: Inputs) {
  restrict(data, ['id', 'reason'], 'withdrawal');
  const key = id(data.id, 'grant.id');
  const row = state.grants.find(item => item.id === key && item.author === by);
  rule(row, 'missing-grant', '找不到该授权', 404);
  rule(row.withdrawnAt === undefined, 'grant-closed', '授权已撤回', 409);
  row.withdrawnAt = state.now;
  const reason = string(data.reason, 'reason');
  event(state, by, 'right-revoked', { id: key, reason }, row.work);
  const next = coverageAt(state, row.work, row.version, state.now, true);
  const affected = [];
  for (const deposit of state.deposits) {
    if (deposit.work !== row.work || deposit.version !== row.version ||
        (deposit.status !== 'offered' && deposit.status !== 'accepted')) continue;
    if (next.complete) continue;
    deposit.status = deposit.status === 'accepted' ? 'recalled' : 'blocked';
    deposit.changedAt = state.now;
    deposit.reason = reason;
    affected.push(deposit.id);
    notify(state, deposit.storage, 'deposit-' + deposit.status, deposit.id);
    event(state, by, 'deposit-' + deposit.status, { deposit: deposit.id, reason, grant: key }, row.work);
  }
  return { grant: row, affected };
}
