import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection, Document } from '@hocuspocus/server';
import { CollaborationRuntime } from '../dist/src/runtime.js';
import { PhpFailure } from '../dist/src/php-client.js';

const documentName = 'test:multi-tenant:1:3';
const binding = { instance_id: 'test', edition: 'multi-tenant', tenant_id: 1, document_id: 3,
  owner: { module_key: 'content', object_type: 'story', object_id: '7', slot: 'body' } };
const room_key = 'a'.repeat(64);
const holder_key = 'holder';
function fixture() {
  const auth = { protocol: 2, binding, document_id: 3, room_key, holder_key, lease_epoch: 1,
    connection_key: 'b'.repeat(64), authorization_revision: 'c'.repeat(64),
    member_id: 1, nickname: 'test', mode: 'read', lease_expires_at: Date.now() + 60000 };
  const php = { config: { instanceId: 'test' }, holderKey: holder_key, call: async () => auth };
  const runtime = new CollaborationRuntime(php, '127.0.0.1', 1234);
  const hooks = runtime.server.hocuspocus.configuration;
  const admit = () => hooks.onAuthenticate({ token: 'test', documentName, connectionConfig: {} });
  const expired = () => new PhpFailure('RECOVERY_REQUIRED', 409, {
    error_code: 'RECOVERY_REQUIRED', binding, room_key, lease_epoch: 1 });
  return { auth, php, runtime, hooks, admit, expired };
}

async function renewalFixture(t, { phase = 0, load = 0 } = {}) {
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  // A single large mock tick would run all scans at the end of the jump.
  function advance(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) clock.tick(Math.min(end - Date.now(), 1000 - Date.now() % 1000));
  }
  const { auth, php, runtime, hooks, admit } = fixture();
  runtime.startMaintenance();
  advance(phase);
  auth.lease_expires_at = Date.now() + 15000;
  const context = await admit();
  const state = runtime.beginRoomLoad(documentName, auth);
  advance(load);
  const document = new Document(documentName);
  state.document = document;
  const connection = new Connection({ readyState: 1, send() {} }, new Request('http://internal.invalid/'),
    document, 'test', context, true);
  t.after(() => { connection.close(); document.destroy(); });
  const checks = [];
  php.call = (op, input) => {
    assert.equal(op, 'check');
    assert.deepEqual(input, { connection_key: auth.connection_key, mode: 'read' });
    const check = Promise.withResolvers();
    checks.push(check);
    return check.promise;
  };
  const connect = () => hooks.connected({ documentName, connection, context });
  return { advance, runtime, context, connection, checks, connect };
}

for (const phase of [0, 500]) {
  test(`two 7001ms renewals stay within the old lease at scan phase ${phase}ms`, async t => {
    const { advance, runtime, context, checks, connect } = await renewalFixture(t, { phase });
    await connect();
    for (let round = 0; round < 2; round++) {
      assert.equal(context.nextRenewal - Date.now(), round === 0 ? 6000 : 3500);
      const scan = round === 0 ? Math.ceil(context.nextRenewal / 1000) * 1000 : context.nextRenewal;
      advance(scan - Date.now() - 1);
      assert.equal(checks.length, 0);
      advance(1);
      assert.equal(checks.length, 1);
      advance(7001);
      assert.equal(checks.length, 1);
      assert.ok(Date.now() < context.auth.lease_expires_at);
      const renewed = { ...context.auth, lease_expires_at: Date.now() + 15000 };
      checks.shift().resolve(renewed);
      await Promise.all(runtime.actions);
      assert.equal(context.auth, renewed);
    }
  });
}

test('a slow check only advances the next plan, never delaying a short lease', async t => {
  const { advance, runtime, context, checks, connect } = await renewalFixture(t);
  await connect();
  for (const [duration, left, delay] of [
    [2999, 14000, 5600],
    [3000, 14357, 3500],
    [1250, 14000, 5600],
    [3541, 12000, 3500],
    [3168, 6000, 2400],
    [3000, 18000, 4200],
  ]) {
    advance(Math.ceil(context.nextRenewal / 1000) * 1000 - Date.now() + duration);
    assert.equal(checks.length, 1);
    checks.shift().resolve({ ...context.auth, lease_expires_at: Date.now() + left });
    await Promise.all(runtime.actions);
    assert.equal(context.nextRenewal - Date.now(), delay, String(duration));
  }
});

