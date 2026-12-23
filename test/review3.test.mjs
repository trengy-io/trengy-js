// Third review: a purchase refusal is proven only by status, code and form together (PURCHASE_REFUSALS).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as T from '../dist/esm/index.js';
import { startFakeServer, TEST_KEY, ADDRESS } from './fake-server.mjs';

const JSON_TYPE = 'application/json';
const PROBLEM = 'application/problem+json';

// [name, status, Content-Type (null: the fake server's default), body]: every refusal the contract documents.
const REFUSED = [
  ...['insufficient_balance', 'invalid_address', 'receiver_not_activated', 'invalid_resource_value', 'invalid_rent_duration', 'invalid_client_order_id', 'key_daily_limit', 'invalid_request']
    .map((code) => [`400 ${code}`, 400, JSON_TYPE, { code, message: 'x' }]),
  ['400 insufficient_balance, charset parameter', 400, 'application/json; charset=utf-8', { code: 'insufficient_balance', message: 'x' }],
  ['400 validation problem', 400, PROBLEM, { title: 'One or more validation errors occurred.', status: 400, errors: { resourceValue: ['too small'] } }],
  ['401 problem', 401, PROBLEM, { title: 'Unauthorized' }],
  ['401 HTML', 401, 'text/html', '<html>Unauthorized</html>'],
  ['403 forbidden', 403, JSON_TYPE, { code: 'forbidden', message: 'x' }],
  ['403 recipient_not_allowed', 403, JSON_TYPE, { code: 'recipient_not_allowed', message: 'x' }],
  ['409 idempotency_conflict', 409, JSON_TYPE, { code: 'idempotency_conflict', message: 'x' }],
  ['409 price_changed', 409, JSON_TYPE, { code: 'price_changed', message: 'x' }],
  ['429 rate_limited', 429, JSON_TYPE, { code: 'rate_limited', message: 'x' }],
  ['503 system_inactive', 503, JSON_TYPE, { code: 'system_inactive', message: 'x' }],
  ['503 check_unavailable', 503, JSON_TYPE, { code: 'check_unavailable', message: 'x' }],
];

// Answers the contract does not describe for this status: the outcome stays unknown. Each one was a refusal before.
const UNKNOWN = [
  ['403 HTML from a gateway', 403, 'text/html', '<html>Forbidden</html>'],
  ['409 rate_limited', 409, JSON_TYPE, { code: 'rate_limited', message: 'x' }],
  ['400 application/json with errors', 400, JSON_TYPE, { errors: { upstream: 'unavailable' } }],
  ['400 application/json with validation-shaped errors', 400, JSON_TYPE, { errors: { resourceValue: ['too small'] } }],
  ['400 problem with errors that are not string arrays', 400, PROBLEM, { errors: { upstream: 'unavailable' } }],
  ['400 problem with empty errors', 400, PROBLEM, { errors: {} }],
  ['400 problem with a code', 400, PROBLEM, { code: 'insufficient_balance', message: 'x' }],
  ['400 forbidden (a 403 code)', 400, JSON_TYPE, { code: 'forbidden', message: 'x' }],
  ['403 insufficient_balance (a 400 code)', 403, JSON_TYPE, { code: 'insufficient_balance', message: 'x' }],
  ['403 JSON without a code', 403, JSON_TYPE, { message: 'x' }],
  ['403 forbidden as text/plain', 403, 'text/plain', JSON.stringify({ code: 'forbidden', message: 'x' })],
  ['429 price_changed (a 409 code)', 429, JSON_TYPE, { code: 'price_changed', message: 'x' }],
];

let fake;
let client;
const plan = (...steps) => fake.state.plan.push(...steps);
const purchases = {
  createOrder: { path: '/energy/order', call: (id) => client.createOrder({ receiveAddress: ADDRESS, resourceValue: 65000, clientOrderId: id }) },
  createOrders: { path: '/energy/orders', call: (id) => client.createOrders({ clientOrderId: id, items: [{ receiveAddress: ADDRESS, transfers: 1 }] }) },
};
const step = (path, status, type, body) => ({
  method: 'POST',
  path,
  status,
  ...(typeof body === 'string' ? { text: body } : { json: body }),
  headers: type === null ? {} : { 'Content-Type': type },
});
const isRefusal = (status) => (error) => {
  assert.ok(!(error instanceof T.PurchaseOutcomeUnknownError), `unknown outcome: ${error?.message}`);
  assert.ok(error instanceof T.ApiError, `${error?.constructor?.name}: ${error?.message}`);
  assert.equal(error.status, status);
  return true;
};
const isUnknown = (error) => {
  assert.ok(error instanceof T.PurchaseOutcomeUnknownError, `${error?.constructor?.name}: ${error?.message}`);
  return true;
};

