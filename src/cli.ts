import { command } from './command.js';
import type { Command } from './command.js';
import { DeskError, rule, timeLimit } from './model.js';
import { id, integer, readInput } from './input.js';
import { installation, readDocument } from './settings.js';
import { Store } from './store.js';
import { verifyPackage, proof, transferLedger } from './transfer.js';
import { custodyManifest, publicationCheck } from './manifest.js';

interface Entry {
  line: number;
  request: Command;
}

class BatchError extends Error {
  constructor(readonly line: number, readonly cause: unknown) {
    super('第 ' + line + ' 行未完成');
  }
}

function output(value: unknown) {
  console.log(JSON.stringify(value));
}

function count(args: string[], expected: number) {
  rule(args.length === expected, 'invalid-arguments', '参数数量不正确', 400);
}

function number(value: string | undefined, field: string, max: number) {
  rule(value && /^\d+$/.test(value), 'invalid-arguments', field + ' 须为非负整数', 400);
  return integer(Number(value), field, 0, max);
}

export function planImport(raw: string) {
  const lines = raw.split(/\r?\n/);
  const entries: Entry[] = [];
  const keys = new Map<string, number>();
  for (const [index, text] of lines.entries()) {
    if (!text.trim()) continue;
    const line = index + 1;
    try {
      rule(Buffer.byteLength(text) <= 600_000, 'body-too-large', '单笔操作超出大小限制', 413);
      const request = command(readInput(text));
      const key = JSON.stringify([request.actor, request.key]);
      const first = keys.get(key);
      rule(first === undefined, 'duplicate-input', '同一执行人及操作号也出现在第 ' + first + ' 行', 409);
      keys.set(key, line);
      entries.push({ request, line });
    } catch (error) {
      throw new BatchError(line, error);
    }
  }
  rule(entries.length > 0 && entries.length <= 500, 'import-count', '每次导入须含 1 至 500 笔操作', 400);
  return entries;
}

function importCommands(store: Store, entries: Entry[]) {
  let handled = 0;
  let replayed = 0;
  for (const { line, request } of entries) {
    try {
      const result = store.dispatch(request);
      if (result.replay) replayed++;
      else handled++;
      output({ line, actor: request.actor, key: request.key, ...result });
    } catch (error) {
      throw new BatchError(line, error);
    }
  }
  output({ imported: handled, replayed, completed: entries.length });
}

function localStore() {
  const { policy, file } = installation();
  rule(file !== ':memory:', 'persistent-storage-required', '此操作需要 PRIZE_DB 指定台账文件', 400);
  return new Store(file, policy);
}

function help(args: string[]) {
  count(args, 0);
  console.log([
    '征文评审与入藏工作台命令',
    'verify FILE                          离线核对馆藏凭单',
    'apply FILE                           从 JSONL 逐笔登记，遇错停止',
    'replay EDITOR REVISION               重放指定操作版本',
    'compare EDITOR BEFORE AFTER          核对两个操作版本的业务变化',
    'handoff EDITOR DECISION              查看入选稿件的交接进度',
    'proof RECEIVER DEPOSIT               导出历史入藏凭单',
    'manifest LIBRARY FROM TO             输出馆藏对账记录',
    'transfers ACTOR                      查看馆际移交台账（编辑看全量，馆方看本馆）',
  ].join('\n'));
}

function queries(store: Store, verb: string, args: string[]) {
  const by = id(args[0], 'actor');
  switch (verb) {
    case 'replay':
      count(args, 2);
      return store.replay(by, number(args[1], 'revision', Number.MAX_SAFE_INTEGER));
    case 'compare':
      count(args, 3);
      return store.compare(by, number(args[1], 'before', Number.MAX_SAFE_INTEGER),
        number(args[2], 'after', Number.MAX_SAFE_INTEGER));
    case 'handoff':
      count(args, 2);
      return publicationCheck(store.snapshot(), by, id(args[1], 'decision'));
    case 'proof':
      count(args, 2);
      return proof(store.snapshot(), by, id(args[1], 'deposit'));
    case 'manifest':
      count(args, 3);
      return custodyManifest(store.snapshot(), by, number(args[1], 'from', timeLimit),
        number(args[2], 'to', timeLimit + 1));
    case 'transfers':
      count(args, 1);
      return transferLedger(store.snapshot(), by);
    default:
      throw new DeskError('unknown-command', '未知命令，请用 help 查询', 400);
  }
}

export function run(args: string[]) {
  const [verb = 'help', ...values] = args;
  if (verb === 'help') {
    help(values);
    return 0;
  }
  if (verb === 'verify') {
    count(values, 1);
    const result = verifyPackage(readInput(readDocument(values[0], 600_000)));
    output(result);
    return result.valid ? 0 : 2;
  }
  if (verb === 'apply') {
    count(values, 1);
    const entries = planImport(readDocument(values[0], 8_000_000));
    const store = localStore();
    try { importCommands(store, entries); }
    finally { store.close(); }
    return 0;
  }
  rule(['replay', 'compare', 'handoff', 'proof', 'manifest', 'transfers'].includes(verb),
    'unknown-command', '未知命令，请用 help 查询', 400);
  const store = localStore();
  try { output(queries(store, verb, values)); }
  finally { store.close(); }
  return 0;
}

function failure(error: unknown): Record<string, unknown> {
  if (error instanceof BatchError) return { line: error.line, ...failure(error.cause) };
  if (error instanceof DeskError) return { code: error.key, error: error.message };
  return { code: 'local-error', error: error instanceof Error ? error.message : String(error) };
}

export function main() {
  try { process.exitCode = run(process.argv.slice(2)); }
  catch (error) {
    console.error(JSON.stringify(failure(error)));
    process.exitCode = 1;
  }
}