test('expiry before the next scan still rejects a fresh response', async t => {
  const { advance, runtime, context, connection, checks, connect } = await renewalFixture(t, { phase: 500 });
  const original = context.auth;
  await connect();
  advance(15000);
  assert.ok(connection.document.hasConnection(connection));
  checks[0].resolve({ ...original, lease_expires_at: Date.now() + 14000 });
  await Promise.all(runtime.actions);
  assert.equal(context.auth, original);
  assert.equal(connection.document.hasConnection(connection), false);
});

test('slow registration renews immediately once and expiry discards a late success', async t => {
  const { advance, runtime, context, connection, checks, connect } = await renewalFixture(t, { load: 8250 });
  const original = context.auth;
  const roster = t.mock.method(runtime, 'roster');
  await connect();
  assert.equal(roster.mock.callCount(), 1);
  assert.equal(checks.length, 1);
  assert.throws(() => runtime.assertConnection(connection, true), /DOCUMENT_READONLY/);
  advance(6750);
  assert.equal(checks.length, 1);
  assert.equal(connection.document.hasConnection(connection), false);
  checks[0].resolve({ ...original, lease_expires_at: Date.now() + 15000 });
  await Promise.all(runtime.actions);
  assert.equal(context.auth, original);
});

for (const boundary of ['expiry', 'shutdown']) {
  test(`no join roster or renewal on ${boundary} just after admission`, async t => {
    const { runtime, context, connection, checks, connect } = await renewalFixture(t, { load: 14999 });
    const roster = t.mock.method(runtime, 'roster');
    const admit = runtime.assertConnection.bind(runtime);
    runtime.assertConnection = (...args) => {
      const state = admit(...args);
      if (boundary === 'expiry') t.mock.timers.setTime(context.auth.lease_expires_at);
      else runtime.stopping = true;
      return state;
    };
    await connect();
    assert.equal(connection.document.hasConnection(connection), boundary === 'shutdown');
    assert.equal(checks.length, 0);
    assert.equal(roster.mock.callCount(), 0);
  });
}

test('a denied check closes the connection at registration', async t => {
  const { runtime, connection, checks, connect } = await renewalFixture(t, { load: 6000 });
  await connect();
  checks[0].reject(new PhpFailure('ACCESS_DENIED', 403));
  await Promise.all(runtime.actions);
  assert.equal(connection.document.hasConnection(connection), false);
});

test('revocation during load prevents even an overdue check', async t => {
  const { runtime, context, checks, connect } = await renewalFixture(t, { load: 8000 });
  runtime.invalidatedGrants.set(runtime.invalidationTuple(1, context.auth), Date.now());
  await assert.rejects(connect(), /CONNECTION_ACCESS_INVALIDATED/);
  assert.equal(checks.length, 0);
});

test('a lost authentication reply leaves the room recoverable without an unload', async () => {
  const { auth, php, runtime, admit, expired } = fixture();
  await admit(); // Transport closes before the SDK calls createDocument.
  const calls = [];
  php.call = async (op, input) => {
    calls.push(op);
    if (calls.length === 1) throw expired();
    if (op === 'recovery') return { protocol: 2, binding, room_key, holder_key, lease_epoch: 2,
      request_id: input.request_id, baseline: { document_id: 3, lease_epoch: 2, status: 'active',
        state_seq: 0, state_sha256: 'd'.repeat(64), initialization_required: true, binary_base64: null,
        store_id: null, structured_content: { schemaVersion: 'peanut.richtext/1',
          editorModel: 'tiptap-prosemirror', annotations: [], content: { type: 'doc' } } } };
    return { ...auth, lease_epoch: 2 };
  };
  assert.equal((await admit()).auth.lease_epoch, 2);
  assert.deepEqual(calls, ['authorize', 'recovery', 'authorize']);
  assert.equal(runtime.states.size, 0);
});

