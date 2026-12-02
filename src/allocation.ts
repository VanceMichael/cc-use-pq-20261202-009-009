import { actor, event, latest, notify, panelFor, rule, sorted, version } from './model.js';
import type { Actor, Contestant, Desk, Panel } from './model.js';
import { ids, integer, restrict } from './input.js';
import type { Inputs } from './input.js';
import { currentWorks } from './intake.js';
import { coverage, eligible, loads } from './panels.js';
import { fingerprint } from './digest.js';
import { createHmac } from 'node:crypto';

interface Arc {
  to: number;
  opposite: number;
  room: number;
  cost: number;
}

class Network {
  private arcs: Arc[][];

  constructor(size: number) {
    this.arcs = Array.from({length:size},()=>[]);
  }

  join(from: number, to: number, room: number, cost: number) {
    const outward = { to, opposite: this.arcs[to].length, room, cost };
    this.arcs[to].push({ to: from, opposite: this.arcs[from].length, room: 0, cost: -cost });
    this.arcs[from].push(outward);
    return outward;
  }

  route(start: number, target: number) {
    const size = this.arcs.length;
    const distance = new Float64Array(size).fill(Infinity);
    const parents = new Int32Array(size).fill(-1);
    const edgeNames = new Int32Array(size).fill(-1);
    const pending = new Uint8Array(size);
    const queue: number[] = [start];
    pending[start] = 1;
    distance[start] = 0;
    for (let first = 0; first < queue.length; first++) {
      const from = queue[first];
      pending[from] = 0;
      if (from === target) continue;
      for (const [i, edge] of this.arcs[from].entries()) {
        if (!edge.room) continue;
        const cost = distance[from] + edge.cost;
        if (cost < distance[edge.to]) {
          distance[edge.to] = cost;
          parents[edge.to] = from;
          edgeNames[edge.to] = i;
          if (!pending[edge.to]) {
            queue.push(edge.to);
            pending[edge.to] = 1;
          }
        }
      }
    }
    if (parents[target] < 0) return false;
    let current = target;
    while (current !== start) {
      const from = parents[current];
      const step = this.arcs[from][edgeNames[current]];
      step.room--;
      this.arcs[step.to][step.opposite].room++;
      current = from;
    }
    return true;
  }
}

interface Need {
  work: Contestant;
  count: number;
  panel: Panel | undefined;
  seen: Set<string>;
}

interface Supply {
  actor: Actor;
  used: number;
}

function demands(state: Desk, filter: string[] | undefined): Need[] {
  const records = currentWorks(state).filter(work => work.withdrawnAt === undefined);
  const ready = filter ? filter.map(id => {
    const record = records.find(work=>work.id===id);
    rule(record,'nonassignable-work','某一选定稿件已撤下或不存在',409);
    return record;
  }) : records;
  rule(ready.length <= 80,'assignment-limit','一组评阅分配最多处理 80 份稿件',413);
  return ready.sort((a,b)=>sorted(a.id,b.id)).flatMap(work=>{
    const panel=panelFor(state,work);
    const count=coverage(state,panel).missing;
    return count?[{work,count,panel,seen:new Set(panel?.assignments.map(item=>item.reviewer)??[])}]:[];
  });
}

function supply(state: Desk): Supply[] {
  const used=loads(state);
  return state.policy.actors.filter(person=>person.role==='reviewer'&&(used.get(person.id)??0)<person.load)
    .map(actor=>({actor,used:used.get(actor.id)??0}));
}

interface Pick {
  work: string;
  version: number;
  reviewer: string;
}

function planAssignments(state: Desk, requested?: string[]) {
  const need=demands(state,requested);
  const have=supply(state);
  const firstReviewer=1+need.length;
  const target=firstReviewer+have.length;
  const network=new Network(target+1);
  const pairs:{edge:Arc;pick:Pick}[]=[];
  for (const [i, item] of need.entries()) {
    network.join(0,1+i,item.count,0);
    for (const [j, source] of have.entries()) {
      if (item.seen.has(source.actor.id)||!eligible(state,item.work,source.actor)) continue;
      const edge=network.join(1+i,firstReviewer+j,1,0);
      const pick={work:item.work.id,version:item.work.version,reviewer:source.actor.id};
      pairs.push({edge,pick});
    }
  }
  for (const [i, source] of have.entries()) {
    for (let load=source.used;load<source.actor.load;load++) {
      network.join(firstReviewer+i,target,1,load);
    }
  }
  let filled=0;
  while(network.route(0,target)) filled++;
  const picks=pairs.filter(item=>item.edge.room===0).map(item=>item.pick);
  const count=need.reduce((sum,item)=>sum+item.count,0);
  const distribution=need.map(item=>{
    const assigned=picks.filter(pick=>pick.work===item.work.id).length;
    return {work:item.work.id,version:item.work.version,required:item.count,assigned,shortfall:item.count-assigned};
  });
  return {count,filled,picks,distribution};
}

export function previewAllocation(state: Desk, by: string, raw: Inputs) {
  actor(state,by,'editor');
  restrict(raw,['works'],'allocation');
  rule(state.now>=state.policy.intakeUntil&&state.now<state.policy.reviewUntil,
    'review-window','当前不在评阅期',409);
  const works=raw.works===undefined?undefined:ids(raw.works,'works',1,80);
  const body={ revision:state.revision, asOf:state.now, ...planAssignments(state,works) };
  return {...body,basis:fingerprint(body)};
}

export function applyAllocation(state: Desk, by: string, raw: Inputs, secret: string) {
  restrict(raw,['works','revision','basis','due'],'allocation');
  const revision=integer(raw.revision,'revision',0,Number.MAX_SAFE_INTEGER);
  rule(state.revision===revision,'plan-stale','评阅分配前件已更新，需重新预览',409);
  const draft=previewAllocation(state,by,{works:raw.works});
  rule(raw.basis===draft.basis,'plan-stale','评阅分配时间或候选已经改变',409);
  const due=integer(raw.due,'due',state.now+1,state.policy.reviewUntil);
  const result=[];
  for (const pick of draft.picks) {
    const work=version(state,pick.work,pick.version);
    rule(latest(state,work.id)===work,'plan-stale','稿件版本已经变更',409);
    let panel=panelFor(state,work);
    if (!panel) {
      panel={ id:'P'+(++state.serial), work:work.id, version:work.version,
        assignments:[], recused:[],createdAt:state.now };
      state.panels.push(panel);
    }
    const alias='M'+createHmac('sha256',secret).update(JSON.stringify(
      [work.id,work.version,++state.serial,pick.reviewer])).digest('hex').slice(0,32);
    panel.assignments.push({ ...pick,alias,assignedAt:state.now,due });
    notify(state,pick.reviewer,'review-assigned',alias);
    event(state,by,'review-assigned',{panel:panel.id,alias,reviewer:pick.reviewer,allocation:draft.basis},work.id);
    result.push({ ...pick,alias });
  }
  event(state,by,'panel-allocation-applied',{basis:draft.basis,filled:draft.filled});
  return {...draft,applied:result};
}
