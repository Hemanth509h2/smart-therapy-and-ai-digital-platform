import { googleAccessToken, projectId } from '@/lib/core/google';
import { emulatorHostFor } from '@/lib/core/runtime';

// Firestore over its REST API instead of firebase-admin, whose gRPC transport
// doesn't run on Cloudflare Workers. It covers the part of the firebase-admin
// API this backend uses, with the same behavior:
//
//   db.collection('sessions').doc(id).get() / .set(data, { merge }) / .update() / .delete()
//   ref.collection('lobby').where('status', 'in', [...]).get()
//   db.batch() ... .commit()
//   db.runTransaction(async (tx) => { await tx.get(ref); tx.set(ref, data) })
//   db.recursiveDelete(ref)
//   FieldValue.serverTimestamp() / arrayUnion / arrayRemove / increment / delete
//   Timestamp (read back for timestamp fields, as firebase-admin does)
//
// set() keys are field names; update() keys are dotted field paths, as in
// firebase-admin. Honors FIRESTORE_EMULATOR_HOST (local tests).

// ── Values ───────────────────────────────────────────────────────────────────

export class Timestamp {
  // Same field names as firebase-admin's Timestamp, so JSON output matches.
  constructor(private readonly _seconds: number, private readonly _nanoseconds: number) {}

  static now() { return Timestamp.fromMillis(Date.now()); }
  static fromDate(date: Date) { return Timestamp.fromMillis(date.getTime()); }
  static fromMillis(ms: number) {
    const seconds = Math.floor(ms / 1000);
    return new Timestamp(seconds, Math.round((ms - seconds * 1000) * 1e6));
  }
  /** Parses an RFC 3339 timestamp, keeping nanoseconds. */
  static fromRfc3339(value: string) {
    const ms = Date.parse(value);
    const frac = /\.(\d+)/.exec(value)?.[1] ?? '';
    const nanos = frac ? Number(frac.padEnd(9, '0').slice(0, 9)) : 0;
    return new Timestamp(Math.floor(ms / 1000), nanos);
  }

  get seconds() { return this._seconds; }
  get nanoseconds() { return this._nanoseconds; }
  toDate() { return new Date(this.toMillis()); }
  toMillis() { return this._seconds * 1000 + Math.floor(this._nanoseconds / 1e6); }
  isEqual(other: Timestamp) { return other instanceof Timestamp && other._seconds === this._seconds && other._nanoseconds === this._nanoseconds; }
  valueOf() { return `${String(this._seconds + 1e12).padStart(12, '0')}.${String(this._nanoseconds).padStart(9, '0')}`; }
  toRfc3339() {
    const iso = new Date(this._seconds * 1000).toISOString().replace(/\.\d{3}Z$/, '');
    return `${iso}.${String(this._nanoseconds).padStart(9, '0')}Z`;
  }
}

class Sentinel {
  constructor(readonly kind: 'serverTimestamp' | 'delete' | 'arrayUnion' | 'arrayRemove' | 'increment', readonly values: unknown[] = []) {}
}

export const FieldValue = {
  serverTimestamp: () => new Sentinel('serverTimestamp'),
  delete: () => new Sentinel('delete'),
  arrayUnion: (...elements: unknown[]) => new Sentinel('arrayUnion', elements),
  arrayRemove: (...elements: unknown[]) => new Sentinel('arrayRemove', elements),
  increment: (n: number) => new Sentinel('increment', [n]),
};

