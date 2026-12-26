import test from 'node:test';
import assert from 'node:assert/strict';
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
