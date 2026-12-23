// Second independent review (REVIEW2, letters A-K): one test or more per letter.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../dist/esm/index.js';
import { startFakeServer, TEST_KEY, ADDRESS } from './fake-server.mjs';

let fake;
let client;
const order = (clientOrderId = 'r2-1') => ({ receiveAddress: ADDRESS, resourceValue: 65000, clientOrderId });
const posts = (path = '/energy/order') => fake.state.requests.filter((r) => r.method === 'POST' && r.url.endsWith(path));
const gets = () => fake.state.requests.filter((r) => r.method === 'GET' && r.url.includes('/energy/order/api/'));
const plan = (...steps) => fake.state.plan.push(...steps);
const isUnknown = (error) => {
  assert.ok(error instanceof T.PurchaseOutcomeUnknownError, `${error?.constructor?.name}: ${error?.message}`);
  return true;
};
const withEnv = (vars, fn) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};

beforeEach(async () => {
  fake = await startFakeServer();
  client = new T.Trengy({ apiKey: TEST_KEY, baseUrl: fake.url, timeoutMs: 2000, maxRetryDelayMs: 20 });
});
afterEach(async () => {
  await fake.close();
});

// ---- A: the waiting options are checked before the purchase ----

for (const options of [{ timeoutMs: -1 }, { pollIntervalMs: Number.NaN }, { timeoutMs: 'soon' }]) {
  test(`A: buyAndWait(${JSON.stringify(options)}) throws TypeError and sends nothing`, async () => {
    await assert.rejects(client.buyAndWait(order('a-1'), options), TypeError);
    assert.equal(posts().length, 0);
  });
}

test('A: the waiting options are read once, before the purchase', async () => {
  const options = { timeoutMs: 5000, pollIntervalMs: 0 };
  const result = client.buyAndWait(order('a-2'), options);
  options.timeoutMs = -1;
  options.pollIntervalMs = -1;
  assert.equal((await result).status, 'ResourcesDelegated');
});

// ---- B: the status of another order is never taken; a final status from the purchase answer stays ----

