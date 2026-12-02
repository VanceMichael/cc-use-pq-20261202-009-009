import { actor, award, categories, event, languages, notify, rule, version } from './model.js';
import type { Deposit, Desk, Grant } from './model.js';
import { checksum, enumeration, id, ids, integer, list, object, requirement, restrict, string } from './input.js';
import type { Inputs } from './input.js';
import { fingerprint } from './digest.js';
import { cover, coverageAt } from './rights.js';

function find(state: Desk, name: string) {
  const row = state.deposits.find(item => item.id === name);
  rule(row, 'missing-deposit', '找不到该入藏事项', 404);
  return row;
}

function scope(state: Desk, by: string, row: Deposit) {
  const role = actor(state, by).role;
  rule(role === 'editor' || role === 'library' && row.storage === by,
    'missing-deposit', '此身份找不到该入藏事项', 404);
}

function auditRows(state: Desk, row: Deposit) {
  return state.events.filter(line => line.work === row.work && line.data &&
    typeof line.data === 'object' &&
    ('deposit' in line.data && line.data.deposit === row.id ||
      'id' in line.data && line.data.id === row.id && line.type === 'deposit-offered'));
}

export function custodyView(state: Desk, by: string, name: string) {
  const row = find(state, name);
  scope(state, by, row);
  const manuscript = version(state, row.work, row.version);
  const timeline = auditRows(state, row);
  const acknowledgement = timeline.findLast(line => line.type === 'deposit-withdrawal-confirmed') ?? null;
  const access = coverageAt(state, row.work, row.version, state.now, true);
  return {
    at: state.now, title: manuscript.title, language: manuscript.language,
    deposit: row, events: timeline,
    remainsInUse: row.status === 'accepted' && access.complete,
    confirmationPending: row.status === 'recalled' && !acknowledgement,
    access,
  };
}

export function acknowledgeRecall(state: Desk, by: string, raw: Inputs) {
  actor(state, by, 'library');
  restrict(raw, ['id', 'checksum', 'note'], 'recall receipt');
  const row = find(state, id(raw.id, 'deposit'));
  scope(state, by, row);
  rule(row.status === 'recalled', 'wrong-state', '该入藏事项尚未撤销使用', 409);
  rule(row.checksum === checksum(raw.checksum, 'checksum'), 'checksum-mismatch', '确认材料摘要不一致', 409);
  const previous = auditRows(state, row).find(line => line.type === 'deposit-withdrawal-confirmed');
  if (previous) return previous.data;
  const note = string(raw.note, 'note', 1000);
  const body = { deposit: row.id, receivedAt: state.now, checksum: row.checksum, by, note };
  const reply = { ...body, digest: fingerprint(body) };
  event(state, by, 'deposit-withdrawal-confirmed', reply, row.work);
  for (const member of version(state,row.work,row.version).authors) {
    notify(state, member, 'recall-confirmed', row.id);
  }
  return reply;
}

export function proof(state: Desk, by: string, name: string) {
  const row = find(state, name);
  scope(state, by, row);
  const accepted = auditRows(state, row).find(line => line.type === 'deposit-accepted');
  rule(accepted && row.acceptedAt !== undefined, 'missing-acceptance', '尚无馆藏签收回执', 409);
  const decision = award(state, row.decision);
  const rank = decision.rows.find(r => r.work === row.work && r.version === row.version);
  rule(rank?.result === 'selected', 'invalid-history', '找不到当时已签定的入选记录', 500);
  const work = version(state, row.work, row.version);
  const permit = {
    decision: decision.id, decisionHash: decision.digest, work: work.id, version: work.version,
    title: work.title, category: work.category, language: work.language,
    authors: work.authors, demand: state.policy.demand,
  };
  const receipt = object(accepted.data, 'archived receipt');
  const grantIds = receipt.grantIds;
  rule(Array.isArray(grantIds) && grantIds.every(item => typeof item === 'string'),
    'invalid-history', '馆藏回执的授权范围无法复核', 500);
  const grants = state.grants.filter(g => grantIds.includes(g.id)).map(({ withdrawnAt: _, ...grant }) => grant);
  const body = { schema: 1, permit, receipt, grants, issuedAt: accepted.at };
  const output = { ...body, digest: fingerprint(body) };
  rule(verifyPackage(output).valid, 'invalid-history', '馆藏历史凭单无法核验', 500);
  return output;
}

