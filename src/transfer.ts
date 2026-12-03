import { actor, award, categories, DeskError, event, languages, notify, rule, sorted, version } from './model.js';
import type { Deposit, Desk, Event, Grant, Requirement, Transfer, TransferIssue, TransferMaterial, TransferReceipt } from './model.js';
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

// ---------------------------------------------------------------------------
// 馆际移交办理：原馆凭当前有效签收记录交出，目标馆核对材料与原签收摘要后
// 接收或退回；配对成功且授权覆盖实际用途与地区后，新馆成为唯一当前保管方。
// ---------------------------------------------------------------------------

type TransferRole = 'source' | 'target';

export interface PendingConfirmation {
  party: string;
  role: TransferRole;
  kind: 'receive-check' | 'reclaim' | 'stop-confirmation';
  ref: string;
  action: string;
  message: string;
}

export interface PartyStanding {
  depositId: string;
  depositStatus: Deposit['status'];
  legalOpen: boolean;
  recallPending: boolean;
  recallConfirmedAt: number | null;
}

export interface TransferProjection {
  id: string;
  status: Transfer['status'];
  source: string;
  target: string;
  work: string;
  version: number;
  title: string;
  category: string;
  language: string;
  scope: Requirement | null;
  material: TransferMaterial;
  note: string | null;
  reason: string | null;
  issue: TransferIssue | null;
  observedChecksum: string | null;
  createdAt: number;
  changedAt: number;
  receivedAt: number | null;
  returnedAt: number | null;
  reclaimedAt: number | null;
  canOpenAtReclaim: boolean | null;
  targetDepositId: string | null;
  /**  当前承担追查/保管责任的馆 */
  trackingBy: string;
  /**  当前保管责任方（流程意义上的唯一责任馆） */
  custodian: string | null;
  /**  当前可实际开放同一范围的馆；在途、退回待收回或授权失效时为 null */
  openableBy: string | null;
  openableReason: string | null;
  sourceStanding: PartyStanding | null;
  targetStanding: PartyStanding | null;
  pending: PendingConfirmation[];
  pendingParties: string[];
  timeline: { number: number; at: number; actor: string; type: string }[];
}

export function findTransfer(state: Desk, name: string) {
  const row = state.transfers.find(item => item.id === name);
  rule(row, 'missing-transfer', '找不到该移交事项', 404);
  return row;
}

/** 严格拒绝未知字段，同时接受少量常见别名字段，便于不同办理入口复用。 */
function readFields(raw: Inputs, allowed: string[], aliases: Record<string, string>, context: string): Inputs {
  restrict(raw, [...allowed, ...Object.keys(aliases)], context);
  const out: Inputs = {};
  for (const key of allowed) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  for (const [alias, field] of Object.entries(aliases)) {
    if (raw[alias] !== undefined && out[field] === undefined) out[field] = raw[alias];
  }
  return out;
}

/** 移交单上的实际用途/地区：可传嵌套 scope，也可传平铺的五个需求字段。 */
function transferScope(raw: Inputs): Requirement | null {
  if (raw.scope !== undefined) {
    const scope = object(raw.scope, 'scope');
    restrict(scope, ['language', 'use', 'region', 'starts', 'ends'], 'scope');
    return requirement(scope);
  }
  if (raw.language === undefined && raw.use === undefined && raw.region === undefined &&
    raw.starts === undefined && raw.ends === undefined) {
    return null;
  }
  return requirement(object({
    language: raw.language, use: raw.use, region: raw.region,
    starts: raw.starts, ends: raw.ends,
  }, 'scope'));
}

function scopeCoverage(state: Desk, work: string, revision: number, scope: Requirement, when: number) {
  const manuscript = version(state, work, revision);
  const grants = state.grants.filter(row => row.work === work && row.version === revision);
  const gaps: unknown[] = [];
  const used = new Set<string>();
  for (const author of manuscript.authors) {
    const result = cover(grants.filter(g => g.author === author), scope, when);
    for (const grantId of result.used) used.add(grantId);
    if (result.missing.length) {
      gaps.push({ author, language: scope.language, use: scope.use, region: scope.region,
        missing: result.missing });
    }
  }
  return { complete: gaps.length === 0, gaps, grantIds: [...used].sort(sorted) };
}

