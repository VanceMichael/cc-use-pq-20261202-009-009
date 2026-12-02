import { actor, rule, timeLimit } from './model.js';
import type { Desk } from './model.js';
import { id, integer, object, restrict } from './input.js';
import type { Inputs } from './input.js';
import { submit, withdraw } from './intake.js';
import { cast, fillPanel, recuse } from './panels.js';
import { announce, freeze } from './awards.js';
import { registerGrant, revokeGrant } from './rights.js';
import { accept, offer } from './deposits.js';

import { raiseConcern, concludeConcern } from './incidents.js';
import { applyAllocation } from './allocation.js';
import { acknowledgeRecall } from './transfer.js';

export interface Command {
  action: string;
  actor: string;
  key: string;
  at: number;
  data: Inputs;
}

export function command(raw: unknown): Command {
  const input = object(raw, 'command');
  restrict(input, ['action', 'actor', 'key', 'at', 'data'], 'command');
  return {
    action: id(input.action, 'action'), actor: id(input.actor, 'actor'),
    key: id(input.key, 'key'), at: integer(input.at, 'at', 0, timeLimit),
    data: object(input.data, 'data'),
  };
}

function readInbox(state: Desk, by: string, data: Inputs) {
  restrict(data, ['number'], 'read');
  const inbox = state.inbox[integer(data.number, 'number', 1, Number.MAX_SAFE_INTEGER) - 1];
  rule(inbox?.to === by, 'missing-notice', '找不到该通知', 404);
  inbox.readAt ??= state.now;
  return inbox;
}

type Handler = (state: Desk, actor: string, data: Inputs, secret: string) => unknown;
const actions: Record<string, Handler> = {
  submit, withdraw, fillPanel, cast, recuse, freeze, announce,
  registerGrant, revokeGrant, offer, accept, acknowledgeRecall, applyAllocation, raiseConcern, concludeConcern, acknowledge: readInbox,
  tick(state, by, data) {
    actor(state, by, 'editor');
    restrict(data, [], 'tick');
    return { at: state.now };
  },
};

export function execute(state: Desk, input: Command, secret: string) {
  actor(state, input.actor);
  rule(input.at >= state.now, 'clock-regression', '操作时间早于工作台最后一笔办理', 409);
  rule(Object.hasOwn(actions, input.action), 'unknown-action', '未知操作', 400);
  state.now = input.at;
  const result = actions[input.action](state, input.actor, input.data, secret);
  state.revision++;
  return { revision: state.revision, at: state.now, action: input.action, result };
}
