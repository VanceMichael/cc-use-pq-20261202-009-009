import { actor, rule, sorted, version } from './model.js';
import type { Desk, Grant, Requirement } from './model.js';
import { id, integer, list, object, requirement, restrict } from './input.js';
import { fingerprint } from './digest.js';

type Point = { value: number; delta: number; grant: Grant };
type Eligible = { author: string; proof: string[] };

function effective(grant: Grant, requirement: Requirement, at: number) {
  return grant.at<=at&&(grant.withdrawnAt===undefined||at<grant.withdrawnAt)&&
    grant.language===requirement.language&&grant.region===requirement.region&&grant.use===requirement.use;
}

function bands(requirement:Requirement,grants:Grant[],authors:string[],at:number) {
  const steps: Point[]=[];
  const live=grants.filter(g=>effective(g,requirement,at));
  for(const grant of live) {
    const start=Math.max(requirement.starts,grant.starts);
    const end=Math.min(requirement.ends,grant.ends);
    if(start>=end) continue;
    steps.push({value:start,delta:1,grant},{value:end,delta:-1,grant});
  }
  steps.sort((a,b)=>a.value-b.value||a.delta-b.delta||sorted(a.grant.id,b.grant.id));
  const boundaries=[...new Set([requirement.starts,requirement.ends,...steps.map(item=>item.value)])].sort((a,b)=>a-b);
  const usage=new Map(authors.map(author=>[author,new Set<string>()]));
  let index=0;
  const intervals=[];
  for (let i=0;i+1<boundaries.length;i++) {
    const starts=boundaries[i],ends=boundaries[i+1];
    while (index<steps.length&&steps[index].value===starts) {
      const {delta,grant}=steps[index++];
      const accepted=usage.get(grant.author);
      if(delta===1) accepted?.add(grant.id);
      else accepted?.delete(grant.id);
    }
    const contributed:Eligible[]=authors.map(author=>({author,proof:[...usage.get(author)!].sort(sorted)}));
    const missing=contributed.filter(item=>!item.proof.length).map(item=>item.author);
    intervals.push({starts,ends,eligible:missing.length===0,missing,contributed});
  }
  return intervals;
}

function contained(data:Requirement,run:Requirement) {
  return data.region===run.region&&data.use===run.use&&data.language===run.language&&
    run.starts<=data.starts&&data.ends<=run.ends;
}

export function compareUse(state:Desk,by:string,input:unknown) {
  const operator=actor(state,by);
  const spec=object(input,'usage check');
  restrict(spec,['work','version','requests','at'],'usage check');
  const work=version(state,id(spec.work,'work'),integer(spec.version,'version',1,1000));
  rule(operator.role==='editor'||operator.role==='library'&&state.deposits.some(row=>
    row.work===work.id&&row.version===work.version&&row.storage===by),'not-authorized','无法查看此稿件的用途范围',403);
  const at=spec.at===undefined?state.now:integer(spec.at,'at',work.submittedAt,state.now);
  const requests=list(spec.requests,'requests',1,40,(row,path)=>{
    const value=object(row,path);
    restrict(value,['language','use','region','starts','ends'],path);
    return requirement(value);
  });
  const grants=state.grants.filter(item=>item.work===work.id&&item.version===work.version);
  const entries=requests.map(request=>{
    const rights=bands(request,grants,work.authors,at);
    const permits=state.policy.demand.filter(run=>contained(request,run));
    return {request,rights,policyCovers:permits.length!==0,
      fullAuthorization:rights.every(item=>item.eligible),
      admitted:permits.length>0&&rights.every(item=>item.eligible)};
  });
  const result={work:work.id,version:work.version,asOf:at,entries};
  return { ...result,digest:fingerprint(result) };
}
