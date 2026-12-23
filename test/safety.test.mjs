// Purchase outcome, waiting, key handling and argument checks (independent review of 0.1.0).
// The module is imported as a namespace, so against an older build every test fails on its own.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import * as T from '../dist/esm/index.js';
import { startFakeServer, TEST_KEY, ADDRESS } from './fake-server.mjs';

let fake;
let logs;
let client;

const order = (clientOrderId = 'safe-1') => ({ receiveAddress: ADDRESS, resourceValue: 65000, clientOrderId });
const batch = (clientOrderId = 'safe-b') => ({ clientOrderId, items: [{ receiveAddress: ADDRESS, transfers: 1 }, { receiveAddress: ADDRESS, transfers: 1 }] });
const posts = (path = '/energy/order') => fake.state.requests.filter((r) => r.method === 'POST' && r.url.endsWith(path));
const plan = (...steps) => fake.state.plan.push(...steps);
const isUnknown = (status, code = undefined) => (error) => {
  assert.ok(T.PurchaseOutcomeUnknownError && error instanceof T.PurchaseOutcomeUnknownError, `${error?.constructor?.name}: ${error?.message}`);
  assert.equal(error.status, status);
  if (code !== undefined) assert.equal(error.code, code);
  assert.equal(typeof error.clientOrderId, 'string');
  assert.match(error.message, /outcome is unknown/);
  return true;
};

beforeEach(async () => {
  fake = await startFakeServer();
  logs = [];
  client = new T.Trengy({ apiKey: TEST_KEY, baseUrl: fake.url, logger: (e) => logs.push(e), timeoutMs: 2000, maxRetryDelayMs: 20 });
});
afterEach(async () => {
  await fake.close();
});

// ---- MUST 1: an attempt that may have reached Trengy keeps the outcome unknown ----

test('MUST 1: batch accepted -> lost answer -> 429 -> 503: unknown outcome, not a plain 503', async () => {
  plan(
    { method: 'POST', path: '/energy/orders', dropAfterAccept: true },
    { method: 'POST', path: '/energy/orders', status: 429, json: { code: 'rate_limited', message: 'x' }, headers: { 'Retry-After': '0' } },
    { method: 'POST', path: '/energy/orders', status: 503, json: { code: 'system_inactive', message: 'x' }, headers: { 'Retry-After': '0', 'X-Request-Id': 'last-req' } },
  );
  await assert.rejects(client.createOrders(batch('b-1')), (error) => {
    isUnknown(503, 'system_inactive')(error);
    assert.equal(error.clientOrderId, 'b-1');
    assert.equal(error.requestId, 'last-req');
    return true;
  });
  assert.equal(fake.state.charges, 2);
  assert.equal(posts('/energy/orders').length, 3);
});

for (const [name, steps, status, code] of [
  ['lost answer -> 429 -> 429', [{ status: 429, json: { code: 'rate_limited', message: 'x' }, headers: { 'Retry-After': '0' } }, { status: 429, json: { code: 'rate_limited', message: 'x' }, headers: { 'Retry-After': '0' } }], 429, 'rate_limited'],
  ['lost answer -> 503 -> 503', [{ status: 503, json: { code: 'check_unavailable', message: 'x' }, headers: { 'Retry-After': '0' } }, { status: 503, json: { code: 'check_unavailable', message: 'x' }, headers: { 'Retry-After': '0' } }], 503, 'check_unavailable'],
  ['lost answer -> 400', [{ status: 400, json: { code: 'insufficient_balance', message: 'x' } }], 400, 'insufficient_balance'],
  ['lost answer -> 400 without code', [{ status: 400, json: { title: 'bad', errors: {} }, headers: { 'Content-Type': 'application/problem+json' } }], 400, null],
  ['lost answer -> 401', [{ status: 401, json: { title: 'Unauthorized' } }], 401, null],
  ['lost answer -> 409', [{ status: 409, json: { code: 'idempotency_conflict', message: 'x' } }], 409, 'idempotency_conflict'],
]) {
  test(`MUST 1: ${name}: a later refusal does not make the outcome known`, async () => {
    plan({ method: 'POST', path: '/energy/order', dropAfterAccept: true }, ...steps.map((s) => ({ method: 'POST', path: '/energy/order', ...s })));
    await assert.rejects(client.createOrder(order('mix-1')), isUnknown(status, code));
    assert.equal(fake.state.charges, 1);
    const sent = posts();
    assert.ok(sent.every((r) => r.body === sent[0].body), 'every repeat sends the same body');
  });
}

