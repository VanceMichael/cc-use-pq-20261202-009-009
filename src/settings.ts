import { readFileSync, statSync } from 'node:fs';
import { readInput } from './input.js';
import { rule } from './model.js';
import { samplePolicy } from './sample.js';

export function readDocument(file: string, max: number) {
  const stat = statSync(file);
  rule(stat.isFile() && stat.size <= max, 'invalid-file', '文件大小或类型无效', 400);
  const body = readFileSync(file);
  rule(body.length <= max, 'invalid-file', '文件超出大小限制', 400);
  return new TextDecoder('utf-8', { fatal: true }).decode(body);
}

export function installation() {
  const definition = process.env.PRIZE_POLICY;
  const policy = definition ? readInput(readDocument(definition, 450_000)) : samplePolicy;
  return { policy, file: process.env.PRIZE_DB ?? ':memory:' };
}
