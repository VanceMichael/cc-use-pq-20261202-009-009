import { categories, languages, roles, rule, sorted, timeLimit, uses } from './model.js';
import type { Actor, Policy, Requirement } from './model.js';

export type Inputs = Record<string, unknown>;

export function object(raw: unknown, context: string): Inputs {
  rule(raw !== null && typeof raw === 'object' && !Array.isArray(raw),
    'invalid-object', context + ' 应为对象', 400);
  return raw as Inputs;
}

export function restrict(data: Inputs, allowed: string[], context: string) {
  const unexpected = Object.keys(data).find(key => !allowed.includes(key));
  rule(unexpected === undefined, 'unknown-input', context + ' 含未知字段 ' + unexpected, 400);
}

export function string(raw: unknown, label: string, maximum = 200) {
  rule(typeof raw === 'string' && raw.trim().length > 0 && raw.length <= maximum &&
    raw.isWellFormed() && !raw.includes('\0'), 'invalid-text', label + ' 无效', 400);
  return raw.trim();
}

export function id(raw: unknown, label: string) {
  const value = string(raw, label, 60);
  rule(/^[A-Za-z][A-Za-z0-9_-]*$/.test(value), 'invalid-id', label + ' 编号格式无效', 400);
  return value;
}

export function integer(raw: unknown, label: string, from = 0, to = timeLimit): number {
  rule(typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= from && raw <= to,
    'invalid-integer', label + ' 超出整数范围', 400);
  return raw;
}

export function enumeration<T extends string>(raw: unknown, values: readonly T[], label: string) {
  rule(typeof raw === 'string' && (values as readonly string[]).includes(raw),
    'invalid-choice', label + ' 不在可用值内', 400);
  return raw as T;
}

export function list<T>(raw: unknown, label: string, from: number, to: number,
  read: (entry: unknown, path: string) => T) {
  rule(Array.isArray(raw) && raw.length >= from && raw.length <= to,
    'invalid-list', label + ' 长度无效', 400);
  return raw.map((r, i) => read(r, label + '[' + i + ']'));
}

export function unique<T>(items: T[], label: string, ref: (item: T) => string) {
  const seen = new Set<string>();
  for (const item of items) {
    const key = ref(item);
    rule(!seen.has(key), 'duplicate-entry', '重复的 ' + label + ' ' + key, 400);
    seen.add(key);
  }
  return items.sort((a, b) => sorted(ref(a), ref(b)));
}

export function ids(raw: unknown, label: string, from: number, to: number) {
  return unique(list(raw, label, from, to, id), label, value => value);
}

export function checksum(raw: unknown, label: string) {
  const value = string(raw, label, 64);
  rule(/^[a-f0-9]{64}$/.test(value), 'invalid-checksum', '须用 64 位十六进制摘要', 400);
  return value;
}

export function requirement(data: Inputs): Requirement {
  const starts = integer(data.starts, 'starts', 0, timeLimit - 1);
  return {
    language: enumeration(data.language, languages, 'language'),
    use: enumeration(data.use, uses, 'use'),
    region: id(data.region, 'region'),
    starts,
    ends: integer(data.ends, 'ends', starts + 1),
  };
}

function actor(raw: unknown, label: string): Actor {
  const data = object(raw, label);
  restrict(data, ['id', 'role', 'affiliation', 'languages', 'categories', 'load'], label);
  return {
    id: id(data.id, label + '.id'),
    role: enumeration(data.role, roles, label + '.role'),
    affiliation: id(data.affiliation, label + '.affiliation'),
    languages: unique(list(data.languages, label + '.languages', 0, 3,
      (value, path) => enumeration(value, languages, path)), '语言', value => value),
    categories: unique(list(data.categories, label + '.categories', 0, 2,
      (value, path) => enumeration(value, categories, path)), '体裁', value => value),
    load: integer(data.load, label + '.load', 0, 30),
  };
}

export function policy(raw: unknown): Policy {
  const input = object(raw, 'policy');
  restrict(input, ['id', 'intakeUntil', 'reviewUntil', 'decisionUntil', 'panelSize',
    'minimumScores', 'qualifyingScore', 'criteria', 'slots', 'demand', 'actors'], 'policy');
  const intakeUntil = integer(input.intakeUntil, 'intakeUntil', 1, timeLimit - 2);
  const reviewUntil = integer(input.reviewUntil, 'reviewUntil', intakeUntil + 1, timeLimit - 1);
  const decisionUntil = integer(input.decisionUntil, 'decisionUntil', reviewUntil + 1);
  const panelSize = integer(input.panelSize, 'panelSize', 1, 8);
  const minimumScores = integer(input.minimumScores, 'minimumScores', 1, panelSize);
  const criteria = unique(list(input.criteria, 'criteria', 1, 12, (row, path) => {
    const value = object(row, path);
    restrict(value, ['id', 'weight'], path);
    return { id: id(value.id, path + '.id'), weight: integer(value.weight, path + '.weight', 1, 100) };
  }), '评分项', value => value.id);
  rule(criteria.reduce((sum, criterion) => sum + criterion.weight, 0) === 100,
    'invalid-weights', '评分权重合计须为 100', 400);
  const quota = object(input.slots, 'slots');
  restrict(quota, categories, 'slots');
  const slots = { novel: integer(quota.novel, 'slots.novel', 0, 100),
    short: integer(quota.short, 'slots.short', 0, 100) };
  const demand = unique(list(input.demand, 'demand', 1, 40, (row, path) => {
    const value = object(row, path);
    restrict(value, ['language', 'use', 'region', 'starts', 'ends'], path);
    return requirement(value);
  }), '馆藏用途', value => [value.language, value.use, value.region, value.starts, value.ends].join('/'));
  const actors = unique(list(input.actors, 'actors', 4, 150, actor), '账号', value => value.id);
  for (const role of roles) {
    rule(actors.some(value => value.role === role), 'missing-role', '缺少 ' + role + ' 角色', 400);
  }
  return {
    id: id(input.id, 'policy.id'), intakeUntil, reviewUntil, decisionUntil,panelSize,minimumScores,
    qualifyingScore: integer(input.qualifyingScore, 'qualifyingScore', 0, 100),
    criteria,slots,demand,actors,
  };
}

export function readInput(raw: string) {
  try { return JSON.parse(raw) as unknown; }
  catch { rule(false, 'invalid-json', '无法读取请求 JSON', 400); }
}