test('admissions do not reserve rooms and a full runtime rejects a late load', async () => {
  const { runtime, hooks, admit } = fixture();
  const [context] = await Promise.all([admit(), admit()]);
  assert.equal(runtime.states.size, 0);
  for (let i = 0; i < 1000; i++) runtime.states.set(String(i), {});
  await assert.rejects(hooks.onLoadDocument({ documentName, context, document: { destroy() {} } }),
    /CONNECTION_UNAVAILABLE/);
  assert.equal(runtime.states.size, 1000);
});

test('recovery never replaces retained edits or crosses an active barrier', async () => {
  const { php, runtime, expired } = fixture();
  php.call = async op => { assert.equal(op, 'authorize'); throw expired(); };
  const retained = { dirty: true };
  runtime.states.set(documentName, retained);
  await assert.rejects(runtime.authorize('test', documentName), /ROOM_RECOVERY_REQUIRES_FRESH_PROCESS/);
  assert.equal(runtime.states.get(documentName), retained);
  runtime.states.clear();
  runtime.fences.set(room_key, { active: true });
  await assert.rejects(runtime.authorize('test', documentName), /ROOM_RECOVERY_REQUIRES_FRESH_PROCESS/);
});

test('load rechecks grants and binding after the authentication response', async () => {
  const { runtime, hooks, admit, auth } = fixture();
  const context = await admit();
  const load = () => hooks.onLoadDocument({ documentName, context, document: { destroy() {} } });
  runtime.fences.set(room_key, { active: true });
  await assert.rejects(load(), /DOCUMENT_BARRIER/);
  runtime.fences.clear();
  runtime.invalidatedGrants.set(runtime.invalidationTuple(1, auth), Date.now());
  await assert.rejects(load(), /CONNECTION_ACCESS_INVALIDATED/);
  runtime.invalidatedGrants.clear();
  context.auth = { ...auth, binding: { ...binding, tenant_id: 2 } };
  await assert.rejects(load(), /PHP_ROOM_BINDING_INVALID/);
  context.auth = { ...auth, lease_expires_at: Date.now() - 1 };
  await assert.rejects(load(), /PHP_CONNECTION_BINDING_INVALID/);
  assert.equal(runtime.states.size, 0);
});

test('a pending SDK load and a retained state each prevent replacement', async () => {
  const { runtime, php, admit, hooks, expired } = fixture();
  const context = await admit();
  const load = () => hooks.onLoadDocument({ documentName, context, document: { destroy() {} } });
  const sdk = runtime.server.hocuspocus;
  php.call = async () => { throw expired(); };
  sdk.loadingDocuments.set(documentName, Promise.resolve());
  await assert.rejects(runtime.authorize('test', documentName), /ROOM_RECOVERY_REQUIRES_FRESH_PROCESS/);
  sdk.loadingDocuments.clear();
  let release;
  php.call = async op => { assert.equal(op, 'load'); return new Promise((_, reject) => { release = reject; }); };
  const pending = load();
  const state = runtime.states.get(documentName);
  assert.ok(state);
  await assert.rejects(load(), /ROOM_RECOVERY_REQUIRED/);
  assert.equal(runtime.states.get(documentName), state);
  release(new Error('LOAD_FAILED'));
  await assert.rejects(pending, /LOAD_FAILED/);
  assert.equal(runtime.states.has(documentName), false);
});

test('a late old grant cannot load over an unresolved recovery', async () => {
  const { runtime, admit, hooks } = fixture();
  const context = await admit();
  runtime.recoveries.set(room_key + ':1', { roomKey: room_key, epoch: 1, binding });
  await assert.rejects(hooks.onLoadDocument({ documentName, context, document: { destroy() {} } }),
    /ROOM_RECOVERY_REQUIRED/);
  assert.equal(runtime.states.size, 0);
});