/** 接收成功后在目标馆生成的同范围保管记录编号（确定性、满足编号格式与长度）。 */
function handoverDepositId(transferId: string) {
  const candidate = transferId + '-H';
  return candidate.length <= 60 ? candidate : 'H' + fingerprint(transferId).slice(0, 59);
}

function transferEventMatch(line: Event, t: Transfer) {
  const data = line.data;
  if (!data || typeof data !== 'object') return false;
  const row = data as Record<string, unknown>;
  if (row.transfer === t.id) return true;
  const refs = [t.material.deposit, t.targetDepositId].filter((value): value is string => Boolean(value));
  return refs.some(ref => row.deposit === ref || row.id === ref);
}

function depositStanding(state: Desk, depositId: string): PartyStanding | null {
  const row = state.deposits.find(item => item.id === depositId);
  if (!row) return null;
  const rights = coverageAt(state, row.work, row.version, state.now, true);
  const confirmedAt = auditRows(state, row)
    .filter(line => line.type === 'deposit-withdrawal-confirmed')
    .map(line => line.at).at(-1) ?? null;
  return {
    depositId: row.id,
    depositStatus: row.status,
    legalOpen: row.status === 'accepted' && rights.complete,
    recallPending: row.status === 'recalled' && confirmedAt === null,
    recallConfirmedAt: confirmedAt,
  };
}

/** 把移交单投影成台账事实：追查责任馆、当前可开放馆、仍待确认的一方。 */
export function transferProjection(state: Desk, t: Transfer): TransferProjection {
  const work = version(state, t.material.work, t.material.version);
  const sourceStanding = depositStanding(state, t.material.deposit);
  const targetStanding = t.targetDepositId ? depositStanding(state, t.targetDepositId) : null;
  const pending: PendingConfirmation[] = [];
  let trackingBy = t.source;
  let custodian: string | null = t.source;
  let openableBy: string | null = null;
  let openableReason: string | null = null;

  const stopPending = (standing: PartyStanding | null, party: string, role: TransferRole) => {
    if (standing?.recallPending) {
      pending.push({
        party, role, kind: 'stop-confirmation', ref: standing.depositId,
        action: 'acknowledgeRecall',
        message: '授权撤回后，当时有义务停止开放的馆尚未确认停用',
      });
    }
  };

  if (t.status === 'in-transit') {
    // 在途：原馆追查并保留责任；目标馆不得先开放。
    trackingBy = t.source;
    custodian = t.source;
    openableReason = 'handover-in-transit';
    pending.push({
      party: t.target, role: 'target', kind: 'receive-check', ref: t.id,
      action: 'transferReceive',
      message: '目标馆须核对指定材料及原签收摘要，确认接收或登记退回',
    });
    stopPending(sourceStanding, t.source, 'source');
  } else if (t.status === 'received') {
    // 配对成功且授权通过：目标馆是唯一当前保管方，旧馆记录已停用同范围开放。
    trackingBy = t.target;
    custodian = t.target;
    if (targetStanding?.legalOpen) {
      openableBy = t.target;
    } else {
      openableReason = targetStanding?.depositStatus === 'recalled'
        ? (targetStanding.recallPending ? 'recall-pending' : 'recall-confirmed')
        : 'rights-blocked';
    }
    stopPending(targetStanding, t.target, 'target');
  } else if (t.status === 'returned') {
    // 退回已登记但原馆未明确收回：责任仍在原馆，退回请求本身不恢复开放。
    trackingBy = t.source;
    custodian = t.source;
    openableReason = 'return-awaiting-reclaim';
    pending.push({
      party: t.source, role: 'source', kind: 'reclaim', ref: t.id,
      action: 'transferReclaim',
      message: '目标馆已登记退回，原馆须明确收回；在此之前保管责任不转移',
    });
    stopPending(sourceStanding, t.source, 'source');
  } else {
    // 原馆已明确收回：责任回到原馆；能否开放仍取决于其当前合法授权状态。
    trackingBy = t.source;
    custodian = t.source;
    if (sourceStanding?.legalOpen) {
      openableBy = t.source;
    } else {
      openableReason = sourceStanding?.depositStatus === 'recalled'
        ? 'legal-standing-lost-recalled'
        : 'rights-blocked';
    }
    stopPending(sourceStanding, t.source, 'source');
  }

  const timeline = state.events
    .filter(line => line.work === t.material.work && transferEventMatch(line, t))
    .map(({ number, at, actor, type }) => ({ number, at, actor, type }));

  return {
    id: t.id, status: t.status, source: t.source, target: t.target,
    work: t.material.work, version: t.material.version, title: work.title,
    category: work.category, language: work.language, scope: t.scope,
    material: { ...t.material },
    note: t.note ?? null, reason: t.reason ?? null, issue: t.issue ?? null,
    observedChecksum: t.observedChecksum ?? null,
    createdAt: t.createdAt, changedAt: t.changedAt,
    receivedAt: t.receivedAt ?? null, returnedAt: t.returnedAt ?? null,
    reclaimedAt: t.reclaimedAt ?? null, canOpenAtReclaim: t.canOpenAtReclaim ?? null,
    targetDepositId: t.targetDepositId ?? null,
    trackingBy, custodian, openableBy, openableReason,
    sourceStanding, targetStanding, pending,
    pendingParties: [...new Set(pending.map(item => item.party))], timeline,
  };
}