for (const [name, step] of [
  ['500', { status: 500, json: { title: 'x' } }],
  ['502', { status: 502, text: '<html>bad gateway</html>' }],
  ['504', { status: 504, text: '<html>timeout</html>' }],
  ['301', { status: 301, json: {}, headers: { Location: 'https://example.com/' } }],
]) {
  test(`MUST 1: ${name} on a purchase is an unknown outcome`, async () => {
    plan({ method: 'POST', path: '/energy/order', ...step });
    await assert.rejects(client.createOrder(order()), isUnknown(step.status));
  });
}

test('MUST 1: 503 without a documented code (HTML) is not a proven refusal', async () => {
  for (let i = 0; i < 3; i += 1) plan({ method: 'POST', path: '/energy/order', status: 503, text: '<html>overloaded</html>', headers: { 'Retry-After': '0' } });
  await assert.rejects(client.createOrder(order()), isUnknown(503, null));
});

test('MUST 1: documented refusals on every attempt stay plain errors: nothing charged', async () => {
  for (let i = 0; i < 3; i += 1) plan({ method: 'POST', path: '/energy/order', status: 429, json: { code: 'rate_limited', message: 'x' }, headers: { 'Retry-After': '0' } });
  await assert.rejects(client.createOrder(order('r-1')), (e) => e instanceof T.RateLimitError && !(e instanceof T.PurchaseOutcomeUnknownError));
  for (let i = 0; i < 3; i += 1) plan({ method: 'POST', path: '/energy/order', status: 503, json: { code: 'check_unavailable', message: 'x' }, headers: { 'Retry-After': '0' } });
  await assert.rejects(client.createOrder(order('r-2')), (e) => e instanceof T.ServiceUnavailableError && e.code === 'check_unavailable');
  plan({ method: 'POST', path: '/energy/order', status: 403, json: { code: 'forbidden', message: 'x' } });
  await assert.rejects(client.createOrder(order('r-3')), (e) => e instanceof T.PermissionDeniedError);
  assert.equal(fake.state.charges, 0);
});

// ---- MUST 5: a 200 without a readable confirmation ----

for (const [name, text] of [['{}', '{}'], ['null', 'null'], ['string id', '{"id":"7","status":"Created","chargedInSun":1}'], ['HTML', '<html>ok</html>']]) {
  test(`MUST 5: 200 with ${name} is not a success`, async () => {
    plan({ method: 'POST', path: '/energy/order', status: 200, text, headers: { 'Content-Type': 'application/json' } });
    await assert.rejects(client.buyAndWait(order('c-1'), { pollIntervalMs: 10, timeoutMs: 1000 }), isUnknown(200));
    assert.equal(fake.state.requests.filter((r) => r.method === 'GET').length, 0);
  });
}

test('MUST 5: a batch 200 without one order per item is not a success', async () => {
  plan({ method: 'POST', path: '/energy/orders', status: 200, json: { chargedInSun: 1, replayed: false } });
  await assert.rejects(client.createOrders(batch('bb-1')), isUnknown(200));
  plan({ method: 'POST', path: '/energy/orders', status: 200, json: { orders: [{ id: 1, status: 'Created' }], chargedInSun: 1 } });
  await assert.rejects(client.createOrders(batch('bb-2')), isUnknown(200));
});

// ---- SHOULD 2: a body cut in the middle is a lost connection ----

test('SHOULD 2: 200 headers then a cut body: repeated with the same body, one charge', async () => {
  plan({ method: 'POST', path: '/energy/order', partialBody: true });
  const result = await client.createOrder(order('cut-1'));
  assert.equal(result.id, 1000);
  assert.equal(fake.state.charges, 1);
  assert.equal(posts().length, 2);
  assert.equal(posts()[0].body, posts()[1].body);
  plan({ method: 'POST', path: '/energy/orders', partialBody: true }, { method: 'POST', path: '/energy/orders', partialBody: true }, { method: 'POST', path: '/energy/orders', partialBody: true });
  await assert.rejects(client.createOrders(batch('cut-2')), isUnknown(200));
});

// ---- MUST 3: the wait limit bounds the requests and the pauses ----

