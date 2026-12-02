import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareUse } from '../src/authorizations.js';
import { fingerprint } from '../src/digest.js';
import { custodyManifest, publicationCheck } from '../src/manifest.js';
import { coverageAt } from '../src/rights.js';
import { custodyView, proof, verifyPackage } from '../src/transfer.js';
import { catalog, completeRights, desk, digest, fails, grant, offer, winner } from './fixtures.js';

const need = { language: 'zh', use: 'reading-room', region: 'Local', starts: 140, ends: 300 };

test('相邻授权拼接，另一作者或另一地区的覆盖不能代替本人缺口', t => {
  const f = desk();
  t.after(() => f.close());
  const decision = winner(f);
  assert.equal(decision.rows[0].result, 'selected');
  grant(f, 'LarkFirst', 'Lark', { ends: 218 });
  grant(f, 'LarkLater', 'Lark', { starts: 220 });
  grant(f, 'LarkWrongRegion', 'Lark', { region: 'Remote' });
  grant(f, 'JunRead', 'Jun');
  grant(f, 'LarkCatalog', 'Lark', catalog);
  grant(f, 'JunCatalog', 'Jun', catalog);
  const scope = coverageAt(f.state, 'ManuscriptA', 1, 100);
  assert.deepEqual(scope.gaps, [{ author: 'Lark', language: 'zh', use: 'reading-room', region: 'Local',
    missing: [{ starts: 218, ends: 220 }] }]);
  fails(() => offer(f), 'insufficient-rights');
  assert.equal(f.state.deposits.length, 0);
  fails(() => grant(f, 'MossRead', 'Moss'), 'not-author');
  grant(f, 'Join', 'Lark', { starts: 218, ends: 220 });
  const result = coverageAt(f.state, 'ManuscriptA', 1, 100);
  assert.equal(result.complete, true);
  assert.ok(result.grantIds.includes('Join'));
  assert.equal(result.grantIds.includes('LarkWrongRegion'), false);
  offer(f);
  assert.equal(f.state.deposits[0].status, 'offered');
});

test('用途查询保留来源边界，不能把超出规程的范围当成允许使用', t => {
  const f = desk();
  t.after(() => f.close());
  winner(f);
  completeRights(f);
  const requests = [need, { ...need, ends: 305 }, { ...need, starts: 200, ends: 250 }];
  const query = { work: 'ManuscriptA', version: 1, requests };
  const result = compareUse(f.state, 'Editor', query);
  assert.deepEqual(result.entries.map(entry => entry.admitted), [true, false, true]);
  assert.deepEqual(result.entries[2].rights.map(item => [item.starts, item.ends]),
    [[200, 220], [220, 250]]);
  assert.deepEqual(result.entries[2].rights[0].contributed.map(item => item.proof),
    [['JunRead'], ['LarkOne']]);
  assert.deepEqual(result.entries[2].rights[1].contributed.map(item => item.proof),
    [['JunRead'], ['LarkTwo']]);
  assert.deepEqual(result.entries[1].rights.at(-1)?.missing, ['Jun', 'Lark']);
  fails(() => compareUse(f.state, 'Library', query), 'not-authorized');
  offer(f);
  assert.deepEqual(compareUse(f.state, 'Library', query).entries, result.entries);
  fails(() => compareUse(f.state, 'Branch', query), 'not-authorized');
  const before = compareUse(f.state, 'Editor', { ...query, at: 99 });
  assert.ok(before.entries.every(entry => !entry.fullAuthorization));
});

test('馆藏按收件馆和摘要签收，错误操作均不消耗版本', t => {
  const f = desk();
  t.after(() => f.close());
  winner(f);
  completeRights(f);
  offer(f);
  const atOffer = f.state.revision;
  const input = { id: 'DepositOne', checksum: digest };
  assert.equal(publicationCheck(f.state, 'Editor', 'Awards').report[0].status, 'awaiting-acceptance');
  fails(() => f.op('accept', 'Branch', 121, input), 'missing-deposit');
  fails(() => f.op('accept', 'Editor', 121, input), 'not-authorized');
  fails(() => f.op('accept', 'Library', 121, { ...input, checksum: '0'.repeat(64) }), 'checksum-mismatch');
  assert.equal(f.state.revision, atOffer);
  f.op('accept', 'Library', 122, input);
  assert.equal(publicationCheck(f.state, 'Editor', 'Awards').report[0].status, 'deliverable');
  assert.ok(custodyView(f.state, 'Library', 'DepositOne').remainsInUse);
  fails(() => custodyView(f.state, 'Branch', 'DepositOne'), 'missing-deposit');
  fails(() => offer(f, 'Duplicate', 123), 'duplicate-offer');
  assert.equal(custodyManifest(f.state, 'Branch', 120, 123).rows.length, 0);
});