/** 交出：原馆凭本馆当前有效的 accepted 签收记录声明移交。 */
export function transferOut(state: Desk, by: string, raw: Inputs) {
  actor(state, by, 'library');
  const data = readFields(raw,
    ['id', 'deposit', 'target', 'note', 'scope', 'language', 'use', 'region', 'starts', 'ends'],
    { depositId: 'deposit', receipt: 'deposit', targetLibrary: 'target', to: 'target', receiver: 'target' },
    'transfer-out');
  const idValue = id(data.id, 'transfer.id');
  const depositId = id(data.deposit, 'transfer.deposit');
  const targetId = id(data.target, 'transfer.target');
  const target = actor(state, targetId, 'library');
  rule(target.id !== by, 'same-library', '移交目标馆不能与声明交出的原馆相同', 422);

  const origin = state.deposits.find(item => item.id === depositId);
  rule(origin, 'missing-deposit', '找不到作为交出依据的签收记录', 404);
  rule(origin.storage === by, 'missing-deposit', '该签收记录不属于本馆，不能声明交出', 404);
  rule(origin.status === 'accepted' && origin.acceptedAt !== undefined, 'deposit-closed',
    '该签收记录已不是当前有效签收，不能凭它声明交出', 409);
  const acceptedEvent = auditRows(state, origin).find(line => line.type === 'deposit-accepted');
  rule(acceptedEvent, 'invalid-history', '找不到该签收记录的签收回执', 500);
  rule(!state.transfers.some(item => item.id === idValue), 'transfer-conflict', '该移交编号已使用', 409);
  rule(!state.transfers.some(item => item.material.deposit === origin.id &&
    (item.status === 'in-transit' || item.status === 'returned')),
    'transfer-in-progress', '该材料已有在途或待收回的移交办理', 409);

  const scope = transferScope(data);
  const note = data.note === undefined ? undefined : string(data.note, 'note', 1000);
  const receipt = object(acceptedEvent.data, 'accepted receipt');
  const material: TransferMaterial = {
    deposit: origin.id,
    decision: origin.decision,
    work: origin.work,
    version: origin.version,
    checksum: origin.checksum,
    acceptedAt: origin.acceptedAt,
    receiptDigest: typeof receipt.digest === 'string' ? receipt.digest : fingerprint(receipt),
    grantIds: [...origin.grantIds].sort(sorted),
  };
  const row: Transfer = {
    id: idValue, source: by, target: target.id, status: 'in-transit', material, scope,
    ...(note === undefined ? {} : { note }),
    createdAt: state.now, changedAt: state.now, receipts: {},
  };
  state.transfers.push(row);
  event(state, by, 'transfer-declared', {
    transfer: row.id, source: row.source, target: row.target, deposit: origin.id,
    work: origin.work, version: origin.version, checksum: origin.checksum, scope, at: state.now,
  }, origin.work);
  notify(state, target.id, 'transfer-declared', row.id);
  return row;
}

