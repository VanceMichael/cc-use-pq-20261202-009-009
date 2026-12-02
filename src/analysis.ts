import { actor, categories, latest, panelFor, sorted } from './model.js';
import type { Contestant, Desk } from './model.js';
import { ranking } from './awards.js';
import { fingerprint, median, rounded } from './digest.js';
import { eligible, loads } from './panels.js';
import { currentWorks } from './intake.js';

interface PanelSignals {
  work: string;
  version: number;
  complete: number;
  ignored: number;
  maximumSpread: number | null;
  averageJudges: number | null;
  closestCriterion: string | null;
  scores: { criterion: string; lower: number; upper: number; typical: number }[];
}

function signals(state:Desk, work:Contestant):PanelSignals {
  const panel=panelFor(state,work);
  const all=state.ballots.filter(ballot=>ballot.panel===panel?.id);
  const admitted=all.filter(ballot=>!panel!.recused.includes(ballot.reviewer)&&
    panel!.assignments.some(assign=>assign.alias===ballot.alias&&assign.terminal==='scored'));
  const rows=state.policy.criteria.map(criterion=>{
    const values=admitted.map(ballot=>ballot.scores[criterion.id]);
    if(!values.length) return null;
    return { criterion:criterion.id,lower:Math.min(...values),upper:Math.max(...values),typical:median(values) };
  }).filter(item=>item!==null);
  const totals=admitted.map(ballot=>state.policy.criteria.reduce((total,c)=>
    total+ballot.scores[c.id]*c.weight/100,0));
  const order=rows.toSorted((a,b)=>(b.upper-b.lower)-(a.upper-a.lower)||sorted(a.criterion,b.criterion));
  return {
    work:work.id,version:work.version,complete:admitted.length,ignored:all.length-admitted.length,
    maximumSpread:order.length?order[0].upper-order[0].lower:null,
    averageJudges:totals.length?rounded(totals.reduce((a,b)=>a+b,0)/totals.length):null,
    closestCriterion:order.at(-1)?.criterion??null,scores:rows,
  };
}

function checklist(state:Desk, records:Contestant[], by:string) {
  const now=state.now;
  const open=now>=state.policy.intakeUntil&&now<state.policy.reviewUntil;
  const filled=loads(state);
  const rows=records.map(work=>{
    const panel=panelFor(state,work);
    const enrolled=new Set(panel?.assignments.map(item=>item.reviewer)??[]);
    const possible=state.policy.actors.filter(person=>eligible(state,work,person)&&!enrolled.has(person.id));
    const reachable=possible.filter(person=>(filled.get(person.id)??0)<person.load);
    const issue=state.concerns.filter(row=>row.work===work.id&&row.version===work.version&&row.state==='open');
    const latestScore=signals(state,work);
    return {...latestScore,
      pending:issue.map(row=>row.id),
      assignable:open&&work.withdrawnAt===undefined?reachable.length:0,
      mayNeedReview:latestScore.complete<state.policy.minimumScores&&work.withdrawnAt===undefined,
      initiatedByEditor:state.events.some(line=>line.actor===by&&line.work===work.id&&line.type==='review-assigned'),
    };
  });
  return rows.sort((a,b)=>Number(b.mayNeedReview)-Number(a.mayNeedReview)||
    b.pending.length-a.pending.length||(b.maximumSpread??0)-(a.maximumSpread??0)||sorted(a.work,b.work));
}

export function decisionDiagnostics(state:Desk,by:string) {
  actor(state,by,'editor');
  const records=currentWorks(state);
  const live=records.filter(work=>work.withdrawnAt===undefined);
  const board=checklist(state,records,by);
  const scores=ranking(state);
  const summaries=categories.map(category=>{
    const rows=scores.filter(row=>row.category===category);
    const selected=rows.filter(row=>row.result==='selected');
    const reserve=rows.filter(row=>row.result==='reserve');
    const last=selected.at(-1)??null, next=reserve[0]??null;
    const threshold=last&&next?rounded(last.score!-next.score!):null;
    const included=live.filter(row=>row.category===category);
    const languages=[...new Set(included.map(row=>row.language))].sort();
    return {
      category,submitted:rows.length,
      completed:rows.filter(item=>item.score!==null).length,selected:selected.length,
      reserve:reserve.length,incomplete:rows.filter(item=>item.result==='incomplete').length,
      margin: threshold, tied:threshold===0,
      languages:Object.fromEntries(languages.map(lang=>[lang,included.filter(row=>row.language===lang).length])),
    };
  });
  const payload={revision:state.revision,now:state.now,summaries,board,
    frozen:state.decisions[0]?.id??null};
  return {...payload,digest:fingerprint(payload)};
}

export function manuscriptAudit(state:Desk, by:string, name:string) {
  actor(state,by,'editor');
  const current=latest(state,name);
  if(!current) return null;
  const rows=state.works.filter(item=>item.id===name).map(work=>{
    const panel=panelFor(state,work);
    const counts=signals(state,work);
    return {
      version:work.version,submittedAt:work.submittedAt,withdrawnAt:work.withdrawnAt??null,
      ballotCount:counts.complete,ignoredBallots:counts.ignored,
      isCurrent:work===current, category:work.category,language:work.language,
      assigned:panel?.assignments.length??0,storedGrants:state.grants.filter(g=>g.work===work.id&&g.version===work.version).length,
    };
  });
  return {work:name,latest:current.version,versions:rows};
}
