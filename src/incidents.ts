import { actor, event, notify, panelFor, rule, sorted, version } from './model.js';
import type { Desk } from './model.js';
import { id, integer, enumeration, restrict, string } from './input.js';
import type { Inputs } from './input.js';
import { fingerprint } from './digest.js';

export interface Concern {
  id: string;
  work: string;
  version: number;
  kind: 'identity-exposure' | 'prior-publication' | 'role-conflict';
  raisedBy: string;
  opened: number;
  evidence: string;
  state: 'open' | 'cleared' | 'excluded';
  resolvedBy?: string;
  resolvedAt?: number;
  explanation?: string;
}

function intake(scope: Desk, name: string) {
  const result=scope.concerns.find(item=>item.id===name);
  rule(result,'missing-concern','找不到评审核查单',404);
  return result;
}

function receiptOpen(state: Desk) {
  rule(state.now>=state.policy.intakeUntil && state.now<state.policy.decisionUntil &&
    !state.decisions.length,'concern-window','评选状态不允许变更核查',409);
}

export function raiseConcern(state:Desk,by:string,input:Inputs) {
  receiptOpen(state);
  restrict(input,['id','work','version','kind','evidence'],'concern');
  const involved=actor(state,by);
  const work=version(state,id(input.work,'work'),integer(input.version,'version',1,1000));
  rule(involved.role==='editor'||work.authors.includes(by),'not-authorized','只可报告本人来稿或经办稿件',403);
  rule(work.withdrawnAt===undefined,'stale-version','已撤回的稿件无需再核查',409);
  const key=id(input.id,'concern');
  rule(!state.concerns.some(item=>item.id===key),'duplicate-concern','该核查单编号已存在',409);
  const kind=enumeration(input.kind,['identity-exposure','prior-publication','role-conflict'],'kind');
  rule(!state.concerns.some(item=>item.work===work.id&&item.version===work.version&&
    item.kind===kind&&item.state==='open'),'duplicate-concern','同版本已有相同类型的待核查事项',409);
  const row:Concern={id:key,work:work.id,version:work.version,kind,raisedBy:by,
    opened:state.now,evidence:string(input.evidence,'evidence',1000),state:'open'};
  state.concerns.push(row);
  event(state,by,'concern-opened',{id:key,kind,version:work.version},work.id);
  for(const person of state.policy.actors.filter(item=>item.role==='editor'&&item.id!==by)) {
    notify(state,person.id,'concern-opened',key);
  }
  return {id:key,state:row.state,version:work.version};
}

export function concludeConcern(state:Desk,by:string,input:Inputs) {
  receiptOpen(state);
  actor(state,by,'editor');
  restrict(input,['id','result','note'],'conclusion');
  const row=intake(state,id(input.id,'concern'));
  rule(row.raisedBy!==by,'not-independent','发起人不能独立裁定同一核查',403);
  rule(row.state==='open','concern-closed','该核查已结案',409);
  const result=enumeration(input.result,['cleared','excluded'],'result');
  const note=string(input.note,'note',1000);
  row.state=result;
  row.resolvedBy=by;
  row.resolvedAt=state.now;
  row.explanation=note;
  const work=version(state,row.work,row.version);
  if(result==='excluded') {
    const panel=panelFor(state,work);
    for(const assignment of panel?.assignments??[]) {
      if(assignment.ended!==undefined) continue;
      assignment.ended=state.now;
      assignment.terminal='withdrawn';
      notify(state,assignment.reviewer,'review-ended',assignment.alias);
    }
  }
  event(state,by,'concern-closed',{id:row.id,result,note},work.id);
  for(const author of work.authors) notify(state,author,'concern-'+result,row.id);
  return row;
}

export function concernsFor(state:Desk,id:string,revision:number) {
  return state.concerns.filter(item=>item.work===id&&item.version===revision);
}

export function concernView(state:Desk,by:string,workId:string,revision:number) {
  const work=version(state,workId,revision);
  const who=actor(state,by);
  rule(who.role==='editor'||work.authors.includes(by),'not-authorized','不能查看该稿核查',403);
  const rows=concernsFor(state,workId,revision);
  const content=rows.map(item=>who.role==='editor'?item:({
    id:item.id,kind:item.kind,state:item.state,opened:item.opened,
    resolvedAt:item.resolvedAt??null,explanation:item.explanation??null,
  }));
  return {work:workId,version:revision,at:state.now,items:content};
}

export function beforeDecision(state:Desk) {
  const latest=new Map(state.works.map(row=>[row.id,row.version]));
  const waiting=state.concerns.filter(item=>item.state==='open'&&item.version===latest.get(item.work)&&
    version(state,item.work,item.version).withdrawnAt===undefined);
  rule(!waiting.length,'concern-pending','仍例行核查中的最新稿件：'+
    [...new Set(waiting.map(item=>item.work))].sort(sorted).join('、'),409);
}

export function mayReview(state:Desk,id:string,version:number) {
  return !concernsFor(state,id,version).some(item=>item.state==='excluded');
}

export function concernBoard(state:Desk,by:string) {
  actor(state,by,'editor');
  const latest=new Map(state.works.map(row=>[row.id,row.version]));
  const current=state.concerns.map(row=>({
    ...row,appliesToCurrent:latest.get(row.work)===row.version,
    withdrawn:version(state,row.work,row.version).withdrawnAt!==undefined,
  })).sort((a,b)=>Number(b.state==='open')-Number(a.state==='open')||a.opened-b.opened||sorted(a.id,b.id));
  const counts={
    open:current.filter(row=>row.state==='open'&&row.appliesToCurrent&&!row.withdrawn).length,
    cleared:current.filter(row=>row.state==='cleared').length,
    excluded:current.filter(row=>row.state==='excluded').length,
  };
  const body={asOf:state.now,revision:state.revision,counts,items:current};
  return {...body,digest:fingerprint(body)};
}