/** 收件成功：目标馆核对指定材料与原签收摘要，并在授权覆盖实际用途/地区后确认接收。 */
export function transferReceive(state: Desk, by: string, raw: Inputs) {
  actor(state, by, 'library');
  const data = readFields(raw, ['id', 'checksum', 'note'],
    { summary: 'checksum', digest: 'checksum' }, 'transfer-receive');
  const t = findTransfer(state, id(data.id, 'transfer.id'));
  rule(t.target === by, 'missing-transfer', '该移交单不由本馆接收', 404);

  // 重复收件报告（含换用新操作编号）只返回原回执，绝不重新移动保管责任。
  if (t.status === 'received') {
    const previous = t.receipts.received;
    rule(previous, 'invalid-history', '缺少原始接收回执', 500);
    return previous;
  }
  if (t.status === 'returned') {
    throw new DeskError('wrong-state', '该移交已登记退回，不能再确认接收', 409);
  }
  if (t.status === 'reclaimed') {
    throw new DeskError('wrong-state', '该移交已由原馆收回办结，不能再确认接收', 409);
  }

  const submitted = checksum(data.checksum, 'checksum');
  rule(submitted === t.material.checksum, 'checksum-mismatch',
    '核对到的材料摘要与原签收摘要不一致', 409);

  // 运输途中作者撤权导致覆盖缺口时，目标馆不能按原许可确认接收。
  const gate = t.scope
    ? scopeCoverage(state, t.material.work, t.material.version, t.scope, state.now)
    : coverageAt(state, t.material.work, t.material.version, state.now);
  rule(gate.complete, 'insufficient-rights', '复核时授权已变化，不能按原许可确认接收', 409);

  const note = data.note === undefined ? undefined : string(data.note, 'note', 1000);
  const origin = state.deposits.find(item => item.id === t.material.deposit);
  rule(origin, 'missing-deposit', '原签收记录已不存在', 404);

  const targetDepositId = handoverDepositId(t.id);
  rule(!state.deposits.some(item => item.id === targetDepositId), 'transfer-conflict',
    '目标馆保管记录编号冲突', 409);

  // 配对成功：在目标馆建立当前保管记录，并把原馆记录标记为已被接替。
  const targetDeposit: Deposit = {
    id: targetDepositId,
    decision: t.material.decision,
    work: t.material.work,
    version: t.material.version,
    storage: t.target,
    checksum: t.material.checksum,
    grantIds: [...gate.grantIds].sort(sorted),
    status: 'accepted',
    offeredAt: t.createdAt,
    acceptedAt: state.now,
    changedAt: state.now,
    transfer: t.id,
    originDeposit: origin.id,
  };
  state.deposits.push(targetDeposit);
  origin.status = 'transferred';
  origin.changedAt = state.now;
  origin.transfer = t.id;
  origin.supersededBy = targetDeposit.id;

  t.status = 'received';
  t.receivedAt = state.now;
  t.changedAt = state.now;
  t.targetDepositId = targetDeposit.id;

  const acceptanceBody = {
    deposit: targetDeposit.id, work: targetDeposit.work, version: targetDeposit.version,
    checksum: targetDeposit.checksum, decision: targetDeposit.decision,
    grantIds: targetDeposit.grantIds, acceptedAt: targetDeposit.acceptedAt, storage: targetDeposit.storage,
  };
  const acceptanceReceipt = { ...acceptanceBody, digest: fingerprint(acceptanceBody) };
  event(state, by, 'deposit-accepted', acceptanceReceipt, targetDeposit.work);
  for (const author of version(state, targetDeposit.work, targetDeposit.version).authors) {
    notify(state, author, 'deposit-accepted', targetDeposit.id);
  }

  const body = {
    kind: 'transfer-received',
    transfer: t.id, source: t.source, target: t.target,
    originalDeposit: origin.id, deposit: targetDeposit.id,
    work: t.material.work, version: t.material.version,
    checksum: t.material.checksum, decision: t.material.decision,
    grantIds: targetDeposit.grantIds, scope: t.scope,
    receivedAt: state.now, by,
    ...(note === undefined ? {} : { note }),
  };
  const receipt: TransferReceipt = { ...body, digest: fingerprint(body) };
  t.receipts.received = receipt;
  event(state, by, 'transfer-received', receipt, t.material.work);
  notify(state, t.source, 'transfer-received', t.id);
  return receipt;
}

