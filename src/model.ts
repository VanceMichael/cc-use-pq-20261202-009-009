import type { Concern } from './incidents.js';

export type Role = 'author' | 'reviewer' | 'editor' | 'library';
export type Category = 'novel' | 'short';
export type Language = 'zh' | 'en' | 'es';
export type Use = 'reading-room' | 'public-catalog';

export interface Actor {
  id: string;
  role: Role;
  affiliation: string;
  languages: Language[];
  categories: Category[];
  load: number;
}

export interface Policy {
  id: string;
  intakeUntil: number;
  reviewUntil: number;
  decisionUntil: number;
  panelSize: number;
  minimumScores: number;
  qualifyingScore: number;
  criteria: Criterion[];
  slots: Record<Category, number>;
  demand: Requirement[];
  actors: Actor[];
}

export interface Criterion {
  id: string;
  weight: number;
}

export interface Requirement {
  language: Language;
  use: Use;
  region: string;
  starts: number;
  ends: number;
}

export interface Contestant {
  id: string;
  version: number;
  owner: string;
  authors: string[];
  title: string;
  anonymousText: string;
  language: Language;
  category: Category;
  exclusions: string[];
  submittedAt: number;
  withdrawnAt?: number;
}

export interface Assignment {
  alias: string;
  work: string;
  version: number;
  reviewer: string;
  assignedAt: number;
  due: number;
  ended?: number;
  terminal?: 'scored' | 'recused' | 'replaced' | 'withdrawn';
}

export interface Ballot {
  alias: string;
  panel: string;
  work: string;
  version: number;
  reviewer: string;
  scores: Record<string, number>;
  note: string;
  at: number;
}

export interface Panel {
  id: string;
  work: string;
  version: number;
  assignments: Assignment[];
  createdAt: number;
  recused: string[];
}

export interface Ranked {
  work: string;
  version: number;
  category: Category;
  complete: number;
  score: number | null;
  rubric: Record<string, number>;
  result: 'selected' | 'reserve' | 'below-threshold' | 'incomplete' | 'withdrawn' | 'ineligible';
  order: number | null;
}

export interface Decision {
  id: string;
  at: number;
  rows: Ranked[];
  digest: string;
}

export interface Grant extends Requirement {
  id: string;
  work: string;
  version: number;
  author: string;
  at: number;
  withdrawnAt?: number;
}

export interface Deposit {
  id: string;
  decision: string;
  work: string;
  version: number;
  storage: string;
  checksum: string;
  grantIds: string[];
  status: 'offered' | 'accepted' | 'blocked' | 'recalled' | 'transferred';
  offeredAt: number;
  acceptedAt?: number;
  changedAt: number;
  reason?: string;
  /** 该入藏记录因哪笔移交办理而被新馆的同范围记录接替 */
  transfer?: string;
  /** 移交接收时新生成的保管记录所对应的原签收记录 */
  originDeposit?: string;
  /** 移交配对成功后接替本记录的新馆入藏编号 */
  supersededBy?: string;
}

export type TransferStatus = 'in-transit' | 'received' | 'returned' | 'reclaimed';
export type TransferIssue = 'missing' | 'mismatch' | 'other';

/** 移交单指定的一份材料及其原签收摘要 */
export interface TransferMaterial {
  deposit: string;
  decision: string;
  work: string;
  version: number;
  checksum: string;
  acceptedAt: number;
  receiptDigest: string;
  grantIds: string[];
}

export interface TransferReceipt {
  digest: string;
  [key: string]: unknown;
}

export interface Transfer {
  id: string;
  /** 原馆：凭当前有效签收记录声明交出的馆 */
  source: string;
  /** 目标馆：核对材料与原签收摘要后决定接收或退回的馆 */
  target: string;
  status: TransferStatus;
  material: TransferMaterial;
  /** 目标馆实际接手用途与地区；缺省表示按规程全部需求范围复核 */
  scope: Requirement | null;
  note?: string;
  issue?: TransferIssue;
  reason?: string;
  observedChecksum?: string;
  createdAt: number;
  changedAt: number;
  receivedAt?: number;
  returnedAt?: number;
  reclaimedAt?: number;
  /** 收回时原馆是否仍具备合法开放条件（回收本身不恢复开放） */
  canOpenAtReclaim?: boolean;
  /** 配对成功后在目标馆生成的当前保管入藏记录 */
  targetDepositId?: string;
  receipts: {
    received?: TransferReceipt;
    returned?: TransferReceipt;
    reclaimed?: TransferReceipt;
  };
}

export interface Announcement {
  id: string;
  decision: string;
  at: number;
  selected: { work: string; version: number; title: string; category: Category }[];
  digest: string;
}

export interface Event {
  number: number;
  at: number;
  actor: string;
  type: string;
  work?: string;
  data?: unknown;
}

export interface InboxItem {
  number: number;
  to: string;
  at: number;
  type: string;
  ref: string;
  readAt?: number;
}

export interface Desk {
  policy: Policy;
  revision: number;
  now: number;
  serial: number;
  works: Contestant[];
  concerns: Concern[];
  panels: Panel[];
  ballots: Ballot[];
  grants: Grant[];
  decisions: Decision[];
  deposits: Deposit[];
  transfers: Transfer[];
  announcements: Announcement[];
  events: Event[];
  inbox: InboxItem[];
}

export const roles: Role[] = ['author', 'reviewer', 'editor', 'library'];
export const categories: Category[] = ['novel', 'short'];
export const languages: Language[] = ['zh', 'en', 'es'];
export const uses: Use[] = ['reading-room', 'public-catalog'];
export const timeLimit = 1_000_000_000;

export class DeskError extends Error {
  constructor(public readonly key: string, explanation: string, public readonly status = 422) {
    super(explanation);
    this.name = 'DeskError';
  }
}

export function rule(condition: unknown, key: string, explanation: string, status = 422): asserts condition {
  if (!condition) throw new DeskError(key, explanation, status);
}

export function sorted(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }

export function startDesk(policy: Policy): Desk {
  return {
    policy, revision: 0, now: 0, serial: 0,
    works: [], concerns: [], panels: [], ballots: [], grants: [], decisions: [], deposits: [],
    transfers: [], announcements: [], events: [], inbox: [],
  };
}

export function actor(state: Desk, id: string, role?: Role) {
  const row = state.policy.actors.find(item => item.id === id);
  rule(row && (!role || row.role === role), 'not-authorized', '身份或职责不允许此操作', 403);
  return row;
}

export function version(state: Desk, id: string, revision: number) {
  const row = state.works.find(item => item.id === id && item.version === revision);
  rule(row, 'missing-work', '找不到此稿件版本', 404);
  return row;
}

export function latest(state: Desk, id: string) {
  return state.works.findLast(item => item.id === id);
}

export function panelFor(state: Desk, work: Contestant) {
  return state.panels.find(item => item.work === work.id && item.version === work.version);
}

export function event(state: Desk, by: string, type: string, data?: unknown, work?: string) {
  state.events.push({
    number: state.events.length + 1, at: state.now, actor: by, type, work, data,
  });
}

export function notify(state: Desk, to: string, type: string, ref: string) {
  state.inbox.push({ number: state.inbox.length + 1,to,at: state.now,type,ref });
}

export function award(state: Desk, id: string) {
  const value = state.decisions.find(row => row.id === id);
  rule(value, 'missing-decision', '找不到该评选决议', 404);
  return value;
}