test('an evicted recovery still cannot apply a different epoch returned by load', async () => {
  const { runtime, hooks, admit, php } = fixture();
  const context = await admit();
  php.call = async op => {
    assert.equal(op, 'load');
    return { binding, document_id: 3, holder_key, lease_epoch: 2 };
  };
  await assert.rejects(hooks.onLoadDocument({ documentName, context, document: { name: documentName, destroy() {} } }),
    /PHP_LOAD_INVALID/);
  assert.equal(runtime.states.size, 0);
});

test('only the last slot can be consumed between two authenticated loads', async () => {
  const { runtime, hooks, admit, php } = fixture();
  const context = await admit();
  const other = { auth: { ...context.auth, document_id: 4, binding: { ...binding, document_id: 4 },
    room_key: 'f'.repeat(64) } };
  for (let i = 0; i < 999; i++) runtime.states.set(String(i), {});
  let release;
  php.call = async () => new Promise((_, reject) => { release = reject; });
  const pending = hooks.onLoadDocument({ documentName, context, document: { destroy() {} } });
  assert.equal(runtime.states.size, 1000);
  await assert.rejects(hooks.onLoadDocument({ documentName: 'test:multi-tenant:1:4', context: other,
    document: { destroy() {} } }), /CONNECTION_UNAVAILABLE/);
  release(new Error('LOAD_FAILED'));
  await assert.rejects(pending, /LOAD_FAILED/);
  assert.equal(runtime.states.size, 999);
});

test('an old grant cannot join or evict a new epoch during load', async () => {
  const { auth, runtime, admit, hooks, php } = fixture();
  const old = await admit();
  runtime.recoveries.set(room_key + ':1', { roomKey: room_key, epoch: 1, binding,
    result: { room_key, lease_epoch: 2, binding } });
  php.call = async () => ({ ...auth, lease_epoch: 2 });
  const current = await admit();
  let release;
  php.call = async () => new Promise((_, reject) => { release = reject; });
  const load = context => hooks.onLoadDocument({ documentName, context, document: { destroy() {} } });
  const pending = load(current);
  await assert.rejects(load(old), /ROOM_RECOVERY_REQUIRED/);
  assert.equal(runtime.states.get(documentName).auth.lease_epoch, 2);
  const connection = { document: { name: documentName }, context: old };
  assert.throws(() => runtime.assertConnection(connection, false), /ROOM_BINDING_CHANGED/);
  release(new Error('LOAD_FAILED'));
  await assert.rejects(pending, /LOAD_FAILED/);
  assert.equal(runtime.states.size, 0);
});

for (const [first, outcome] of [[3000, 'success'], [3501, 'success'], [7001, 'success'],
  [3500, 'success'], [3500, 'revoked'], [3500, 'disconnected'], [3500, 'expired']]) {
  test(`${first}ms renewal followed by an 11047ms check: ${outcome}`, async t => {
    const { advance, runtime, context, connection, checks, connect } = await renewalFixture(t);
    await connect();
    advance(6000 + first);
    const original = { ...context.auth, lease_expires_at: Date.now() + 14900 };
    checks.shift().resolve(original);
    await Promise.all(runtime.actions);
    advance(3500);
    assert.equal(checks.length, 1);
    if (outcome === 'revoked')
      runtime.invalidatedGrants.set(runtime.invalidationTuple(1, original), Date.now());
    if (outcome === 'disconnected') connection.close();
    advance(outcome === 'expired' ? 11400 : 11047);
    assert.equal(checks.length, 1);
    const fresh = { ...original, lease_expires_at: Date.now() + 15000 };
    checks.shift().resolve(fresh);
    await Promise.all(runtime.actions);
    assert.equal(context.auth, outcome === 'success' ? fresh : original);
    assert.equal(connection.document.hasConnection(connection), outcome === 'success');
  });
}

test('disconnect before the slow renewal timer prevents another check', async t => {
  const { advance, runtime, context, connection, checks, connect } = await renewalFixture(t);
  await connect();
  advance(9501);
  checks.shift().resolve({ ...context.auth, lease_expires_at: Date.now() + 14900 });
  await Promise.all(runtime.actions);
  connection.close();
  advance(5000);
  assert.equal(checks.length, 0);
});