/** 退回：材料缺失或摘要对不上时由目标馆登记；责任保留在原馆直到明确收回。 */
export function transferReturn(state: Desk, by: string, raw: Inputs) {
  actor(state, by, 'library');
  const data = readFields(raw,
    ['id', 'reason', 'issue', 'checksum', 'note', 'detail'],
    { why: 'reason', description: 'reason' }, 'transfer-return');
  const t = findTransfer(state, id(data.id, 'transfer.id'));
  rule(t.target === by, 'missing-transfer', '该移交单不由本馆处理', 404);

  if (t.status === 'returned') {
    const previous = t.receipts.returned;
    rule(previous, 'invalid-history', '缺少原始退回回执', 500);
    return previous;
  }
  if (t.status === 'received') {
    throw new DeskError('wrong-state', '移交已确认接收，不能再登记退回', 409);
  }
  if (t.status === 'reclaimed') {
    throw new DeskError('wrong-state', '移交已由原馆收回办结，不能登记退回', 409);
  }

  const reason = string(data.reason ?? data.detail ?? data.note, 'reason', 1000);
  const issue = enumeration(data.issue ?? 'other', ['missing', 'mismatch', 'other'] as const, 'issue');
  const observedChecksum = data.checksum === undefined
    ? undefined : checksum(data.checksum, 'observed-checksum');

  t.status = 'returned';
  t.returnedAt = state.now;
  t.changedAt = state.now;
  t.reason = reason;
  t.issue = issue;
  if (observedChecksum) t.observedChecksum = observedChecksum;

  const body = {
    kind: 'transfer-returned',
    transfer: t.id, source: t.source, target: t.target,
    deposit: t.material.deposit, work: t.material.work, version: t.material.version,
    checksum: t.material.checksum, issue, reason,
    ...(observedChecksum ? { observedChecksum } : {}),
    returnedAt: state.now, by,
  };
  const receipt: TransferReceipt = { ...body, digest: fingerprint(body) };
  t.receipts.returned = receipt;
  event(state, by, 'transfer-returned', receipt, t.material.work);
  notify(state, t.source, 'transfer-returned', t.id);
  return receipt;
}

/** 收回：原馆对已登记退回的移交明确收回；回收不恢复已丧失的合法开放条件。 */
export function transferReclaim(state: Desk, by: string, raw: Inputs) {
  actor(state, by, 'library');
  const data = readFields(raw, ['id', 'note'], {}, 'transfer-reclaim');
  const t = findTransfer(state, id(data.id, 'transfer.id'));
  rule(t.source === by, 'missing-transfer', '该移交单不由原馆办理收回', 404);

  if (t.status === 'reclaimed') {
    const previous = t.receipts.reclaimed;
    rule(previous, 'invalid-history', '缺少原始收回回执', 500);
    return previous;
  }
  rule(t.status === 'returned', 'wrong-state',
    '只有目标馆已登记退回的移交才能办理原馆收回', 409);

  const origin = state.deposits.find(item => item.id === t.material.deposit);
  rule(origin, 'missing-deposit', '原签收记录已不存在', 404);
  const rights = coverageAt(state, t.material.work, t.material.version, state.now, true);
  const canOpen = origin.status === 'accepted' && rights.complete;
  const note = data.note === undefined ? undefined : string(data.note, 'note', 1000);

  t.status = 'reclaimed';
  t.reclaimedAt = state.now;
  t.changedAt = state.now;
  t.canOpenAtReclaim = canOpen;

  const body = {
    kind: 'transfer-reclaimed',
    transfer: t.id, source: t.source, target: t.target,
    deposit: origin.id, work: t.material.work, version: t.material.version,
    reclaimedAt: state.now, by, canOpen, depositStatus: origin.status,
    rightsComplete: rights.complete,
    ...(note === undefined ? {} : { note }),
  };
  const receipt: TransferReceipt = { ...body, digest: fingerprint(body) };
  t.receipts.reclaimed = receipt;
  event(state, by, 'transfer-reclaimed', receipt, t.material.work);
  notify(state, t.target, 'transfer-reclaimed', t.id);
  return receipt;
}