test('B: a status answer about another order is OrderCheckFailedError, not a result', async () => {
  plan({ method: 'GET', path: /^\/energy\/order\/api\//, status: 200, json: { id: 999_999, status: 'Refunded', clientOrderId: 'x' } });
  await assert.rejects(client.buyAndWait(order('b-1'), { timeoutMs: 3000, pollIntervalMs: 0 }), (error) => {
    assert.ok(error instanceof T.OrderCheckFailedError, error?.constructor?.name);
    assert.equal(error.orderId, 1000);
    assert.equal(error.clientOrderId, 'b-1');
    return true;
  });
});

test('B: a status answer without an id is not taken either', async () => {
  plan({ method: 'GET', path: /^\/energy\/order\/api\//, status: 200, json: { status: 'ResourcesDelegated' } });
  await assert.rejects(client.waitForOrder(1000, { timeoutMs: 3000, pollIntervalMs: 0 }), T.OrderCheckFailedError);
});

test('B: a final status in the purchase answer is returned without a status request; a failing GET does not undo it', async () => {
  fake.state.statusSequence = ['Refunded'];
  await client.createOrder(order('b-2'));
  plan({ method: 'GET', path: /^\/energy\/order\/api\//, status: 401, json: { title: 'Unauthorized' } });
  const result = await client.buyAndWait(order('b-2'), { timeoutMs: 3000, pollIntervalMs: 0 });
  assert.equal(result.status, 'Refunded');
  assert.equal(result.id, 1000);
  assert.equal(gets().length, 0);
  assert.equal(fake.state.charges, 1);
});

// ---- C: only a documented refusal in the documented form is "nothing charged" ----

for (const [name, step] of [
  ['400 text/html from a gateway', { status: 400, text: '<html>Bad Request</html>', headers: { 'Content-Type': 'text/html' } }],
  ['400 JSON with an unknown code', { status: 400, json: { code: 'gateway_rejected', message: 'x' } }],
  ['400 JSON without code and without errors', { status: 400, json: { message: 'x' } }],
  ['409 without a code', { status: 409, json: { title: 'Conflict' } }],
]) {
  test(`C: ${name} on the first attempt is an unknown outcome`, async () => {
    plan({ method: 'POST', path: '/energy/order', ...step });
    await assert.rejects(client.createOrder(order('c-1')), isUnknown);
  });
}

for (const [name, step, ErrorClass] of [
  ['400 with a known code', { status: 400, json: { code: 'insufficient_balance', message: 'x' } }, T.BadRequestError],
  ['400 validation problem with errors', { status: 400, json: { title: 'bad', errors: { resourceValue: ['x'] } }, headers: { 'Content-Type': 'application/problem+json' } }, T.BadRequestError],
  ['401 by the status, any body', { status: 401, text: 'nope' }, T.AuthenticationError],
]) {
  test(`C: ${name} stays a refusal of this call`, async () => {
    plan({ method: 'POST', path: '/energy/order', ...step });
    await assert.rejects(client.createOrder(order('c-2')), ErrorClass);
  });
}

// ---- D: plain http with a key and any sign of an environment proxy is refused before sending ----

for (const vars of [
  { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1:1' },
  { NODE_USE_ENV_PROXY: 'yes', HTTP_PROXY: '', http_proxy: '' },
  { NODE_OPTIONS: '--use-env-proxy', HTTP_PROXY: 'http://127.0.0.1:9' },
]) {
  test(`D: ${JSON.stringify(vars)} refuses plain http with a key`, () => {
    withEnv(vars, () => {
      assert.throws(() => new T.Trengy({ apiKey: TEST_KEY, baseUrl: fake.url }), TypeError);
      // Without a key nothing secret goes out: open methods may still use plain http.
      assert.doesNotThrow(() => new T.Trengy({ apiKey: null, baseUrl: fake.url }));
    });
  });
}

// ---- F: server strings are cleaned before they reach diagnostics; a clientOrderId with the key is refused ----

test('F: lastStatus and the timeout message never carry the key', async () => {
  plan(
    { method: 'GET', path: /^\/energy\/order\/api\//, status: 200, json: { id: 1000, status: `Pending ${TEST_KEY}` } },
    { method: 'GET', path: /^\/energy\/order\/api\//, status: 200, json: { id: 1000, status: `Pending ${TEST_KEY}` }, delayMs: 300 },
  );
  await client.createOrder(order('f-1'));
  await assert.rejects(client.waitForOrder(1000, { timeoutMs: 150, pollIntervalMs: 0 }), (error) => {
    assert.ok(error instanceof T.WaitTimeoutError, error?.constructor?.name);
    assert.ok(error.lastStatus.includes('[REDACTED]'), error.lastStatus);
    assert.ok(!JSON.stringify({ ...error, message: error.message }).includes(TEST_KEY));
    return true;
  });
});

test('F: a clientOrderId that contains the key is refused before sending', async () => {
  await assert.rejects(client.createOrder(order(`id-${TEST_KEY}`)), TypeError);
  await assert.rejects(client.createOrders({ clientOrderId: TEST_KEY, items: [{ receiveAddress: ADDRESS, transfers: 1 }] }), TypeError);
  assert.equal(fake.state.requests.length, 0);
});

// ---- G: the deadline is checked after the answer is read, before a status is returned ----

test('G: a final status read after the deadline is not returned', async () => {
  await client.createOrder(order('g-1'));
  fake.state.orders.get(1000).sequence = ['ResourcesDelegated'];
  const slow = new T.Trengy({
    apiKey: TEST_KEY,
    baseUrl: fake.url,
    logger: (event) => {
      if (event.method === 'GET' && event.event === 'response') {
        const until = performance.now() + 120;
        while (performance.now() < until);
      }
    },
  });
  await assert.rejects(slow.waitForOrder(1000, { timeoutMs: 55, pollIntervalMs: 0 }), T.WaitTimeoutError);
});

// ---- I: short keys are refused; cleaning keeps names and numbers ----

test('I: a key shorter than 16 characters is refused', () => {
  assert.throws(() => new T.Trengy({ apiKey: 'short-key-15chr', baseUrl: fake.url }), TypeError);
  assert.doesNotThrow(() => new T.Trengy({ apiKey: 'long-enough-16ch', baseUrl: fake.url }));
});

test('I: cleaning changes values only: field names and numbers stay', async () => {
  const key = 'maximumEnergyAvailable';
  const named = new T.Trengy({ apiKey: key, baseUrl: fake.url, maxRetries: 0 });
  plan({ method: 'POST', path: '/energy/order', status: 400, json: { code: 'invalid_resource_value', message: `limit ${key}`, maximumEnergyAvailable: 50000 } });
  await assert.rejects(named.createOrder(order('i-1')), (error) => {
    assert.ok(error instanceof T.BadRequestError, error?.constructor?.name);
    assert.equal(error.code, 'invalid_resource_value');
    assert.equal(error.details.maximumEnergyAvailable, 50000);
    assert.equal(error.details.message, 'limit [REDACTED]');
    return true;
  });
});

// ---- J: null is "not given"; only a JSON array of orders confirms a batch ----

test('J: null fields are not given and are not sent', async () => {
  const result = await client.createOrders({
    clientOrderId: 'j-1',
    expectedPrice: null,
    rentDurationInHours: null,
    items: [{ receiveAddress: ADDRESS, resourceValue: 32000, transfers: null }],
  });
  assert.equal(result.orders.length, 1);
  const sent = JSON.parse(posts('/energy/orders')[0].body);
  assert.deepEqual(Object.keys(sent.items[0]).sort(), ['receiveAddress', 'resourceValue']);
  assert.equal('expectedPrice' in sent, false);
  await client.createOrder({ ...order('j-2'), expectedPrice: null });
  assert.equal('expectedPrice' in JSON.parse(posts()[0].body), false);
});

for (const [name, json] of [
  ['an id above the safe range', { id: 9007199254740993, status: 'Created', chargedInSun: 1 }],
  ['an id 17.5', { id: 17.5, status: 'Created', chargedInSun: 1 }],
]) {
  test(`J: ${name} is an unknown outcome`, async () => {
    plan({ method: 'POST', path: '/energy/order', status: 200, json });
    await assert.rejects(client.createOrder(order('j-3')), isUnknown);
  });
}

test('J: 17.0 is the whole number 17', async () => {
  plan({ method: 'POST', path: '/energy/order', status: 200, text: '{"id":17.0,"status":"Created","chargedInSun":32000.0}', headers: { 'Content-Type': 'application/json' } });
  const accepted = await client.createOrder(order('j-4'));
  assert.equal(accepted.id, 17);
  assert.equal(accepted.chargedInSun, 32000);
});

test('J: orders as an object with numeric names is an unknown outcome', async () => {
  const one = { id: 5, status: 'Created' };
  plan({ method: 'POST', path: '/energy/orders', status: 200, json: { orders: { 0: one }, chargedInSun: 1 } });
  await assert.rejects(client.createOrders({ clientOrderId: 'j-5', items: [{ receiveAddress: ADDRESS, transfers: 1 }] }), isUnknown);
});

// ---- K: a cut body keeps the status and the request id ----

test('K: 401 with a cut body stays a refusal, with its request id', async () => {
  plan({ method: 'POST', path: '/energy/order', status: 401, json: { title: 'Unauthorized', detail: 'x'.repeat(200) }, partialBody: true, headers: { 'X-Request-Id': 'cut-401' } });
  await assert.rejects(client.createOrder(order('k-1')), (error) => {
    assert.ok(error instanceof T.AuthenticationError, `${error?.constructor?.name}: ${error?.message}`);
    assert.equal(error.status, 401);
    assert.equal(error.requestId, 'cut-401');
    return true;
  });
  assert.equal(posts().length, 1);
});

test('K: 200 with a cut body is an unknown outcome that keeps the status and the request id', async () => {
  const strict = new T.Trengy({ apiKey: TEST_KEY, baseUrl: fake.url, maxRetries: 0 });
  plan({ method: 'POST', path: '/energy/order', status: 200, json: { id: 1, status: 'Created', chargedInSun: 1, pad: 'x'.repeat(200) }, partialBody: true, headers: { 'X-Request-Id': 'cut-200' } });
  await assert.rejects(strict.createOrder(order('k-2')), (error) => {
    isUnknown(error);
    assert.equal(error.status, 200);
    assert.equal(error.requestId, 'cut-200');
    return true;
  });
});