test('过去的授权撤回不影响未来覆盖，但活动缺口触发邀约阻断和已入藏撤回', t => {
  const f = desk();
  t.after(() => f.close());
  winner(f);
  completeRights(f);
  offer(f);
  f.op('accept', 'Library', 122, { id: 'DepositOne', checksum: digest });
  offer(f, 'DepositTwo', 122, 'Branch');
  const expired = f.op<{ affected: string[] }>('revokeGrant', 'Lark', 220,
    { id: 'LarkOne', reason: '已经结束的前段授权' });
  assert.deepEqual(expired.affected, []);
  assert.equal(f.state.deposits[0].status, 'accepted');
  assert.equal(f.state.deposits[1].status, 'offered');
  const live = f.op<{ affected: string[] }>('revokeGrant', 'Lark', 225,
    { id: 'LarkTwo', reason: '今后的阅读许可撤回' });
  assert.deepEqual(live.affected, ['DepositOne', 'DepositTwo']);
  assert.deepEqual(f.state.deposits.map(item => item.status), ['recalled', 'blocked']);
  const report = publicationCheck(f.state, 'Editor', 'Awards');
  assert.equal(report.report[0].status, 'withdrawal-unconfirmed');
  assert.deepEqual(report.report[0].gaps[0].missing, [{ starts: 225, ends: 300 }]);
  fails(() => f.op('accept', 'Branch', 226, { id: 'DepositTwo', checksum: digest }), 'deposit-closed');
  assert.deepEqual(custodyManifest(f.state, 'Branch', 225, 226).rows[0].activity.map(row => row.type),
    ['deposit-blocked']);
  fails(() => f.op('acknowledgeRecall', 'Branch', 226, { id: 'DepositTwo', checksum: digest, note: '确认' }), 'wrong-state');
  const reply = f.op('acknowledgeRecall', 'Library', 227, { id: 'DepositOne', checksum: digest, note: '已停阅' });
  const retry = f.op('acknowledgeRecall', 'Library', 228, { id: 'DepositOne', checksum: digest, note: '重复消息' });
  assert.deepEqual(retry, reply);
  const result = custodyManifest(f.state, 'Library', 225, 229);
  assert.equal(result.rows[0].withdrawalConfirmedAt, 227);
  assert.deepEqual(result.rows[0].activity.map(row => row.type),
    ['deposit-recalled', 'deposit-withdrawal-confirmed']);
  assert.equal(publicationCheck(f.state, 'Editor', 'Awards').report[0].status, 'blocked');
  assert.equal(custodyView(f.state, 'Library', 'DepositOne').confirmationPending, false);
});

test('离线凭单保留原签收摘要，漏授权时即使重新计算摘要也会失败', t => {
  const f = desk();
  t.after(() => f.close());
  winner(f);
  completeRights(f);
  offer(f);
  const receipt = f.op('accept', 'Library', 123, { id: 'DepositOne', checksum: digest });
  const before = proof(f.state, 'Library', 'DepositOne');
  assert.deepEqual(before.receipt, receipt);
  assert.equal(verifyPackage(before).valid, true);
  f.op('revokeGrant', 'Lark', 170, { id: 'LarkOne', reason: '立即停止' });
  assert.deepEqual(proof(f.state, 'Library', 'DepositOne'), before);
  const { digest: previous, ...body } = structuredClone(before);
  assert.equal(previous.length, 64);
  const dislocated = body.grants.find(item => item.id === 'LarkTwo');
  assert.ok(dislocated);
  dislocated.starts = 221;
  const forged = verifyPackage({ ...body, digest: fingerprint(body) });
  assert.equal(forged.packageHash, true);
  assert.equal(forged.links, true);
  assert.equal(forged.valid, false);
  assert.deepEqual(forged.gaps.map(item => [item.author, item.starts, item.ends]),
    [['Lark', 220, 221]]);
});
