import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DeskError, rule, timeLimit } from './model.js';
import { id, integer, object, readInput } from './input.js';
import type { Store } from './store.js';
import { assignmentView, authorView, editorDecision, editorQueue, libraryView, notices,
  personalQueue, publicNotice, traceWork } from './views.js';
import { decisionDiagnostics, manuscriptAudit } from './analysis.js';
import { concernBoard, concernView } from './incidents.js';
import { compareUse } from './authorizations.js';
import { previewAllocation } from './allocation.js';
import { custodyManifest, publicationCheck } from './manifest.js';
import { panelAudit, workload, rightsAudit } from './audit.js';
import { custodyView, proof, transferLedger, transferView, verifyPackage } from './transfer.js';

function send(response: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

async function body(request: IncomingMessage) {
  const type = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  rule(type === 'application/json', 'invalid-content-type', '请发送 application/json', 415);
  const limit = 600_000;
  rule(Number(request.headers['content-length'] ?? 0) <= limit, 'body-too-large', '提交材料超出大小限制', 413);
  let bytes = 0;
  const parts: Buffer[] = [];
  for await (const part of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += part.length;
    rule(bytes <= limit, 'body-too-large', '提交材料超出大小限制', 413);
    parts.push(part);
  }
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, bytes)); }
  catch { throw new DeskError('invalid-unicode', '正文须为 UTF-8', 400); }
  return readInput(text);
}

function route(request: IncomingMessage) {
  const url = request.url;
  rule(typeof url === 'string' && url.startsWith('/') && !url.startsWith('//'),
    'invalid-path', '请求路径无效', 400);
  const parsed = new URL(url, 'http://local');
  try {
    const parts = parsed.pathname.slice(1).split('/').map(part => decodeURIComponent(part));
    return { parts, search: parsed.searchParams };
  } catch {
    throw new DeskError('invalid-path', '请求路径编码无效', 400);
  }
}

function method(request: IncomingMessage, response: ServerResponse, name: string) {
  if (request.method !== name) {
    response.setHeader('allow', name);
    throw new DeskError('wrong-method', '此资源不支持该方法', 405);
  }
}

function parameters(query: URLSearchParams, accepted: string[] = []) {
  const used = new Set<string>();
  for (const key of query.keys()) {
    rule(accepted.includes(key) && !used.has(key), 'invalid-query', '查询有未知或重复字段 ' + key, 400);
    used.add(key);
  }
}

function param(query: URLSearchParams, label: string, previous: number, min: number, max: number) {
  const item = query.get(label);
  if (item === null) return previous;
  rule(/^\d+$/.test(item), 'invalid-query', label + ' 必须为非负整数', 400);
  return integer(Number(item), label, min, max);
}

function range(query: URLSearchParams, end: number) {
  parameters(query, ['from','to']);
  const from = param(query, 'from', 0, 0, timeLimit);
  const to = param(query, 'to', end, 0, timeLimit + 1);
  rule(from < to, 'invalid-query', '区间结束须晚于起点', 400);
  return { from, to };
}

const endpoints: Record<string,number[]> = {
  reviews: [1,2], works: [2,3], editors: [2], decisions: [1,2,3],
  deposits: [1,2,3], transfers: [1,2], transfer: [1,2], handovers: [1,2], handover: [1,2],
  inbox: [1], announcements: [2],
};

