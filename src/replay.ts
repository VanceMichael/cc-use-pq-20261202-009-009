import { execute } from './command.js';
import type { Command } from './command.js';
import { fingerprint } from './digest.js';
import { rule, startDesk } from './model.js';
import type { Policy } from './model.js';

export interface JournalRow {
  revision: number;
  actor: string;
  key: string;
  input: string;
  request: string;
  body: string;
  hash: string;
}

function raw<T>(text: string, reason: string) {
  try { return JSON.parse(text) as T; }
  catch { rule(false,'integrity-error','操作日志格式无法核对：'+reason,500); }
}

export function reconstruct(policy:Policy, secret:string, events:Iterable<JournalRow>, target:number) {
  const state=startDesk(policy);
  let revision=0;
  for(const row of events) {
    revision++;
    rule(row.revision===revision,'integrity-error','操作日志版本不连续',500);
    const command=raw<Command>(row.request,'request');
    const stored=raw<unknown>(row.body,'receipt');
    rule(command.actor===row.actor&&command.key===row.key&&fingerprint(command)===row.input,
      'integrity-error','操作日志的请求标识或指纹不符',500);
    rule(fingerprint(stored)===row.hash,'integrity-error','操作日志回执指纹不符',500);
    const issued=execute(state,command,secret);
    rule(fingerprint(issued)===row.hash,'integrity-error','重放回执变化，出错版本 '+revision,500);
  }
  rule(state.revision===target,'integrity-error','操作日志缺少请求的版本',500);
  const digest=fingerprint(state);
  return {revision,digest,state};
}

export function difference(before: ReturnType<typeof reconstruct>, after: ReturnType<typeof reconstruct>) {
  const links = new Map(before.state.deposits.map(row=>[row.id,row]));
  const awards = new Set(before.state.decisions.map(row=>row.digest));
  const manuscripts = new Map(before.state.works.map(row=>[row.id,row]));
  const work = [...new Map(after.state.works.map(row=>[row.id,row])).values()];
  const versionChanges=work.flatMap(row=>{
    const old=manuscripts.get(row.id);
    if(old?.version===row.version&&old?.withdrawnAt===row.withdrawnAt) return [];
    return [{id:row.id,previous:old?.version??null,current:row.version,
      withdrawn:row.withdrawnAt!==undefined}];
  });
  const deposits=after.state.deposits.flatMap(item=>{
    const old=links.get(item.id);
    if(old?.status===item.status&&old?.changedAt===item.changedAt) return [];
    return [{id:item.id,work:item.work,version:item.version,old:old?.status??null,
      current:item.status,changedAt:item.changedAt}];
  });
  return {
    before:before.revision,after:after.revision,
    digests:{before:before.digest,after:after.digest},
    versionChanges,deposits,decisions:after.state.decisions.filter(row=>!awards.has(row.digest)),
    newBallots:after.state.ballots.length-before.state.ballots.length,
    newEvents:after.state.events.length-before.state.events.length,
    newNotices:after.state.inbox.length-before.state.inbox.length,
  };
}
