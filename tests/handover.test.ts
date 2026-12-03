import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { application } from '../src/http.js';
import { Store } from '../src/store.js';
import { samplePolicy } from '../src/sample.js';
import * as handoverApi from '../src/handover.js';
import { custodyView, proof, transferLedger, transferOut, transferReceive,
  transferView, verifyPackage } from '../src/transfer.js';
import { desk, digest, winner, completeRights, offer } from './fixtures.js';
import type { DeskFixture } from './fixtures.js';

/** 跑完投稿-评阅-冻结-授权-邀约-签收，得到 Library 名下当前有效的 DepositOne。 */
function acceptedAtLibrary(f: DeskFixture, acceptAt = 122) {
  winner(f);
  completeRights(f);
  offer(f, 'DepositOne', 120, 'Library');
  const receipt = f.op<{ digest: string; deposit: string }>('accept', 'Library', acceptAt,
    { id: 'DepositOne', checksum: digest });
  return receipt;
}

function row(f: DeskFixture, id: string, by = 'Editor') {
  const ledger = transferLedger(f.state, by);
  return ledger.rows.find(item => item.id === id)!;
}

test('移交全流程：原馆凭有效签收交出，目标馆核对摘要接收后成为唯一可开放馆，凭证与公告不变', t => {
  const f = desk();
  t.after(() => f.close());
  const acceptReceipt = acceptedAtLibrary(f);
  f.op('announce', 'Editor', 123, { id: 'Gazette', decision: 'Awards' });
  const announcementBefore = structuredClone(f.state.announcements[0]);

  // 原馆凭当前有效签收记录声明交出。
  const declared = f.op<{ id: string; status: string; source: string; target: string }>(
    'transferOut', 'Library', 130,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Branch', note: '分馆临时撤柜，材料移交' });
  assert.equal(declared.status, 'in-transit');
  assert.equal(declared.source, 'Library');
  assert.equal(declared.target, 'Branch');

  const transit = row(f, 'MoveOne');
  assert.equal(transit.status, 'in-transit');
  assert.equal(transit.trackingBy, 'Library');           // 在途原馆负责追查
  assert.equal(transit.custodian, 'Library');
  assert.equal(transit.openableBy, null);                // 在途无人可先行开放
  assert.equal(transit.openableReason, 'handover-in-transit');
  assert.deepEqual(transit.pendingParties, ['Branch']);  // 仍需目标馆确认
  assert.deepEqual(transit.pending.map(item => [item.party, item.kind, item.action]),
    [['Branch', 'receive-check', 'transferReceive']]);
  assert.equal(transit.material.checksum, digest);
  assert.equal(transit.material.receiptDigest, acceptReceipt.digest);

  // 馆方台账只看得到本馆涉及的移交；作者无权查看台账。
  assert.ok(transferLedger(f.state, 'Branch').rows.some(item => item.id === 'MoveOne'));
  assert.ok(transferLedger(f.state, 'Library').rows.some(item => item.id === 'MoveOne'));
  assert.throws(() => transferLedger(f.state, 'Lark'), { key: 'not-authorized' });
  const detail = transferView(f.state, 'Editor', 'MoveOne');
  assert.deepEqual(detail.originalReceipt, acceptReceipt);
  assert.ok(f.state.inbox.some(item => item.to === 'Branch' && item.type === 'transfer-declared' && item.ref === 'MoveOne'));

  // 目标馆核对指定材料与原签收摘要后确认接收。
  const received = f.op<{ kind: string; digest: string; transfer: string; deposit: string }>(
    'transferReceive', 'Branch', 131, { id: 'MoveOne', checksum: digest, note: '材料齐全，摘要一致' });
  assert.equal(received.kind, 'transfer-received');
  assert.equal(received.transfer, 'MoveOne');
  assert.equal(received.deposit, 'MoveOne-H');
  assert.equal(received.digest.length, 64);

  const done = row(f, 'MoveOne');
  assert.equal(done.status, 'received');
  assert.equal(done.trackingBy, 'Branch');               // 新馆承担后续保管责任
  assert.equal(done.custodian, 'Branch');                // 新馆是唯一当前保管方
  assert.equal(done.openableBy, 'Branch');              // 授权覆盖，目标馆可实际开放
  assert.equal(done.openableReason, null);
  assert.deepEqual(done.pending, []);
  assert.equal(done.targetDepositId, 'MoveOne-H');

  const origin = f.state.deposits.find(item => item.id === 'DepositOne')!;
  const next = f.state.deposits.find(item => item.id === 'MoveOne-H')!;
  assert.equal(origin.status, 'transferred');           // 旧馆停止同一范围开放
  assert.equal(origin.supersededBy, 'MoveOne-H');
  assert.equal(origin.transfer, 'MoveOne');
  assert.equal(next.status, 'accepted');
  assert.equal(next.storage, 'Branch');
  assert.equal(next.checksum, digest);
  assert.deepEqual(next.grantIds.sort(), ['JunCatalog', 'JunRead', 'LarkCatalog', 'LarkOne', 'LarkTwo']);

  assert.equal(custodyView(f.state, 'Branch', 'MoveOne-H').remainsInUse, true);
  assert.equal(custodyView(f.state, 'Library', 'DepositOne').remainsInUse, false);
  assert.throws(() => custodyView(f.state, 'Branch', 'DepositOne'), { key: 'missing-deposit' });
  assert.throws(() => custodyView(f.state, 'Library', 'MoveOne-H'), { key: 'missing-deposit' });

  // 双方仍能核对各自先前的凭证，且新馆凭单离线可验。
  const oldProof = proof(f.state, 'Library', 'DepositOne');
  assert.equal(verifyPackage(oldProof).valid, true);
  assert.equal(oldProof.receipt.deposit, 'DepositOne');
  const newProof = proof(f.state, 'Branch', 'MoveOne-H');
  assert.equal(verifyPackage(newProof).valid, true);
  assert.deepEqual(newProof.receipt, {
    deposit: 'MoveOne-H', work: 'ManuscriptA', version: 1, checksum: digest,
    decision: 'Awards', grantIds: next.grantIds, acceptedAt: 131, storage: 'Branch',
    digest: newProof.receipt.digest,
  });
  assert.throws(() => proof(f.state, 'Library', 'MoveOne-H'), { key: 'missing-deposit' });
  assert.throws(() => proof(f.state, 'Branch', 'DepositOne'), { key: 'missing-deposit' });

  // 公告不随馆藏地点改变。
  assert.deepEqual(f.state.announcements[0], announcementBefore);

  // 重复收件报告（新操作编号 + 别名入口）只返回原回执，不重建保管记录、不挪责任。
  const retry = f.op('transferReceive', 'Branch', 132, { id: 'MoveOne', checksum: digest, note: '重复报告' });
  assert.deepEqual(retry, received);
  const aliasRetry = f.op('receiveTransfer', 'Branch', 133, { id: 'MoveOne', checksum: '0'.repeat(64) });
  assert.deepEqual(aliasRetry, received);
  assert.equal(f.state.deposits.length, 2);
  assert.equal(row(f, 'MoveOne').openableBy, 'Branch');
  assert.equal(f.state.deposits.find(item => item.id === 'DepositOne')!.status, 'transferred');

  // 交接结果对原馆可见，时间线包含交出与接收事件。
  const asSource = transferView(f.state, 'Library', 'MoveOne');
  assert.equal(asSource.status, 'received');
  assert.ok(asSource.events.some(event => event.type === 'transfer-declared'));
  assert.ok(asSource.events.some(event => event.type === 'transfer-received'));
  assert.ok(asSource.events.some(event => event.type === 'deposit-accepted' &&
    (event.data as { deposit?: string }).deposit === 'MoveOne-H'));
});

test('移交入口严格校验身份、归属、有效签收与重复办理', t => {
  const f = desk();
  t.after(() => f.close());
  winner(f);
  completeRights(f);
  offer(f, 'DepositOne', 120, 'Library'); // 仅邀约，尚未签收

  // 编辑不能替原馆声明交出。
  assert.throws(() => f.op('transferOut', 'Editor', 121,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Branch' }), { key: 'not-authorized' });
  // 未签收的邀约不是当前有效签收记录。
  assert.throws(() => f.op('transferOut', 'Library', 121,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Branch' }), { key: 'deposit-closed' });

  f.op('accept', 'Library', 122, { id: 'DepositOne', checksum: digest });
  // 只有记录所属馆能交出；目标馆不能与原馆相同；目标须是馆方账号。
  assert.throws(() => f.op('transferOut', 'Branch', 123,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Library' }), { key: 'missing-deposit' });
  assert.throws(() => f.op('transferOut', 'Library', 123,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Library' }), { key: 'same-library' });
  assert.throws(() => f.op('transferOut', 'Library', 123,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Lark' }), { key: 'not-authorized' });
  assert.throws(() => f.op('transferOut', 'Library', 123,
    { id: 'MoveOne', deposit: 'Ghost', target: 'Branch' }), { key: 'missing-deposit' });

  f.op('transferOut', 'Library', 130, { id: 'MoveOne', deposit: 'DepositOne', target: 'Branch' });
  // 编号不能复用；同一材料不能有第二笔未办结移交。
  assert.throws(() => f.op('transferOut', 'Library', 131,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Branch' }), { key: 'transfer-conflict' });
  assert.throws(() => f.op('transferOut', 'Library', 131,
    { id: 'MoveTwo', deposit: 'DepositOne', target: 'Branch' }), { key: 'transfer-in-progress' });
  // 非目标馆不能接收；摘要必须与原签收摘要一致；失败不消耗版本。
  const revision = f.state.revision;
  assert.throws(() => f.op('transferReceive', 'Library', 132,
    { id: 'MoveOne', checksum: digest }), { key: 'missing-transfer' });
  assert.throws(() => f.op('transferReceive', 'Branch', 132,
    { id: 'MoveOne', checksum: '0'.repeat(64) }), { key: 'checksum-mismatch' });
  assert.equal(f.state.revision, revision);
  assert.equal(f.state.transfers[0].status, 'in-transit');
  assert.throws(() => transferView(f.state, 'Lark', 'MoveOne'), { key: 'missing-transfer' });
  assert.throws(() => transferView(f.state, 'Editor', 'Ghost'), { key: 'missing-transfer' });
});

test('摘要不符可登记退回；责任保留在原馆直到明确收回；退回与收回入口可重复使用', t => {
  const f = desk();
  t.after(() => f.close());
  acceptedAtLibrary(f);
  f.op('transferOut', 'Library', 130,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Branch' });

  // 核对失败后目标馆登记退回（材料缺失 + 观察到的摘要）。
  const returned = f.op<{ kind: string; digest: string }>('transferReturn', 'Branch', 132,
    { id: 'MoveOne', reason: '开箱缺少指定材料，且摘要与原签收不一致', issue: 'missing',
      checksum: '1'.repeat(64) });
  assert.equal(returned.kind, 'transfer-returned');
  const returnedRow = row(f, 'MoveOne');
  assert.equal(returnedRow.status, 'returned');
  assert.equal(returnedRow.issue, 'missing');
  assert.equal(returnedRow.observedChecksum, '1'.repeat(64));
  assert.equal(returnedRow.trackingBy, 'Library');   // 台账保留原馆责任
  assert.equal(returnedRow.openableBy, null);       // 不能凭退回请求直接重新开放
  assert.equal(returnedRow.openableReason, 'return-awaiting-reclaim');
  assert.deepEqual(returnedRow.pending.map(item => [item.party, item.kind]),
    [['Library', 'reclaim']]);
  assert.ok(f.state.inbox.some(item => item.to === 'Library' && item.type === 'transfer-returned'));

  // 退回后不能再接收；非原馆不能收回；重复退回返回原回执。
  assert.throws(() => f.op('transferReceive', 'Branch', 133,
    { id: 'MoveOne', checksum: digest }), { key: 'wrong-state' });
  assert.throws(() => f.op('transferReclaim', 'Branch', 133,
    { id: 'MoveOne' }), { key: 'missing-transfer' });
  const returnRetry = f.op('transferReturn', 'Branch', 134,
    { id: 'MoveOne', reason: '重复退回报告' });
  assert.deepEqual(returnRetry, returned);

  // 原馆明确收回：授权仍完整时，收回后恢复原馆可开放。
  const reclaimed = f.op<{ canOpen: boolean; digest: string }>('transferReclaim', 'Library', 135,
    { id: 'MoveOne', note: '已核对并收回全部材料' });
  assert.equal(reclaimed.canOpen, true);
  const reclaimedRow = row(f, 'MoveOne');
  assert.equal(reclaimedRow.status, 'reclaimed');
  assert.equal(reclaimedRow.trackingBy, 'Library');
  assert.equal(reclaimedRow.openableBy, 'Library');
  assert.equal(reclaimedRow.pending.length, 0);
  const reclaimRetry = f.op('transferReclaim', 'Library', 136, { id: 'MoveOne' });
  assert.deepEqual(reclaimRetry, reclaimed);
  assert.equal(f.state.deposits.length, 1); // 退回/收回全程不产生新保管记录

  // 同一签收记录可再次发起移交——办理入口可重复使用。
  f.op('transferOut', 'Library', 140,
    { id: 'MoveTwo', deposit: 'DepositOne', target: 'Branch' });
  assert.equal(row(f, 'MoveTwo').status, 'in-transit');
  f.op('transferReceive', 'Branch', 141, { id: 'MoveTwo', checksum: digest });
  assert.equal(row(f, 'MoveTwo').status, 'received');
  assert.equal(f.state.deposits.length, 2);
});

test('在途撤权时目标馆不能按原许可接收；退回收回后原馆丧失合法开放也不能借回收恢复', t => {
  const f = desk();
  t.after(() => f.close());
  acceptedAtLibrary(f);
  f.op('transferOut', 'Library', 130,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Branch' });

  // 运输途中作者撤回覆盖今后区间的授权：原馆记录被停用并通知原馆。
  const revoked = f.op<{ affected: string[] }>('revokeGrant', 'Lark', 225,
    { id: 'LarkTwo', reason: '运输途中撤回今后阅读许可' });
  assert.deepEqual(revoked.affected, ['DepositOne']);
  assert.equal(f.state.deposits[0].status, 'recalled');

  const duringTransit = row(f, 'MoveOne');
  assert.equal(duringTransit.status, 'in-transit');
  assert.equal(duringTransit.trackingBy, 'Library');
  assert.deepEqual(duringTransit.pending.map(item => [item.party, item.kind, item.ref]),
    [['Branch', 'receive-check', 'MoveOne'], ['Library', 'stop-confirmation', 'DepositOne']]);

  // 目标馆复核时授权已缺口，不能确认接收。
  assert.throws(() => f.op('transferReceive', 'Branch', 226,
    { id: 'MoveOne', checksum: digest }), { key: 'insufficient-rights' });
  assert.equal(row(f, 'MoveOne').status, 'in-transit');

  // 目标馆登记退回，原馆收回；收回回执如实记录已不能合法开放。
  f.op('transferReturn', 'Branch', 227,
    { id: 'MoveOne', reason: '授权已撤回，无法按原许可接收', issue: 'other' });
  const reclaim = f.op<{ canOpen: boolean; depositStatus: string }>('transferReclaim', 'Library', 228,
    { id: 'MoveOne', note: '材料已收回' });
  assert.equal(reclaim.canOpen, false);
  assert.equal(reclaim.depositStatus, 'recalled');
  assert.equal(f.state.deposits[0].status, 'recalled'); // 回收没有把记录改回 accepted

  const afterReclaim = row(f, 'MoveOne');
  assert.equal(afterReclaim.status, 'reclaimed');
  assert.equal(afterReclaim.openableBy, null);
  assert.equal(afterReclaim.openableReason, 'legal-standing-lost-recalled');
  assert.deepEqual(afterReclaim.pending.map(item => [item.party, item.kind]),
    [['Library', 'stop-confirmation']]);

  // 原馆仍须办理停用确认；确认后台账不再催办，但开放不会恢复。
  const stop = f.op<{ deposit: string }>('acknowledgeRecall', 'Library', 229,
    { id: 'DepositOne', checksum: digest, note: '已停止开放' });
  assert.equal(stop.deposit, 'DepositOne');
  assert.equal(row(f, 'MoveOne').pending.length, 0);
  assert.equal(row(f, 'MoveOne').openableBy, null);
  const oldProof = proof(f.state, 'Library', 'DepositOne');
  assert.equal(verifyPackage(oldProof).valid, true); // 先前凭证不受撤权改写
});

test('接手后再撤权：停用确认发给当时有义务停止的目标馆，原馆可见结果但不能代确认', t => {
  const f = desk();
  t.after(() => f.close());
  acceptedAtLibrary(f);
  f.op('transferOut', 'Library', 130,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Branch' });
  const received = f.op<{ deposit: string }>('transferReceive', 'Branch', 131,
    { id: 'MoveOne', checksum: digest });
  const custodyDeposit = received.deposit;
  assert.equal(custodyDeposit, 'MoveOne-H');

  // 接手后撤权：撤回只作用于目标馆名下的新保管记录，旧馆已接替记录不受影响。
  const revoked = f.op<{ affected: string[] }>('revokeGrant', 'Lark', 225,
    { id: 'LarkTwo', reason: '接手后再次撤回许可' });
  assert.deepEqual(revoked.affected, [custodyDeposit]);
  assert.equal(f.state.deposits.find(item => item.id === 'DepositOne')!.status, 'transferred');
  assert.equal(f.state.deposits.find(item => item.id === custodyDeposit)!.status, 'recalled');

  const pendingRow = row(f, 'MoveOne');
  assert.equal(pendingRow.status, 'received');
  assert.equal(pendingRow.trackingBy, 'Branch');
  assert.equal(pendingRow.openableBy, null);
  assert.equal(pendingRow.openableReason, 'recall-pending');
  assert.deepEqual(pendingRow.pending.map(item => [item.party, item.kind, item.ref, item.action]),
    [['Branch', 'stop-confirmation', custodyDeposit, 'acknowledgeRecall']]);

  // 原馆（另一馆）不能替目标馆确认：无论用馆藏停用入口还是移交停用入口。
  assert.throws(() => f.op('acknowledgeRecall', 'Library', 226,
    { id: custodyDeposit, checksum: digest, note: '代目标馆确认' }), { key: 'missing-deposit' });
  assert.throws(() => f.op('acknowledgeTransferStop', 'Library', 226,
    { id: 'MoveOne', checksum: digest, note: '代确认' }), { key: 'missing-deposit' });

  // 目标馆经移交停用入口确认（可省略摘要，系统按保管记录核对）；别名入口重复调用返回原回执。
  const confirmed = f.op<{ deposit: string; digest: string }>('acknowledgeTransferStop', 'Branch', 227,
    { id: 'MoveOne', note: '目标馆已对读者停用' });
  assert.equal(confirmed.deposit, custodyDeposit);
  const retry = f.op('confirmTransferRecall', 'Branch', 228, { id: 'MoveOne', note: '重复确认' });
  assert.deepEqual(retry, confirmed);

  const settled = row(f, 'MoveOne');
  assert.equal(settled.pending.length, 0);
  assert.equal(settled.openableBy, null);
  assert.equal(settled.openableReason, 'recall-confirmed');

  // 原馆仍能看到交接结果和自己先前的凭证，但没有该新记录的凭单访问权。
  assert.equal(transferView(f.state, 'Library', 'MoveOne').status, 'received');
  assert.equal(verifyPackage(proof(f.state, 'Library', 'DepositOne')).valid, true);
  assert.equal(verifyPackage(proof(f.state, 'Branch', custodyDeposit)).valid, true);
});

test('重复报告与指向上一笔交接的陈旧报告都不能把当前保管责任挪回旧馆', t => {
  const f = desk();
  t.after(() => f.close());
  acceptedAtLibrary(f);
  f.op('transferOut', 'Library', 130,
    { id: 'MoveOne', deposit: 'DepositOne', target: 'Branch' });
  const firstReceipt = f.op<{ digest: string }>('transferReceive', 'Branch', 131,
    { id: 'MoveOne', checksum: digest });

  // 材料链继续：Branch 作为新原馆，把 MoveOne-H 再移回 Library（旧馆）。
  f.op('transferOut', 'Branch', 140,
    { id: 'MoveTwo', deposit: 'MoveOne-H', target: 'Library' });
  assert.equal(row(f, 'MoveTwo').trackingBy, 'Branch');
  assert.equal(row(f, 'MoveTwo').openableBy, null);

  // 上一笔 MoveOne 的重复收件报告迟到：幂等返回，不改变 MoveOne 结论与 MoveTwo 在途责任。
  const stale = f.op('transferReceive', 'Branch', 141, { id: 'MoveOne', checksum: digest });
  assert.deepEqual(stale, firstReceipt);
  assert.equal(row(f, 'MoveOne').custodian, 'Branch');
  assert.equal(row(f, 'MoveOne').openableBy, 'Branch');
  assert.equal(row(f, 'MoveTwo').status, 'in-transit');
  assert.equal(f.state.deposits.length, 2);

  // 当前在途的 MoveTwo 被目标馆退回；陈旧的接收报告不能把它改成接收。
  f.op('transferReturn', 'Library', 142, { id: 'MoveTwo', reason: '材料缺失' });
  assert.throws(() => f.op('transferReceive', 'Library', 143,
    { id: 'MoveTwo', checksum: digest }), { key: 'wrong-state' });
  // 再次引用上一笔已办结交接的报告同样无害。
  f.op('transferReceive', 'Branch', 143, { id: 'MoveOne', checksum: '0'.repeat(64) });
  assert.equal(row(f, 'MoveTwo').status, 'returned');

  // 新原馆 Branch 明确收回后，MoveTwo 办结且 Branch 恢复开放；全程没有把 D0 复活。
  f.op('transferReclaim', 'Branch', 144, { id: 'MoveTwo' });
  assert.equal(row(f, 'MoveTwo').status, 'reclaimed');
  assert.equal(row(f, 'MoveTwo').openableBy, 'Branch');
  assert.equal(f.state.deposits.find(item => item.id === 'DepositOne')!.status, 'transferred');
  assert.equal(f.state.deposits.find(item => item.id === 'MoveOne-H')!.status, 'accepted');
  assert.throws(() => f.op('transferReceive', 'Branch', 145,
    { id: 'Move-Not-There', checksum: digest }), { key: 'missing-transfer' });
});

test('实际用途与地区范围参与接收授权闸门，平铺字段与嵌套 scope 都可登记', t => {
  // 情形一：嵌套 scope 完全落在授权拼接覆盖内，接收成功。
  {
    const f = desk();
    t.after(() => f.close());
    acceptedAtLibrary(f);
    f.op('transferOut', 'Library', 130, {
      id: 'MoveScopeOk', deposit: 'DepositOne', target: 'Branch',
      scope: { language: 'zh', use: 'reading-room', region: 'Local', starts: 140, ends: 300 },
    });
    assert.deepEqual(row(f, 'MoveScopeOk').scope,
      { language: 'zh', use: 'reading-room', region: 'Local', starts: 140, ends: 300 });
    f.op('transferReceive', 'Branch', 131, { id: 'MoveScopeOk', checksum: digest });
    assert.equal(row(f, 'MoveScopeOk').status, 'received');
  }

  // 情形二：目标地区没有任何授权，声明可登记，但接收被授权闸门拒绝且状态不变。
  {
    const f = desk();
    t.after(() => f.close());
    acceptedAtLibrary(f);
    f.op('transferOut', 'Library', 130, {
      id: 'MoveRemote', deposit: 'DepositOne', target: 'Branch',
      scope: { language: 'zh', use: 'reading-room', region: 'Remote', starts: 140, ends: 300 },
    });
    assert.throws(() => f.op('transferReceive', 'Branch', 131,
      { id: 'MoveRemote', checksum: digest }), { key: 'insufficient-rights' });
    assert.equal(row(f, 'MoveRemote').status, 'in-transit');
  }

  // 情形三：平铺的实际用途字段等价于嵌套 scope；超出授权区间同样拒绝。
  {
    const f = desk();
    t.after(() => f.close());
    acceptedAtLibrary(f);
    f.op('transferOut', 'Library', 130, {
      id: 'MoveFlat', deposit: 'DepositOne', target: 'Branch',
      language: 'zh', use: 'reading-room', region: 'Local', starts: 140, ends: 320,
    });
    assert.equal(row(f, 'MoveFlat').scope?.ends, 320);
    assert.throws(() => f.op('transferReceive', 'Branch', 131,
      { id: 'MoveFlat', checksum: digest }), { key: 'insufficient-rights' });
  }
});

async function startHttp(t: TestContext) {
  const fixture = desk();
  const server = application(fixture.store, error => assert.fail(String(error)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
    fixture.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  const headers = (by?: string) => ({ 'content-type': 'application/json', ...(by ? { 'x-desk-actor': by } : {}) });
  return {
    fixture,
    get: (path: string, by?: string) => fetch(url + path, { headers: headers(by) }),
    postCommand: (body: unknown, by: string) => fetch(url + '/commands', {
      method: 'POST', headers: headers(by), body: JSON.stringify(body),
    }),
  };
}

test('HTTP 移交台账路由、别名资源与操作主体绑定均生效', async t => {
  const app = await startHttp(t);
  acceptedAtLibrary(app.fixture);
  app.fixture.op('announce', 'Editor', 123, { id: 'Gazette', decision: 'Awards' });
  const empty = await (await app.get('/transfers', 'Editor')).json() as { rows: unknown[] };
  assert.deepEqual(empty.rows, []);

  const declare = {
    action: 'transferOut', actor: 'Library', key: 'HttpOut', at: 130,
    data: { id: 'MoveHttp', deposit: 'DepositOne', target: 'Branch' },
  };
  const ok = await app.postCommand(declare, 'Library');
  assert.equal(ok.status, 200);
  const ledger = await (await app.get('/transfers', 'Editor')).json() as {
    rows: { id: string; status: string; trackingBy: string }[];
  };
  assert.equal(ledger.rows[0]!.id, 'MoveHttp');
  assert.equal(ledger.rows[0]!.status, 'in-transit');
  assert.equal(ledger.rows[0]!.trackingBy, 'Library');
  assert.equal((await app.get('/handovers/MoveHttp', 'Branch')).status, 200);
  assert.equal((await app.get('/handover/MoveHttp', 'Editor')).status, 200);
  assert.equal((await app.get('/transfer/MoveHttp', 'Editor')).status, 200);
  assert.equal((await app.get('/transfers/MoveHttp', 'Lark')).status, 404);
  assert.equal((await app.get('/transfers?bogus=1', 'Editor')).status, 400);
  const editorBoard = await (await app.get('/editors/transfers', 'Editor')).json() as { rows: unknown[] };
  assert.equal(editorBoard.rows.length, 1);

  // 请求体 actor 必须与 X-Desk-Actor 一致。
  const mismatch = await app.postCommand(declare, 'Branch');
  assert.equal(mismatch.status, 403);
  assert.equal((await mismatch.json() as { code: string }).code, 'actor-mismatch');

  const receive = {
    action: 'transferReceive', actor: 'Branch', key: 'HttpIn', at: 131,
    data: { id: 'MoveHttp', checksum: digest },
  };
  assert.equal((await app.postCommand(receive, 'Branch')).status, 200);
  const detail = await (await app.get('/transfers/MoveHttp', 'Branch')).json() as {
    status: string; openableBy: string | null;
  };
  assert.equal(detail.status, 'received');
  assert.equal(detail.openableBy, 'Branch');

  // 公告仍可匿名公开读取且内容不随移交变化。
  const notice = await (await app.get('/announcements/Gazette')).json() as { id: string };
  assert.equal(notice.id, 'Gazette');
});

test('移交台账随 SQLite 持久化，重放复原全部移交与保管状态', t => {
  const path = mkdtempSync(join(tmpdir(), 'prize-handover-'));
  const file = join(path, 'desk.sqlite');
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const f = desk(file);
  acceptedAtLibrary(f);
  const beforeTransfer = f.state.revision;
  f.op('transferOut', 'Library', 130, { id: 'MoveOne', deposit: 'DepositOne', target: 'Branch' });
  f.op('transferReceive', 'Branch', 131, { id: 'MoveOne', checksum: digest });
  const revision = f.state.revision;
  f.close();

  const reopened = new Store(file, samplePolicy);
  try {
    const state = reopened.snapshot();
    assert.equal(state.transfers.length, 1);
    assert.equal(state.transfers[0]!.status, 'received');
    assert.equal(state.transfers[0]!.targetDepositId, 'MoveOne-H');
    assert.equal(state.deposits.find(item => item.id === 'DepositOne')!.status, 'transferred');
    // 重放到最新版本必须与当前台账指纹一致（内部会核对重放回执指纹）。
    const replay = reopened.replay('Editor', revision);
    assert.equal(replay.operations, revision);
    const diff = reopened.compare('Editor', beforeTransfer, revision);
    assert.deepEqual(diff.deposits.map(item => [item.id, item.old, item.current]),
      [['DepositOne', 'accepted', 'transferred'], ['MoveOne-H', null, 'accepted']]);
  } finally {
    reopened.close();
  }
});

test('handover 模块别名与命令别名指向同一套办理实现', t => {
  assert.equal(handoverApi.declareTransfer, transferOut);
  assert.equal(handoverApi.confirmTransfer, transferReceive);
  assert.equal(handoverApi.transferBoard, transferLedger);

  // 别名入口走完整接收。
  const happy = desk();
  t.after(() => happy.close());
  acceptedAtLibrary(happy);
  happy.op('declareTransfer', 'Library', 130,
    { id: 'AliasOne', deposit: 'DepositOne', target: 'Branch' });
  const receipt = happy.op<{ transfer: string; digest: string }>('confirmTransfer', 'Branch', 131,
    { id: 'AliasOne', checksum: digest });
  assert.equal(receipt.transfer, 'AliasOne');
  assert.equal(row(happy, 'AliasOne').openableBy, 'Branch');
  // 已接收的移交不能用退回别名登记退回。
  assert.throws(() => happy.op('registerReturn', 'Branch', 132,
    { id: 'AliasOne', reason: '事后发现问题' }), { key: 'wrong-state' });

  // 另一台账走退回/收回别名，且不发生接收消费。
  const back = desk();
  t.after(() => back.close());
  acceptedAtLibrary(back);
  back.op('declareTransfer', 'Library', 140,
    { id: 'AliasTwo', deposit: 'DepositOne', target: 'Branch' });
  back.op('transferReject', 'Branch', 141,
    { id: 'AliasTwo', reason: '摘要对不上', issue: 'mismatch' });
  assert.equal(row(back, 'AliasTwo').status, 'returned');
  back.op('takeBack', 'Library', 142, { id: 'AliasTwo' });
  assert.equal(row(back, 'AliasTwo').status, 'reclaimed');
  assert.equal(row(back, 'AliasTwo').openableBy, 'Library');
  assert.equal(back.state.deposits.length, 1);
});