/**
 * 停用确认的移交入口：把确认路由到当时实际有义务停止的馆所持有的保管记录。
 * 配对接手后义务在目标馆（新记录）；在途/退回/收回阶段义务在原馆（原记录）。
 * 另一馆调用会被签收记录的归属校验拒绝，不能代确认。
 */
export function acknowledgeTransferStop(state: Desk, by: string, raw: Inputs) {
  actor(state, by, 'library');
  const data = readFields(raw, ['id', 'checksum', 'note'], {}, 'transfer-stop');
  const t = findTransfer(state, id(data.id, 'transfer.id'));
  rule(t.source === by || t.target === by, 'missing-transfer', '找不到该移交事项', 404);
  const depositId = t.status === 'received' ? (t.targetDepositId ?? t.material.deposit) : t.material.deposit;
  const row = state.deposits.find(item => item.id === depositId);
  rule(row, 'missing-deposit', '找不到停用确认对应的保管记录', 404);
  const checksumValue = data.checksum === undefined ? row.checksum : checksum(data.checksum, 'checksum');
  const note = typeof data.note === 'string' && data.note.trim().length > 0
    ? string(data.note, 'note', 1000)
    : '移交环节停用确认';
  return acknowledgeRecall(state, by, { id: depositId, checksum: checksumValue, note });
}

/** 编辑台账（全量）或馆方台账（仅本馆涉及的移交）。 */
export function transferLedger(state: Desk, by: string) {
  const person = actor(state, by);
  rule(person.role === 'editor' || person.role === 'library', 'not-authorized',
    '只有编辑或馆方可以查看移交台账', 403);
  const projected = state.transfers.map(item => transferProjection(state, item));
  const rows = person.role === 'editor'
    ? projected
    : projected.filter(row => row.source === by || row.target === by);
  rows.sort((a, b) => sorted(a.id, b.id));
  const pending = rows.flatMap(row => row.pending.map(item => ({ transfer: row.id, ...item })));
  const summary = {
    transfers: rows.length,
    'in-transit': rows.filter(row => row.status === 'in-transit').length,
    received: rows.filter(row => row.status === 'received').length,
    returned: rows.filter(row => row.status === 'returned').length,
    reclaimed: rows.filter(row => row.status === 'reclaimed').length,
    awaitingConfirmation: pending.length,
    openable: rows.filter(row => row.openableBy !== null).length,
  };
  const body = { at: state.now, revision: state.revision, viewer: by, role: person.role,
    summary, rows, pending };
  return { ...body, digest: fingerprint(body) };
}

/** 单笔移交详情：投影事实、移交单、原始签收摘要与完整时间线。 */
export function transferView(state: Desk, by: string, name: string) {
  const t = findTransfer(state, name);
  const person = actor(state, by);
  rule(person.role === 'editor' || t.source === by || t.target === by,
    'missing-transfer', '找不到该移交事项', 404);
  const projection = transferProjection(state, t);
  const events = state.events
    .filter(line => line.work === t.material.work && transferEventMatch(line, t));
  const origin = state.deposits.find(item => item.id === t.material.deposit);
  const originalReceipt = origin
    ? auditRows(state, origin).find(line => line.type === 'deposit-accepted')?.data ?? null
    : null;
  return { ...projection, transfer: t, originalReceipt, events };
}

// 业务名称别名：同一办理入口的不同叫法，便于按“移交/交接”词汇复用。
export {
  transferOut as declareTransfer,
  transferOut as handoverOut,
  transferOut as startTransfer,
  transferReceive as confirmTransfer,
  transferReceive as receiveHandover,
  transferReceive as acceptHandover,
  transferReturn as returnTransfer,
  transferReturn as registerReturn,
  transferReturn as transferReject,
  transferReclaim as reclaimTransfer,
  transferReclaim as reclaimHandover,
  transferReclaim as takeBack,
  acknowledgeTransferStop as acknowledgeTransferRecall,
  transferLedger as transferBoard,
  transferLedger as handoverLedger,
  transferView as transferDetail,
  transferView as handoverView,
};