beforeEach(async () => {
  fake = await startFakeServer();
  client = new T.Trengy({ apiKey: TEST_KEY, baseUrl: fake.url, timeoutMs: 2000, maxRetries: 0 });
});
afterEach(async () => {
  await fake.close();
});

for (const [method, { path, call }] of Object.entries(purchases)) {
  for (const [name, status, type, body] of REFUSED) {
    test(`C3 ${method}: ${name} is a refusal`, async () => {
      plan(step(path, status, type, body));
      await assert.rejects(call('c3-r'), isRefusal(status));
    });
  }
  for (const [name, status, type, body] of UNKNOWN) {
    test(`C3 ${method}: ${name} is an unknown outcome`, async () => {
      plan(step(path, status, type, body));
      await assert.rejects(call('c3-u'), isUnknown);
    });
  }
  test(`C3 ${method}: a cut 401 is a refusal`, async () => {
    plan({ method: 'POST', path, status: 401, json: { title: 'Unauthorized', detail: 'x'.repeat(200) }, partialBody: true });
    await assert.rejects(call('c3-c'), isRefusal(401));
  });
  test(`C3 ${method}: a cut 403 has no code read and is an unknown outcome`, async () => {
    plan({ method: 'POST', path, status: 403, json: { code: 'forbidden', message: 'x'.repeat(200) }, partialBody: true });
    await assert.rejects(call('c3-c'), isUnknown);
  });
}

// ---- The table in src/client.ts is the one openapi.json describes for both purchase methods ----

function sourceTable() {
  const source = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8');
  const body = source.match(/const PURCHASE_REFUSALS[^=]*= \{\n([\s\S]*?)\n\};/);
  assert.ok(body, 'PURCHASE_REFUSALS not found');
  return Object.fromEntries(
    body[1].split('\n').map((line) => {
      const [, status, value] = line.trim().match(/^(\d{3}): (.*),$/);
      return [status, value === "'status'" ? 'status' : JSON.parse(value.replaceAll("'", '"')).sort()];
    }),
  );
}

function contractTable(spec, operationId) {
  const codes = spec.components.schemas.BusinessError.properties.code.description.split('. ')[0].match(/\b[a-z][a-z_]*\b/g);
  const named = (text) => codes.filter((code) => new RegExp(`\\b${code}\\b`).test(text));
  // Codes the contract gives to statuses other than 400 anywhere: the rest of BusinessError's codes are the 400 ones.
  const elsewhere = new Set();
  for (const operations of Object.values(spec.paths)) {
    for (const operation of Object.values(operations)) {
      for (const [status, response] of Object.entries(operation.responses ?? {})) {
        if (status !== '400') named(response.description ?? '').forEach((code) => elsewhere.add(code));
      }
    }
  }
  const operation = Object.values(spec.paths).flatMap((ops) => Object.values(ops)).find((op) => op.operationId === operationId);
  const table = {};
  for (const [status, response] of Object.entries(operation.responses)) {
    if (status === '200') continue;
    const types = Object.keys(response.content);
    if (status === '401') {
      table[status] = 'status';
    } else if (status === '400') {
      assert.deepEqual(types.sort(), [JSON_TYPE, PROBLEM]);
      table[status] = codes.filter((code) => !elsewhere.has(code)).sort();
    } else {
      assert.deepEqual(types, [JSON_TYPE]);
      table[status] = named(response.description).sort();
    }
  }
  return table;
}

test('PURCHASE_REFUSALS matches openapi.json for createOrder and createOrders', () => {
  const spec = JSON.parse(readFileSync(new URL('./fixtures/openapi.json', import.meta.url), 'utf8'));
  const mine = sourceTable();
  assert.deepEqual(contractTable(spec, 'createOrder'), mine);
  assert.deepEqual(contractTable(spec, 'createOrders'), mine);
  assert.deepEqual(Object.keys(mine), ['400', '401', '403', '409', '429', '503']);
  assert.equal(mine['400'].length, 8);
  const problem = spec.components.schemas.ValidationProblem;
  assert.deepEqual(problem.properties.errors.additionalProperties, { type: 'array', items: { type: 'string' } });
});

// ---- NOTE: waitForOrder refuses a clientOrderId with the key, as a purchase does ----

test('NOTE: waitForOrder with a clientOrderId that contains the key throws TypeError and sends nothing', async () => {
  await assert.rejects(client.waitForOrder(1000, { timeoutMs: 1000, pollIntervalMs: 0 }, `id-${TEST_KEY}`), TypeError);
  assert.equal(fake.state.requests.length, 0);
});
