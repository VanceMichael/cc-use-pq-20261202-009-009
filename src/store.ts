import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Desk, Policy } from './model.js';
import { rule, startDesk } from './model.js';
import { policy } from './input.js';
import { fingerprint } from './digest.js';
import { actor } from './model.js';
import { difference,reconstruct } from './replay.js';
import type { JournalRow } from './replay.js';
import { command, execute } from './command.js';

interface DatabaseRow {
  payload: string;
  hash: string;
  revision: number;
}

interface ReceiptRow {
  input: string;
  body: string;
  hash: string;
}

const tables = `
CREATE TABLE IF NOT EXISTS installation (
   id INTEGER PRIMARY KEY CHECK(id=1),
   policy TEXT NOT NULL,
   alias_secret TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS state (
   id INTEGER PRIMARY KEY CHECK(id=1),
   revision INTEGER NOT NULL,
   payload TEXT NOT NULL,
   hash TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS receipts (
   actor TEXT NOT NULL,
   key TEXT NOT NULL,
   revision INTEGER NOT NULL UNIQUE,
   input TEXT NOT NULL,
   request TEXT NOT NULL,
   body TEXT NOT NULL,
   hash TEXT NOT NULL,
   PRIMARY KEY(actor,key)
) WITHOUT ROWID, STRICT;
`;

function unpack<T>(raw: string, hash: string) {
  let data: T;
  try { data = JSON.parse(raw) as T; }
  catch { rule(false, 'integrity-error', '归档 JSON 已损坏', 500); }
  rule(fingerprint(data) === hash, 'integrity-error', '归档指纹已损坏', 500);
  return data;
}

function pack(value: unknown) {
  const raw = JSON.stringify(value);
  rule(Buffer.byteLength(raw) <= 20_000_000, 'desk-capacity', '本次工作台已达容量限制', 413);
  return { raw, hash: fingerprint(value) };
}

export class Store {
  private db: DatabaseSync;
  private secret: string;
  readonly policy: Policy;

  constructor(file: string, definition: unknown) {
    this.policy = policy(definition);
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000');
      this.secret = this.write(() => this.setup());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private setup() {
    const schema = this.db.prepare('PRAGMA user_version').get()?.user_version;
    rule(schema === 0 || schema === 1, 'unsupported-schema', '无法读取此台账结构', 500);
    this.db.exec(tables);
    const current = this.db.prepare('SELECT policy,alias_secret FROM installation WHERE id=1').get();
    const hash = fingerprint(this.policy);
    if (current) {
      rule(current.policy === hash, 'policy-conflict', '已有台账的活动规程不同', 409);
      const snapshot = this.snapshot();
      rule(fingerprint(snapshot.policy) === hash &&
        typeof current.alias_secret === 'string' && /^[a-f0-9]{64}$/.test(current.alias_secret),
        'integrity-error', '台账活动或匿名身份材料无法核对', 500);
      return current.alias_secret;
    }
    const secret = randomBytes(32).toString('hex');
    const state = pack(startDesk(this.policy));
    this.db.prepare('INSERT INTO installation VALUES(1,?,?)').run(hash, secret);
    this.db.prepare('INSERT INTO state VALUES(1,0,?,?)').run(state.raw, state.hash);
    this.db.exec('PRAGMA user_version=1');
    return secret;
  }

  private write<T>(operation: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  snapshot() {
    const raw = this.db.prepare('SELECT revision,payload,hash FROM state WHERE id=1').get();
    rule(raw, 'missing-state', '缺少台账数据', 500);
    const row = raw as unknown as DatabaseRow;
    const data = unpack<Desk>(row.payload, row.hash);
    rule(data.revision === row.revision, 'integrity-error', '台账版本不一致', 500);
    return data;
  }

  dispatch(raw: unknown) {
    const request = command(raw);
    const input = fingerprint(request);
    return this.write(() => {
      const previous = this.db.prepare('SELECT input,body,hash FROM receipts WHERE actor=? AND key=?')
        .get(request.actor, request.key) as unknown as ReceiptRow | undefined;
      if (previous) {
        rule(previous.input === input, 'key-conflict', '同一操作编号的内容已变', 409);
        return { replay: true, receipt: unpack<ReturnType<typeof execute>>(previous.body, previous.hash) };
      }
      const state = this.snapshot();
      const receipt = execute(state, request, this.secret);
      const packed = pack(state);
      const response = pack(receipt);
      const written = this.db.prepare('UPDATE state SET revision=?,payload=?,hash=? WHERE id=1 AND revision=?')
        .run(state.revision, packed.raw, packed.hash, state.revision - 1);
      rule(written.changes === 1, 'write-conflict', '台账刚由另一项操作更新', 409);
      this.db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?,?)')
        .run(request.actor, request.key, state.revision, input, JSON.stringify(request), response.raw, response.hash);
      return { replay: false, receipt };
    });
  }

  private reconstruct(target:number) {
    const rows=this.db.prepare('SELECT revision,actor,key,input,request,body,hash FROM receipts WHERE revision<=? ORDER BY revision')
      .iterate(target) as unknown as Iterable<JournalRow>;
    return reconstruct(this.policy,this.secret,rows,target);
  }

  replay(by:string,target:number) {
    const current=this.snapshot();
    actor(current,by,'editor');
    rule(target<=current.revision,'missing-revision','操作版本尚未登记',404);
    const data=this.reconstruct(target);
    if(target===current.revision) {
      rule(data.digest===fingerprint(current),'integrity-error','最新重放与当前台账不一致',500);
    }
    return {revision:target,digest:data.digest,at:data.state.now,
      operations:target,works:data.state.works.length,deposits:data.state.deposits.length,
      decisions:data.state.decisions.map(row=>({id:row.id,digest:row.digest}))};
  }

  compare(by:string,before:number,after:number) {
    const current=this.snapshot();
    actor(current,by,'editor');
    rule(before<=after&&after<=current.revision,'invalid-comparison','须选择有效的递增版本',400);
    return difference(this.reconstruct(before),this.reconstruct(after));
  }

  close() { this.db.close(); }
}