type Value = Record<string, any>;
type Fields = Record<string, Value>;
export type DocumentData = Record<string, any>;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function encodeValue(v: unknown): Value {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isSafeInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === 'bigint') return { integerValue: v.toString() };
  if (typeof v === 'string') return { stringValue: v };
  if (v instanceof Date) return { timestampValue: Timestamp.fromDate(v).toRfc3339() };
  if (v instanceof Timestamp) return { timestampValue: v.toRfc3339() };
  if (v instanceof DocumentReference) return { referenceValue: v.name };
  if (v instanceof Uint8Array) return { bytesValue: Buffer.from(v).toString('base64') };
  if (v instanceof Sentinel) throw new Error(`FieldValue.${v.kind}() can't be used inside an array or as a query value`);
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  if (typeof v === 'object') {
    const fields: Fields = {};
    for (const [k, inner] of Object.entries(v as object)) if (inner !== undefined) fields[k] = encodeValue(inner);
    return { mapValue: { fields } };
  }
  throw new Error(`Can't store a ${typeof v} in Firestore`);
}

function decodeValue(v: Value): unknown {
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return Timestamp.fromRfc3339(v.timestampValue);
  if ('stringValue' in v) return v.stringValue;
  if ('bytesValue' in v) return Buffer.from(v.bytesValue, 'base64');
  if ('referenceValue' in v) return new DocumentReference(v.referenceValue.split('/documents/')[1]);
  if ('geoPointValue' in v) return { latitude: v.geoPointValue.latitude ?? 0, longitude: v.geoPointValue.longitude ?? 0 };
  if ('arrayValue' in v) return (v.arrayValue.values ?? []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields ?? {});
  return null;
}

function decodeFields(fields: Fields): DocumentData {
  const out: DocumentData = {};
  for (const [k, v] of Object.entries(fields)) out[k] = decodeValue(v);
  return out;
}