async function handle(store: Store, request: IncomingMessage, response: ServerResponse) {
  const { parts, search } = route(request);
  const [resource, name, action] = parts;
  if (parts.length === 1 && (resource === '' || resource === 'health')) {
    method(request, response, 'GET');
    parameters(search);
    send(response, 200, { status: 'ready', policy: store.policy.id });
    return;
  }
  if (parts.length === 1 && resource === 'verify') {
    method(request, response, 'POST');
    parameters(search);
    send(response, 200, verifyPackage(await body(request)));
    return;
  }
  if (parts.length === 2 && resource === 'editors' && name === 'allocate') {
    method(request,response,'POST');
    parameters(search);
    const by=id(request.headers['x-desk-actor'],'x-desk-actor');
    const raw=object(await body(request),'allocation');
    send(response,200,previewAllocation(store.snapshot(),by,raw));
    return;
  }
  if (parts.length === 1 && resource === 'usage') {
    method(request,response,'POST');
    parameters(search);
    const by=id(request.headers['x-desk-actor'],'x-desk-actor');
    const raw=await body(request);
    send(response,200,compareUse(store.snapshot(),by,raw));
    return;
  }
  if (parts.length === 1 && resource === 'commands') {
    method(request, response, 'POST');
    parameters(search);
    const by = id(request.headers['x-desk-actor'], 'x-desk-actor');
    const input = await body(request);
    rule(input !== null && typeof input === 'object' && 'actor' in input && input.actor === by,
      'actor-mismatch', '身份与操作发起方不一致', 403);
    send(response, 200, store.dispatch(input));
    return;
  }
  rule(Object.hasOwn(endpoints, resource) && endpoints[resource].includes(parts.length),
    'missing-resource', '没有这个接口', 404);
  method(request, response, 'GET');
  const state = store.snapshot();
  if (resource === 'announcements') {
    parameters(search);
    send(response, 200, publicNotice(state, id(name, 'announcement')));
    return;
  }
  const by = id(request.headers['x-desk-actor'], 'x-desk-actor');
  if (resource === 'reviews') {
    parameters(search);
    send(response, 200, name ? assignmentView(state, by, id(name,'alias')) : personalQueue(state, by));
    return;
  }
  if (resource === 'works' && action === 'concerns') {
    parameters(search,['version']);
    const revision=param(search,'version',0,1,1000);
    rule(revision>0,'missing-version','查询须提供版本',400);
    send(response,200,concernView(state,by,id(name,'work'),revision));
    return;
  }
  if (resource === 'works' && action === 'audit') {
    parameters(search);
    const result=manuscriptAudit(state,by,id(name,'work'));
    rule(result,'missing-work','没有该稿件',404);
    send(response,200,result);
    return;
  }
  if (resource === 'works' && action === 'trace') {
    const { from,to } = range(search,state.now+1);
    send(response,200,traceWork(state,by,id(name,'work'),from,to));
    return;
  }
  if (resource === 'works' && action === 'panel') {
    parameters(search,['version']);
    send(response,200,panelAudit(state,by,id(name,'work'),param(search,'version',0,1,1000)));
    return;
  }
  if (resource === 'works' && action === 'rights') {
    parameters(search,['version','at']);
    send(response,200,rightsAudit(state,by,id(name,'work'),param(search,'version',0,1,1000),
      param(search,'at',state.now,0,state.now)));
    return;
  }
  if (resource === 'works' && parts.length === 2) {
    parameters(search);
    send(response,200,authorView(state,by,id(name,'work')));
    return;
  }
  if (resource === 'editors') {
    if(name==='replay') {
      parameters(search,['revision']);
      send(response,200,store.replay(by,param(search,'revision',state.revision,0,Number.MAX_SAFE_INTEGER)));
      return;
    }
    if(name==='compare') {
      parameters(search,['before','after']);
      send(response,200,store.compare(by,param(search,'before',0,0,Number.MAX_SAFE_INTEGER),
        param(search,'after',state.revision,0,Number.MAX_SAFE_INTEGER)));
      return;
    }
    if (name === 'transfers') {
      parameters(search);
      send(response, 200, transferLedger(state, by));
      return;
    }
    parameters(search);
    if(name==='decision-check') { send(response,200,decisionDiagnostics(state,by));return; }
    if (name === 'queue') { send(response,200,editorQueue(state,by));return; }
    if (name === 'concerns') { send(response,200,concernBoard(state,by));return; }
    if (name === 'workload') { send(response,200,workload(state,by));return; }
  }
  if (resource === 'decisions') {
    parameters(search);
    if (action==='handoff') {
      send(response,200,publicationCheck(state,by,id(name,'decision')));
      return;
    }
    rule(!action,'missing-resource','没有这个接口',404);
    send(response,200,editorDecision(state,by,name?id(name,'decision'):undefined));
    return;
  }
  if (resource === 'deposits') {
    if (name==='manifest'&&!action) {
      const {from,to}=range(search,state.now+1);
      send(response,200,custodyManifest(state,by,from,to));
      return;
    }
    parameters(search);
    if (!name) { send(response,200,libraryView(state,by));return; }
    if (!action) { send(response,200,custodyView(state,by,id(name,'deposit')));return; }
    if (action === 'proof') { send(response,200,proof(state,by,id(name,'deposit')));return; }
  }
  if (resource === 'transfers' || resource === 'transfer' ||
      resource === 'handovers' || resource === 'handover') {
    parameters(search);
    if (!name) { send(response, 200, transferLedger(state, by)); return; }
    if (!action) { send(response, 200, transferView(state, by, id(name, 'transfer'))); return; }
  }
  if (resource === 'inbox') {
    parameters(search,['after','limit','unread']);
    const unread=search.get('unread');
    rule(unread===null||unread==='true'||unread==='false','invalid-query','unread 应为布尔值',400);
    send(response,200,notices(state,by,param(search,'after',0,0,Number.MAX_SAFE_INTEGER),
      param(search,'limit',20,1,100),unread!=='false'));
    return;
  }
  throw new DeskError('missing-resource','没有这个接口',404);
}

export function application(store: Store, unexpected = console.error) {
  return createServer({requestTimeout:25000,headersTimeout:10000},(req,res)=>{
    void handle(store,req,res).catch((error:unknown)=>{
      req.resume();
      if (res.destroyed || res.headersSent) return;
      if (error instanceof DeskError && error.status < 500) {
        send(res,error.status,{code:error.key,error:error.message});
      } else if (error && typeof error === 'object' && 'errcode' in error && [5,6].includes(Number(error.errcode))) {
        res.setHeader('retry-after','1');
        send(res,503,{code:'desk-busy',error:'活动台账正忙，请按原操作编号重试'});
      } else {
        unexpected(error);
        send(res,500,{code:'desk-error',error:'台账当前无法办理'});
      }
    });
  });
}