test('MUST 3: a slow status request is cut at the wait limit', async () => {
  fake.state.statusSequence = ['ResourcesDelegated'];
  const accepted = await client.createOrder(order('w-1'));
  plan({ method: 'GET', path: /^\/energy\/order\/api\//, delayMs: 1500 });
  const started = Date.now();
  await assert.rejects(client.waitForOrder(accepted.id, { timeoutMs: 200, pollIntervalMs: 10 }, 'w-1'), (e) => {
    assert.ok(e instanceof T.WaitTimeoutError);
    assert.equal(e.orderId, accepted.id);
    return true;
  });
  assert.ok(Date.now() - started < 800, `took ${Date.now() - started} ms`);
});

test('MUST 3: no new status request before a Retry-After longer than the time left', async () => {
  const accepted = await client.createOrder(order('w-2'));
  plan({ method: 'GET', path: /^\/energy\/order\/api\//, status: 429, json: { code: 'rate_limited', message: 'x' }, headers: { 'Retry-After': '5' } });
  const started = Date.now();
  await assert.rejects(client.waitForOrder(accepted.id, { timeoutMs: 1000, pollIntervalMs: 10 }), T.WaitTimeoutError);
  assert.ok(Date.now() - started < 600, `took ${Date.now() - started} ms`);
  assert.equal(fake.state.requests.filter((r) => r.method === 'GET').length, 1);
});

test('MUST 3: the last pause never runs into the limit and starts one more request', async () => {
  fake.state.statusSequence = ['Created', 'Pending'];
  const accepted = await client.createOrder(order('w-3'));
  const started = Date.now();
  await assert.rejects(client.waitForOrder(accepted.id, { timeoutMs: 250, pollIntervalMs: 100 }), T.WaitTimeoutError);
  const gets = fake.state.requests.filter((r) => r.method === 'GET');
  assert.ok(gets.every((r) => r.at - started < 250), 'no request after the limit');
  assert.ok(Date.now() - started < 300);
});

// ---- MUST 4: a failed check after acceptance keeps the order ----

test('MUST 4: accepted, then the status check gets 401: OrderCheckFailedError with the order', async () => {
  plan({ method: 'GET', path: /^\/energy\/order\/api\//, status: 401, json: { title: 'Unauthorized' } });
  await assert.rejects(client.buyAndWait(order('o-17'), { pollIntervalMs: 10, timeoutMs: 1000 }), (e) => {
    assert.ok(T.OrderCheckFailedError && e instanceof T.OrderCheckFailedError, e.constructor.name);
    assert.equal(e.orderId, 1000);
    assert.equal(e.clientOrderId, 'o-17');
    assert.equal(e.lastStatus, null);
    assert.ok(e.cause instanceof T.AuthenticationError);
    assert.match(e.message, /was accepted/);
    return true;
  });
  assert.equal(fake.state.charges, 1);
});

test('MUST 4: changing the request object during the purchase does not change the clientOrderId', async () => {
  fake.state.statusSequence = ['Created'];
  const request = order('keep-me');
  const pending = client.buyAndWait(request, { pollIntervalMs: 10, timeoutMs: 100 });
  request.clientOrderId = 'changed';
  await assert.rejects(pending, (e) => e instanceof T.WaitTimeoutError && e.clientOrderId === 'keep-me');
});

// ---- MUST 6: the key never reaches error fields, logs or nested data ----

test('MUST 6: a key echoed in code, message, X-Request-Id and the body is removed everywhere', async () => {
  fake.state.echoKey = true;
  fake.state.balanceSun = 0;
  const errors = [];
  await client.createOrder(order('k-1')).catch((e) => errors.push(e));
  plan({ method: 'GET', path: '/account/info', status: 400, json: { code: 'x' }, headers: { 'X-Request-Id': null } });
  await client.getAccountInfo().catch((e) => errors.push(e));
  plan({ method: 'POST', path: '/energy/order', dropAfterAccept: true });
  plan({ method: 'POST', path: '/energy/order', status: 400, json: { code: 'insufficient_balance' } });
  await client.createOrder(order('k-2')).catch((e) => errors.push(e));
  assert.equal(errors.length, 3);
  assert.ok(errors[2] instanceof T.PurchaseOutcomeUnknownError);
  for (const error of errors) {
    const texts = [error.message, String(error.code), String(error.requestId), JSON.stringify(error.details ?? null), JSON.stringify(error), inspect(error, { depth: 10, showHidden: true })];
    for (const text of texts) assert.ok(!text.includes(TEST_KEY), `key leaked: ${text}`);
  }
  assert.match(errors[1].requestId, /^body-\[REDACTED\]$/);
  assert.ok(logs.length > 0);
  assert.ok(!JSON.stringify(logs).includes(TEST_KEY), JSON.stringify(logs));
});

test('MUST 6: a key that cannot be an HTTP header is refused without showing it', () => {
  for (const bad of ['ключ-секрет-123', 'key with space', 'a\tb']) {
    assert.throws(() => new T.Trengy({ apiKey: bad }), (e) => e instanceof TypeError && !e.message.includes(bad));
  }
});

// ---- MUST 7: the key from the environment goes only to trengy.io ----

test('MUST 7: TRENGY_API_KEY is not used with another baseUrl; an explicit key is', async () => {
  const saved = process.env.TRENGY_API_KEY;
  process.env.TRENGY_API_KEY = TEST_KEY;
  try {
    const other = new T.Trengy({ baseUrl: fake.url });
    assert.equal(other.hasApiKey, false);
    await assert.rejects(other.getBalance(), (e) => e instanceof T.TrengyError && /only with https:\/\/trengy\.io/.test(e.message));
    assert.equal(fake.state.requests.length, 0);
    assert.equal(new T.Trengy({ baseUrl: 'https://example.com/api/v1' }).hasApiKey, false);
    assert.equal(new T.Trengy().hasApiKey, true);
    assert.equal(new T.Trengy({ baseUrl: 'https://trengy.io/api/v1/' }).hasApiKey, true);
    assert.equal(new T.Trengy({ baseUrl: fake.url, apiKey: TEST_KEY }).hasApiKey, true);
  } finally {
    if (saved === undefined) delete process.env.TRENGY_API_KEY;
    else process.env.TRENGY_API_KEY = saved;
  }
});

test('MUST 7: plain http to localhost through an environment proxy is refused with a key', () => {
  const names = ['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'no_proxy', 'http_proxy'];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  try {
    for (const n of names) delete process.env[n];
    process.env.NODE_USE_ENV_PROXY = '1';
    process.env.HTTP_PROXY = 'http://127.0.0.1:9';
    assert.throws(() => new T.Trengy({ apiKey: TEST_KEY, baseUrl: fake.url }), TypeError);
    assert.doesNotThrow(() => new T.Trengy({ apiKey: null, baseUrl: fake.url }));
    // NO_PROXY is not parsed: any sign of the environment proxy refuses plain http with a key.
    process.env.NO_PROXY = 'localhost,127.0.0.1';
    assert.throws(() => new T.Trengy({ apiKey: TEST_KEY, baseUrl: fake.url }), TypeError);
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
});

// ---- SHOULD 5: the same argument checks as in Python and PHP ----

test('SHOULD 5: documented bounds are checked before sending', async () => {
  const astral = '\u{1F600}';
  await assert.rejects(client.createOrder(order(astral.repeat(40))), TypeError);
  await assert.rejects(client.createOrder({ ...order(), resourceValue: 31_999 }), TypeError);
  await assert.rejects(client.createOrder({ ...order(), rentDurationInHours: 2 }), TypeError);
  await assert.rejects(client.createOrders({ clientOrderId: 'x', items: [{ transfers: 1 }] }), TypeError);
  await assert.rejects(client.createOrders({ clientOrderId: 'x', items: [{ receiveAddress: ADDRESS, transfers: 31 }] }), TypeError);
  await assert.rejects(client.createOrders({ clientOrderId: 'x', items: [{ receiveAddress: ADDRESS }] }), TypeError);
  await assert.rejects(client.createOrders({ clientOrderId: 'x', items: [{ receiveAddress: ADDRESS, transfers: 1 }, { receiveAddress: ADDRESS, resourceValue: 40000 }] }), TypeError);
  await assert.rejects(client.quote({ items: [{ receiveAddress: ADDRESS, resourceValue: 100, transfers: 1 }] }), TypeError);
  await assert.rejects(client.listOrders({ limit: 101 }), TypeError);
  assert.equal(fake.state.requests.length, 0);
  await client.createOrder(order(astral.repeat(32)));
  await client.listOrders({ limit: 100 });
  assert.equal(fake.state.requests.length, 2);
});

// ---- SHOULD 7: option ranges and the pause limit after a lost connection ----

test('SHOULD 7: options are checked; maxRetryDelayMs also limits the pause after a lost connection', async () => {
  for (const options of [{ maxRetries: Infinity }, { maxRetries: -1 }, { maxRetries: 1.5 }, { timeoutMs: 0 }, { timeoutMs: NaN }, { maxRetryDelayMs: -1 }]) {
    assert.throws(() => new T.Trengy({ apiKey: null, ...options }), TypeError, JSON.stringify(options));
  }
  const quick = new T.Trengy({ apiKey: TEST_KEY, baseUrl: fake.url, maxRetryDelayMs: 0 });
  for (let i = 0; i < 3; i += 1) plan({ method: 'GET', path: '/account/balance', drop: true });
  const started = Date.now();
  await assert.rejects(quick.getBalance(), T.ApiConnectionError);
  assert.ok(Date.now() - started < 300, `took ${Date.now() - started} ms`);
});
