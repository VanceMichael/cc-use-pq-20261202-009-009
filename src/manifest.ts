import { actor, award, rule, sorted, version } from './model.js';
import type { Desk } from './model.js';
import { coverageAt } from './rights.js';
import { fingerprint } from './digest.js';

export function publicationCheck(state: Desk, by: string, name: string) {
  actor(state, by, 'editor');
  const decision = award(state, name);
  const days = state.policy.demand.map(item=>item.ends);
  const pastAll = Math.max(...days)<=state.now;
  const candidates = decision.rows.filter(row=>row.result==='selected');
  const records = candidates.map(row=>{
    const submitted=version(state,row.work,row.version);
    const related=state.deposits.filter(item=>item.decision===name&&item.work===row.work&&item.version===row.version);
    const rights=coverageAt(state,row.work,row.version,state.now,true);
    const complete=rights.complete;
    const standing=related.filter(item=>item.status==='accepted');
    const earlier=related.filter(item=>item.status==='recalled');
    const offered=related.filter(item=>item.status==='offered');
    const pending=earlier.filter(item=>!state.events.some(event=>event.type==='deposit-withdrawal-confirmed' &&
      event.data!==null && !!event.data && typeof event.data==='object' &&
      'deposit' in event.data&&event.data.deposit===item.id));
    let status:'lapsed'|'blocked'|'awaiting-offer'|'awaiting-acceptance'|'deliverable'|'withdrawal-unconfirmed';
    if (pending.length) status='withdrawal-unconfirmed';
    else if(pastAll) status='lapsed';
    else if(!complete) status='blocked';
    else if(standing.length) status='deliverable';
    else if(offered.length) status='awaiting-acceptance';
    else status='awaiting-offer';
    return {
      work:row.work,version:row.version,title:submitted.title,category:row.category,language:submitted.language,
      status,grants:rights.grantIds,gaps:rights.gaps,
      accepted:standing.map(item=>item.id).sort(sorted),
      offers:offered.map(item=>item.id).sort(sorted),
      recalls:earlier.map(item=>item.id).sort(sorted),
    };
  });
  const announcement=state.announcements.find(item=>item.decision===name);
  return {decision:name,decisionDigest:decision.digest,at:state.now,
    published:announcement?.id??null,report:records };
}

function reference(data: unknown, name: string) {
  return data !== null && typeof data === 'object' &&
    ('deposit' in data && data.deposit === name || 'id' in data && data.id === name);
}

const custodyEvents = new Set([
  'deposit-offered', 'deposit-accepted', 'deposit-blocked', 'deposit-recalled',
  'deposit-withdrawal-confirmed',
]);

function timeline(state: Desk, name: string) {
  return state.events.filter(line => custodyEvents.has(line.type) && reference(line.data, name));
}

export function custodyManifest(state: Desk, by: string, from: number, to: number) {
  actor(state,by,'library');
  rule(from<to,'invalid-window','馆藏对账时间范围须有效',400);
  const rows=state.deposits.filter(item=>item.storage===by&&item.offeredAt<to).flatMap(item=>{
    const work=version(state,item.work,item.version);
    const decision=award(state,item.decision);
    const history=timeline(state,item.id);
    const activity=history.filter(line=>line.at>=from&&line.at<to)
      .map(({at,type,number})=>({at,type,number}));
    if(!activity.length&&item.status!=='accepted') return [];
    const verified=coverageAt(state,item.work,item.version,state.now,true);
    const receipt=history.find(line=>line.type==='deposit-accepted')?.data??null;
    return [{id:item.id,work:item.work,version:item.version,title:work.title,
      decision:decision.id,decisionHash:decision.digest,checksum:item.checksum,activity,receipt,
      currentStatus:item.status,acceptedAt:item.acceptedAt??null,updatedAt:item.changedAt,
      withdrawalConfirmedAt:history.find(line=>line.type==='deposit-withdrawal-confirmed')?.at??null,
      futureUse:item.status==='accepted'&&verified.complete,
      grants:verified.grantIds}];
  });
  rows.sort((a,b)=>sorted(a.id,b.id));
  const body={at:state.now,revision:state.revision,receiver:by,interval:{from,to},rows};
  return { ...body,digest:fingerprint(body) };
}