function permitFields(input: Inputs) {
  restrict(input, ['decision','decisionHash','work','version','title','category','language','authors','demand'],
    'permit');
  return {
    decision: id(input.decision, 'permit.decision'),
    decisionHash: checksum(input.decisionHash, 'permit.decisionHash'),
    work: id(input.work, 'permit.work'),
    version: integer(input.version, 'permit.version', 1, 1000),
    title: string(input.title, 'permit.title', 160),
    category: enumeration(input.category, categories, 'permit.category'),
    language: enumeration(input.language, languages, 'permit.language'),
    authors: ids(input.authors, 'permit.authors', 1, 12),
    demand: list(input.demand, 'permit.demand', 1, 40, (raw, path) => {
      const scope = object(raw, path);
      restrict(scope, ['language','use','region','starts','ends'], path);
      return requirement(scope);
    }),
  };
}

function receiptCheck(value: Inputs, permit: ReturnType<typeof permitFields>, issuedAt: number) {
  restrict(value, ['deposit','work','version','checksum','decision','grantIds','acceptedAt','storage','digest'],
    'receipt');
  const { digest, ...receipt } = value;
  id(receipt.deposit, 'receipt.deposit');
  id(receipt.storage, 'receipt.storage');
  checksum(receipt.checksum, 'receipt.checksum');
  const matched = receipt.acceptedAt === issuedAt && receipt.decision === permit.decision &&
    receipt.work === permit.work && receipt.version === permit.version && digest === fingerprint(receipt);
  const grantIds = ids(receipt.grantIds, 'receipt.grantIds', 1, 12000);
  return { matched, grantIds };
}

function grantFields(raw: unknown, path: string): Grant {
  const input = object(raw, path);
  restrict(input, ['id','work','version','author','at','language','use','region','starts','ends'], path);
  return {
    id: id(input.id, path + '.id'),
    work: id(input.work, path + '.work'),
    version: integer(input.version, path + '.version', 1, 1000),
    author: id(input.author, path + '.author'),
    at: integer(input.at, path + '.at'),
    ...requirement(input),
  };
}

function verifyGrants(raw: unknown, ids: string[], work: ReturnType<typeof permitFields>, at: number) {
  const rows = list(raw, 'grants', 1, 12000, grantFields);
  const actual = new Set(rows.map(row => row.id));
  const shape = rows.length === actual.size && actual.size === ids.length &&
    ids.every(key => actual.has(key)) && rows.every(row => row.work === work.work &&
      row.version === work.version && work.authors.includes(row.author) && row.at <= at);
  const gaps = [];
  for (const author of work.authors) {
    const grants = rows.filter(item => item.author === author);
    for (const scope of work.demand) {
      for (const range of cover(grants, scope, at).missing) {
        gaps.push({ author, language: scope.language, use: scope.use, region: scope.region, ...range });
      }
    }
  }
  return { referenced: shape, gaps };
}

export function verifyPackage(value: unknown) {
  const data = object(value, 'package');
  restrict(data, ['schema','issuedAt','permit','receipt','grants','digest'], 'package');
  rule(data.schema === 1, 'invalid-package', '入藏材料版本不可读', 400);
  const { digest, ...body } = data;
  const expected = checksum(digest, 'digest');
  const time = integer(data.issuedAt, 'issuedAt');
  const permit = permitFields(object(data.permit, 'permit'));
  const receipt = object(data.receipt, 'receipt');
  const hash = fingerprint(body) === expected;
  const links = receiptCheck(receipt, permit, time);
  const authorization = verifyGrants(data.grants, links.grantIds, permit, time);
  const grants = authorization.referenced && authorization.gaps.length === 0;
  return { valid: hash && links.matched && grants, packageHash: hash, links: links.matched, grants,
    gaps: authorization.gaps,
    reference: receipt.deposit, acceptedAt: time };
}