// Field path segments that aren't simple names are quoted with backticks.
function fieldPath(segments: string[]): string {
  return segments
    .map((s) => (/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(s) ? s : `\`${s.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``))
    .join('.');
}

function setAt(fields: Fields, segments: string[], value: Value) {
  let target = fields;
  for (const seg of segments.slice(0, -1)) {
    const existing = target[seg];
    if (!existing?.mapValue) target[seg] = { mapValue: { fields: {} } };
    target[seg].mapValue.fields ??= {};
    target = target[seg].mapValue.fields;
  }
  target[segments[segments.length - 1]] = value;
}

interface WriteParts {
  fields: Fields;
  /** Paths of the values written (for a merge's field mask). */
  leaves: string[][];
  /** Paths removed with FieldValue.delete(). */
  deletes: string[][];
  transforms: Value[];
}

function transformFor(path: string[], s: Sentinel): Value | null {
  const fp = fieldPath(path);
  switch (s.kind) {
    case 'serverTimestamp': return { fieldPath: fp, setToServerValue: 'REQUEST_TIME' };
    case 'arrayUnion': return { fieldPath: fp, appendMissingElements: { values: s.values.map(encodeValue) } };
    case 'arrayRemove': return { fieldPath: fp, removeAllFromArray: { values: s.values.map(encodeValue) } };
    case 'increment': return { fieldPath: fp, increment: encodeValue(s.values[0]) };
    default: return null;
  }
}

/** Splits set()-style data (keys are field names) into fields, transforms and deletes. */
function splitData(data: DocumentData, prefix: string[] = [], parts: WriteParts = { fields: {}, leaves: [], deletes: [], transforms: [] }, fields = parts.fields): WriteParts {
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const path = [...prefix, key];
    if (value instanceof Sentinel) {
      if (value.kind === 'delete') parts.deletes.push(path);
      else parts.transforms.push(transformFor(path, value)!);
    } else if (isPlainObject(value) && Object.keys(value).length > 0) {
      const inner: Fields = {};
      const before = parts.leaves.length;
      splitData(value, path, parts, inner);
      // A map holding only FieldValue sentinels is created by the transforms.
      if (Object.keys(inner).length || parts.leaves.length > before) fields[key] = { mapValue: { fields: inner } };
    } else {
      fields[key] = encodeValue(value);
      parts.leaves.push(path);
    }
  }
  return parts;
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

const GRPC_CODES: Record<string, number> = {
  CANCELLED: 1, UNKNOWN: 2, INVALID_ARGUMENT: 3, DEADLINE_EXCEEDED: 4, NOT_FOUND: 5, ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7, RESOURCE_EXHAUSTED: 8, FAILED_PRECONDITION: 9, ABORTED: 10, OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12, INTERNAL: 13, UNAVAILABLE: 14, DATA_LOSS: 15, UNAUTHENTICATED: 16,
};

function databaseName() {
  return `projects/${projectId()}/databases/(default)/documents`;
}

// A resource name in a URL: each segment percent-encoded, so ids such as
// 'client:abc' don't read as a ':method' suffix.
function resourceUrl(name: string, action?: string, query?: URLSearchParams) {
  return `${name.split('/').map(encodeURIComponent).join('/')}${action ? `:${action}` : ''}${query ? `?${query}` : ''}`;
}

async function request<T>(method: string, pathAndQuery: string, body?: unknown): Promise<T> {
  const emulator = emulatorHostFor('FIRESTORE_EMULATOR_HOST');
  const base = emulator ? `http://${emulator}/v1` : 'https://firestore.googleapis.com/v1';
  const token = emulator ? 'owner' : await googleAccessToken();
  const res = await fetch(`${base}/${pathAndQuery}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    const status = String(json?.error?.status ?? '');
    const err = new Error(`${GRPC_CODES[status] ?? 2} ${status || res.status}: ${json?.error?.message ?? 'Firestore request failed'}`);
    Object.assign(err, { code: GRPC_CODES[status] ?? 2, details: json?.error?.message, status: res.status });
    throw err;
  }
  return json as T;
}

async function commit(writes: Value[]) {
  if (!writes.length) return;
  await request('POST', resourceUrl(databaseName(), 'commit'), { writes });
}

// ── References and snapshots ─────────────────────────────────────────────────

export interface SetOptions { merge?: boolean }

export class DocumentSnapshot {
  constructor(readonly ref: DocumentReference, private readonly fields: Fields | null, readonly createTime?: Timestamp, readonly updateTime?: Timestamp) {}
  get id() { return this.ref.id; }
  get exists() { return this.fields !== null; }
  data(): DocumentData | undefined { return this.fields ? decodeFields(this.fields) : undefined; }
  /** A field by dotted path, e.g. snap.get('timestamps.updatedAt'). */
  get(path: string): any {
    let value: any = this.data();
    for (const seg of path.split('.')) value = value?.[seg];
    return value;
  }
}

function snapshotOf(ref: DocumentReference, doc: any) {
  return new DocumentSnapshot(
    ref,
    doc.fields ?? {},
    doc.createTime ? Timestamp.fromRfc3339(doc.createTime) : undefined,
    doc.updateTime ? Timestamp.fromRfc3339(doc.updateTime) : undefined,
  );
}

function setWrite(ref: DocumentReference, data: DocumentData, options?: SetOptions): Value {
  const parts = splitData(data);
  if (!options?.merge && parts.deletes.length) throw new Error('FieldValue.delete() needs set(..., { merge: true }) or update()');
  return {
    update: { name: ref.name, fields: parts.fields },
    ...(options?.merge ? { updateMask: { fieldPaths: [...parts.leaves, ...parts.deletes].map(fieldPath) } } : {}),
    ...(parts.transforms.length ? { updateTransforms: parts.transforms } : {}),
  };
}

function updateWrite(ref: DocumentReference, data: DocumentData): Value {
  const fields: Fields = {};
  const mask: string[] = [];
  const transforms: Value[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const segments = key.split('.');
    if (value instanceof Sentinel) {
      if (value.kind === 'delete') mask.push(fieldPath(segments));
      else transforms.push(transformFor(segments, value)!);
    } else if (isPlainObject(value)) {
      // update() replaces the map at this path (no deep merge).
      const inner = splitData(value, segments);
      transforms.push(...inner.transforms);
      setAt(fields, segments, { mapValue: { fields: inner.fields } });
      mask.push(fieldPath(segments));
    } else {
      setAt(fields, segments, encodeValue(value));
      mask.push(fieldPath(segments));
    }
  }
  return {
    update: { name: ref.name, fields },
    updateMask: { fieldPaths: mask },
    ...(transforms.length ? { updateTransforms: transforms } : {}),
    currentDocument: { exists: true },
  };
}

export class DocumentReference {
  /** path: 'sessions/abc' or 'liveSessions/abc/lobby/uid' */
  constructor(readonly path: string) {}
  get id() { return this.path.split('/').pop()!; }
  get name() { return `${databaseName()}/${this.path}`; }
  get parent() { return new CollectionReference(this.path.split('/').slice(0, -1).join('/')); }
  collection(id: string) { return new CollectionReference(`${this.path}/${id}`); }

  async get(): Promise<DocumentSnapshot> {
    try {
      return snapshotOf(this, await request('GET', resourceUrl(this.name)));
    } catch (e: any) {
      if (e?.code === 5) return new DocumentSnapshot(this, null);
      throw e;
    }
  }
  async set(data: DocumentData, options?: SetOptions) { await commit([setWrite(this, data, options)]); }
  async update(data: DocumentData) { await commit([updateWrite(this, data)]); }
  async delete() { await commit([{ delete: this.name }]); }
}

const OPS: Record<string, string> = {
  '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL', '==': 'EQUAL', '!=': 'NOT_EQUAL', '>': 'GREATER_THAN',
  '>=': 'GREATER_THAN_OR_EQUAL', 'array-contains': 'ARRAY_CONTAINS', in: 'IN', 'not-in': 'NOT_IN',
  'array-contains-any': 'ARRAY_CONTAINS_ANY',
};

export class QuerySnapshot {
  constructor(readonly docs: DocumentSnapshot[]) {}
  get size() { return this.docs.length; }
  get empty() { return this.docs.length === 0; }
  forEach(fn: (doc: DocumentSnapshot) => void) { this.docs.forEach(fn); }
}

export class Query {
  constructor(
    protected readonly collectionPath: string,
    private readonly filters: Value[] = [],
    private readonly orders: Value[] = [],
    private readonly max?: number,
  ) {}

  where(field: string, op: string, value: unknown): Query {
    const fp = { fieldPath: fieldPath(field.split('.')) };
    let filter: Value;
    if ((op === '==' || op === '!=') && (value === null || Number.isNaN(value))) {
      const kind = value === null ? 'NULL' : 'NAN';
      filter = { unaryFilter: { field: fp, op: op === '==' ? `IS_${kind}` : `IS_NOT_${kind}` } };
    } else {
      if (!OPS[op]) throw new Error(`Unsupported Firestore query operator: ${op}`);
      filter = { fieldFilter: { field: fp, op: OPS[op], value: encodeValue(value) } };
    }
    return new Query(this.collectionPath, [...this.filters, filter], this.orders, this.max);
  }

  orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): Query {
    const order = { field: { fieldPath: fieldPath(field.split('.')) }, direction: direction === 'desc' ? 'DESCENDING' : 'ASCENDING' };
    return new Query(this.collectionPath, this.filters, [...this.orders, order], this.max);
  }

  limit(n: number): Query {
    return new Query(this.collectionPath, this.filters, this.orders, n);
  }

  async get(): Promise<QuerySnapshot> {
    const segments = this.collectionPath.split('/');
    const collectionId = segments.pop()!;
    const parent = segments.length ? `${databaseName()}/${segments.join('/')}` : databaseName();
    const where = this.filters.length === 0
      ? undefined
      : this.filters.length === 1
        ? this.filters[0]
        : { compositeFilter: { op: 'AND', filters: this.filters } };
    const rows = await request<any[]>('POST', resourceUrl(parent, 'runQuery'), {
      structuredQuery: {
        from: [{ collectionId }],
        ...(where ? { where } : {}),
        ...(this.orders.length ? { orderBy: this.orders } : {}),
        ...(this.max !== undefined ? { limit: this.max } : {}),
      },
    });
    const docs = rows
      .filter((r) => r.document)
      .map((r) => snapshotOf(new DocumentReference(r.document.name.split('/documents/')[1]), r.document));
    return new QuerySnapshot(docs);
  }
}

export class CollectionReference extends Query {
  constructor(readonly path: string) { super(path); }
  get id() { return this.path.split('/').pop()!; }
  doc(id?: string) {
    return new DocumentReference(`${this.path}/${id ?? autoId()}`);
  }
  async add(data: DocumentData) {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

function autoId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

export class WriteBatch {
  private readonly writes: Value[] = [];
  set(ref: DocumentReference, data: DocumentData, options?: SetOptions) { this.writes.push(setWrite(ref, data, options)); return this; }
  update(ref: DocumentReference, data: DocumentData) { this.writes.push(updateWrite(ref, data)); return this; }
  delete(ref: DocumentReference) { this.writes.push({ delete: ref.name }); return this; }
  async commit() { await commit(this.writes); }
}

// ── Transactions ─────────────────────────────────────────────────────────────

/** Reads inside a transaction see one consistent state; writes are buffered and sent with the commit. */
export class Transaction {
  readonly writes: Value[] = [];
  constructor(private readonly id: string) {}
  async get(ref: DocumentReference): Promise<DocumentSnapshot> {
    // batchGet, as firebase-admin reads in a transaction (a GET with a
    // transaction parameter hangs on the emulator). One result per document:
    // { found: Document } or { missing: name }.
    const results = await request<{ found?: any; missing?: string }[]>(
      'POST',
      resourceUrl(databaseName(), 'batchGet'),
      { documents: [ref.name], transaction: this.id },
    );
    const found = results.find((r) => r.found)?.found;
    return found ? snapshotOf(ref, found) : new DocumentSnapshot(ref, null);
  }
  set(ref: DocumentReference, data: DocumentData, options?: SetOptions) { this.writes.push(setWrite(ref, data, options)); return this; }
  update(ref: DocumentReference, data: DocumentData) { this.writes.push(updateWrite(ref, data)); return this; }
  delete(ref: DocumentReference) { this.writes.push({ delete: ref.name }); return this; }
}

// Attempts in total, as firebase-admin's default (maxAttempts: 5).
const TRANSACTION_ATTEMPTS = 5;

// ── Recursive delete ─────────────────────────────────────────────────────────

async function subcollections(docName: string): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = await request<{ collectionIds?: string[]; nextPageToken?: string }>('POST', resourceUrl(docName, 'listCollectionIds'), { pageSize: 100, ...(pageToken ? { pageToken } : {}) });
    ids.push(...(page.collectionIds ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return ids;
}

async function documentNames(collectionName: string): Promise<string[]> {
  const names: string[] = [];
  let pageToken = '';
  do {
    // showMissing lists documents that only exist as parents of subcollections.
    const query = new URLSearchParams({ pageSize: '300', showMissing: 'true' });
    if (pageToken) query.set('pageToken', pageToken);
    const page = await request<{ documents?: { name: string }[]; nextPageToken?: string }>('GET', resourceUrl(collectionName, undefined, query));
    names.push(...(page.documents ?? []).map((d) => d.name));
    pageToken = page.nextPageToken ?? '';
  } while (pageToken);
  return names;
}

// Subcollections whose documents never have subcollections of their own
// (see firestore.rules: sessions/{id}/rawSessionLog and private,
// liveSessions/{id}/lobby). Their documents are deleted without asking
// Firestore for subcollections below each one: a session diary has hundreds
// of entries, and one listCollectionIds call per entry was the slow part.
const LEAF_COLLECTIONS = new Set(['rawSessionLog', 'private', 'lobby']);
const DELETE_CONCURRENCY = 4;

/** Runs `fn` over `items`, at most `limit` at a time. */
export async function eachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function collectTree(docName: string, out: string[]) {
  let ids: string[];
  try {
    ids = await subcollections(docName);
  } catch (e: any) {
    // The Firestore emulator (and possibly the API) can't list subcollections
    // of a document whose id has a ':' (patients/client:<uuid>). Such
    // documents have no subcollections here (see firestore.rules), so delete
    // the document itself rather than failing the whole delete.
    if (e?.code !== 3 || !docName.split('/').pop()!.includes(':')) throw e;
    console.warn(`[firestore] could not list subcollections of ${docName.split('/documents/')[1]}; deleting the document only`);
    ids = [];
  }
  await Promise.all(ids.map(async (id) => {
    const children = await documentNames(`${docName}/${id}`);
    if (LEAF_COLLECTIONS.has(id)) out.push(...children);
    else await eachLimit(children, DELETE_CONCURRENCY, (child) => collectTree(child, out));
  }));
  out.push(docName);
}

// ── Database ─────────────────────────────────────────────────────────────────

export class Firestore {
  collection(path: string) { return new CollectionReference(path); }
  doc(path: string) { return new DocumentReference(path); }
  batch() { return new WriteBatch(); }

  /**
   * Runs `fn` in a read-write transaction and commits its writes. When another
   * writer touched what it read, Firestore aborts the commit (ABORTED) and
   * `fn` runs again, as in firebase-admin. `fn` may therefore run more than
   * once: it must not have side effects other than through `tx`.
   */
  async runTransaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    const name = databaseName();
    let retryOf: string | undefined;
    for (let attempt = 1; ; attempt++) {
      const { transaction } = await request<{ transaction: string }>(
        'POST',
        resourceUrl(name, 'beginTransaction'),
        retryOf ? { options: { readWrite: { retryTransaction: retryOf } } } : {},
      );
      const tx = new Transaction(transaction);
      let result: T;
      try {
        result = await fn(tx);
      } catch (e) {
        // Release the transaction's locks; the error is what the caller sees.
        await request('POST', resourceUrl(name, 'rollback'), { transaction }).catch(() => {});
        throw e;
      }
      try {
        await request('POST', resourceUrl(name, 'commit'), { writes: tx.writes, transaction });
        return result;
      } catch (e: any) {
        if (e?.code !== 10 || attempt >= TRANSACTION_ATTEMPTS) throw e;
        retryOf = transaction;
      }
    }
  }

  /** Deletes a document (or every document of a collection) with all its subcollections. */
  async recursiveDelete(ref: DocumentReference | CollectionReference) {
    await this.deleteNames(await this.treeNames(ref));
  }

  /** Full names of a document (or a collection's documents) and everything
   *  below it, for deleteNames. Lets a caller gather several trees and delete
   *  them in shared commits. */
  async treeNames(ref: DocumentReference | CollectionReference): Promise<string[]> {
    const names: string[] = [];
    if (ref instanceof DocumentReference) {
      await collectTree(ref.name, names);
    } else {
      await eachLimit(await documentNames(`${databaseName()}/${ref.path}`), DELETE_CONCURRENCY, (child) => collectTree(child, names));
    }
    return names;
  }

  /** Deletes documents by full name; missing ones are fine. No subcollections. */
  async deleteNames(names: string[]) {
    // A commit holds at most 500 writes.
    const chunks: string[][] = [];
    for (let i = 0; i < names.length; i += 500) chunks.push(names.slice(i, i + 500));
    await eachLimit(chunks, DELETE_CONCURRENCY, (chunk) => commit(chunk.map((name) => ({ delete: name }))));
  }
}

const db = new Firestore();

export function firestore(): Firestore {
  return db;
}
