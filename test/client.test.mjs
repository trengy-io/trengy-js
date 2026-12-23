import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import {
  Trengy,
  ApiError,
  ApiConnectionError,
  PurchaseOutcomeUnknownError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  RateLimitError,
  ServiceUnavailableError,
  WaitTimeoutError,
  TrengyError,
  isFinalStatus,
} from '../dist/esm/index.js';
import { startFakeServer, TEST_KEY, ADDRESS } from './fake-server.mjs';

let fake;
let logs;
let client;

const fast = { pollIntervalMs: 10, timeoutMs: 5000 };
const order = (clientOrderId = 'order-1') => ({ receiveAddress: ADDRESS, resourceValue: 65000, clientOrderId });

beforeEach(async () => {
  fake = await startFakeServer();
  logs = [];
  client = new Trengy({ apiKey: TEST_KEY, baseUrl: fake.url, logger: (e) => logs.push(e), timeoutMs: 2000 });
});
afterEach(async () => {
  await fake.close();
});

const purchaseRequests = () => fake.state.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/energy/order'));

test('success: buyAndWait polls until ResourcesDelegated, one charge', async () => {
  const result = await client.buyAndWait(order(), fast);
  assert.equal(result.status, 'ResourcesDelegated');
  assert.equal(result.clientOrderId, 'order-1');
  assert.equal(fake.state.charges, 1);
  const sent = JSON.parse(purchaseRequests()[0].body);
  assert.deepEqual(sent, { receiveAddress: ADDRESS, resourceValue: 65000, rentDurationInHours: 1, clientOrderId: 'order-1' });
  assert.equal(purchaseRequests()[0].headers['x-api-key'], TEST_KEY);
});

test('Refunded is a final status and is returned', async () => {
  fake.state.statusSequence = ['Created', 'Refunded'];
  const result = await client.buyAndWait(order(), fast);
  assert.equal(result.status, 'Refunded');
});

test('wait timeout: WaitTimeoutError carries the order number, not "not bought"', async () => {
  fake.state.statusSequence = ['Created', 'Pending'];
  await assert.rejects(client.buyAndWait(order('slow-1'), { pollIntervalMs: 20, timeoutMs: 200 }), (error) => {
    assert.ok(error instanceof WaitTimeoutError);
    assert.equal(error.orderId, 1000);
    assert.equal(error.clientOrderId, 'slow-1');
    assert.equal(error.lastStatus, 'Pending');
    assert.match(error.message, /Order 1000 was accepted/);
    assert.match(error.message, /not "not bought"/);
    return true;
  });
  assert.equal(fake.state.charges, 1);
});

test('connection drop after an accepted purchase: retried with the same clientOrderId and body, no second charge', async () => {
  // The fake accepts and charges the order, then closes the connection without an answer.
  fake.state.plan.push({ method: 'POST', path: '/energy/order', dropAfterAccept: true });
  const result = await client.createOrder(order('drop-1'));
  assert.equal(result.id, 1000);
  assert.equal(fake.state.charges, 1);
  const requests = purchaseRequests();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, requests[1].body);
  assert.equal(JSON.parse(requests[1].body).clientOrderId, 'drop-1');
  assert.ok(logs.some((e) => e.event === 'connection_error'));
});

test('connection drop on every attempt: the outcome is unknown, the error names the clientOrderId', async () => {
  for (let i = 0; i < 3; i += 1) fake.state.plan.push({ method: 'POST', path: '/energy/order', drop: true });
  await assert.rejects(client.createOrder(order('drop-2')), (error) => {
    assert.ok(error instanceof PurchaseOutcomeUnknownError);
    assert.equal(error.clientOrderId, 'drop-2');
    assert.equal(error.status, null);
    assert.match(error.message, /same clientOrderId and the same parameters/);
    return true;
  });
  assert.equal(purchaseRequests().length, 3);
  // A read method without an answer is a plain connection error.
  fake.state.plan.push({ method: 'GET', path: '/account/balance', drop: true }, { method: 'GET', path: '/account/balance', drop: true }, { method: 'GET', path: '/account/balance', drop: true });
  await assert.rejects(client.getBalance(), ApiConnectionError);
});

test('400 with code: BadRequestError, not retried', async () => {
  fake.state.balanceSun = 0;
  await assert.rejects(client.createOrder(order()), (error) => {
    assert.ok(error instanceof BadRequestError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'insufficient_balance');
    assert.equal(error.requestId, 'req-1');
    return true;
  });
  assert.equal(purchaseRequests().length, 1);
});

test('400 without code: problem+json and plain text do not break the client', async () => {
  fake.state.plan.push({
    method: 'POST', path: '/energy/order', status: 400,
    json: { title: 'One or more validation errors occurred.', status: 400, errors: { resourceValue: ['bad'] } },
    headers: { 'Content-Type': 'application/problem+json' },
  });
  await assert.rejects(client.createOrder(order()), (error) => {
    assert.ok(error instanceof BadRequestError);
    assert.equal(error.code, null);
    assert.deepEqual(error.details.errors, { resourceValue: ['bad'] });
    return true;
  });
  fake.state.plan.push({ method: 'GET', path: /^\/energy\/order\//, status: 400, text: 'Invalid deposit hash' });
  await assert.rejects(client.getDepositOrder('a'.repeat(64)), (error) => {
    assert.ok(error instanceof BadRequestError);
    assert.equal(error.code, null);
    assert.equal(error.details, null);
    assert.match(error.message, /Invalid deposit hash/);
    return true;
  });
});

test('non-JSON 200 answer is an ApiError, not a crash', async () => {
  fake.state.plan.push({ method: 'GET', path: '/energy/info', status: 200, text: '<html>oops</html>' });
  await assert.rejects(client.getEnergyInfo(), (error) => error instanceof ApiError && error.status === 200 && error.code === null);
});

test('401: AuthenticationError', async () => {
  const wrong = new Trengy({ apiKey: 'TEST-WRONG-KEY-0123456789', baseUrl: fake.url });
  await assert.rejects(wrong.getBalance(), (error) => error instanceof AuthenticationError && error.status === 401 && error.code === null);
});

test('409: idempotency_conflict and price_changed', async () => {
  await client.createOrder(order('same'));
  await assert.rejects(client.createOrder({ ...order('same'), resourceValue: 70000 }), (error) => {
    assert.ok(error instanceof ConflictError);
    assert.equal(error.code, 'idempotency_conflict');
    return true;
  });
  await assert.rejects(client.createOrder({ ...order('p'), expectedPrice: 40 }), (error) => {
    assert.ok(error instanceof ConflictError);
    assert.equal(error.code, 'price_changed');
    assert.equal(error.details.energyUnitPriceInSun, 38);
    return true;
  });
  assert.equal(fake.state.charges, 1);
});

test('429 with Retry-After: waits and repeats the same body', async () => {
  fake.state.plan.push({ method: 'POST', path: '/energy/order', status: 429, json: { code: 'rate_limited', message: 'slow down' }, headers: { 'Retry-After': '1' } });
  const started = Date.now();
  const result = await client.createOrder(order('rl-1'));
  assert.ok(Date.now() - started >= 900, 'waited for Retry-After');
  assert.equal(result.id, 1000);
  const requests = purchaseRequests();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, requests[1].body);
  assert.ok(logs.some((e) => e.event === 'retry' && e.status === 429 && e.delayMs === 1000));
});

test('429 for too long: RateLimitError with retryAfter', async () => {
  const strict = new Trengy({ apiKey: TEST_KEY, baseUrl: fake.url, maxRetryDelayMs: 5000 });
  fake.state.plan.push({ method: 'GET', path: '/account/balance', status: 429, json: { code: 'rate_limited', message: 'x' }, headers: { 'Retry-After': '120' } });
  await assert.rejects(strict.getBalance(), (error) => error instanceof RateLimitError && error.retryAfter === 120 && error.code === 'rate_limited');
});

test('503: repeated, then succeeds; persistent 503 is ServiceUnavailableError', async () => {
  fake.state.plan.push({ method: 'POST', path: '/energy/order', status: 503, json: { code: 'check_unavailable', message: 'x' }, headers: { 'Retry-After': '0' } });
  const result = await client.createOrder(order('u-1'));
  assert.equal(result.id, 1000);
  assert.equal(fake.state.charges, 1);
  for (let i = 0; i < 3; i += 1) {
    fake.state.plan.push({ method: 'POST', path: '/energy/order', status: 503, json: { code: 'system_inactive', message: 'paused' }, headers: { 'Retry-After': '0' } });
  }
  await assert.rejects(client.createOrder(order('u-2')), (error) => error instanceof ServiceUnavailableError && error.code === 'system_inactive');
  assert.equal(fake.state.charges, 1);
});

test('500 on a purchase is not repeated: the outcome is unknown', async () => {
  fake.state.plan.push({ method: 'POST', path: '/energy/order', status: 500, json: { title: 'x' } });
  await assert.rejects(client.createOrder(order()), (error) => error instanceof PurchaseOutcomeUnknownError && error.status === 500);
  assert.equal(purchaseRequests().length, 1);
});

test('unknown fields are kept and an unknown status is not final', async () => {
  const info = await client.getEnergyInfo();
  assert.deepEqual(info.brandNewField, { nested: true });
  fake.state.statusSequence = ['Created', 'QuantumQueued', 'ResourcesDelegated'];
  const result = await client.buyAndWait(order(), fast);
  assert.equal(result.status, 'ResourcesDelegated');
  assert.equal(result.someFutureField, 'ignored by clients');
  assert.equal(isFinalStatus('QuantumQueued'), false);
  assert.equal(isFinalStatus('Failed', 'deposit'), true);
  assert.equal(isFinalStatus('Failed', 'api'), false);
});

test('an unknown error code is an ApiError with that code', async () => {
  fake.state.plan.push({ method: 'GET', path: '/account/info', status: 418, json: { code: 'brand_new_code', message: 'x' } });
  await assert.rejects(client.getAccountInfo(), (error) => error instanceof ApiError && error.code === 'brand_new_code' && error.status === 418);
});

test('the key is never in errors, logs, the URL or inspect output', async () => {
  fake.state.leakKeyInErrors = true;
  fake.state.balanceSun = 0;
  const errors = [];
  await client.createOrder(order()).catch((e) => errors.push(e));
  const offline = new Trengy({ apiKey: TEST_KEY, baseUrl: 'http://127.0.0.1:1/api/v1', maxRetries: 1, logger: (e) => logs.push(e) });
  await offline.getBalance().catch((e) => errors.push(e));
  await offline.createOrder(order('x')).catch((e) => errors.push(e));
  assert.equal(errors.length, 3);
  for (const error of errors) {
    assert.ok(error instanceof TrengyError);
    const texts = [error.message, String(error), inspect(error, { depth: 10, showHidden: true }), JSON.stringify(error), error.stack ?? ''];
    for (const text of texts) assert.ok(!text.includes(TEST_KEY), `key leaked: ${text}`);
  }
  assert.match(errors[0].message, /\[REDACTED\]/);
  assert.ok(!JSON.stringify(logs).includes(TEST_KEY));
  assert.ok(!inspect(client, { showHidden: true, depth: 10 }).includes(TEST_KEY));
  assert.ok(!JSON.stringify(client).includes(TEST_KEY));
  for (const r of fake.state.requests) assert.ok(!r.url.includes(TEST_KEY));
});

test('redirects are not followed with the key', async () => {
  const other = await startFakeServer();
  try {
    fake.state.plan.push({ method: 'GET', path: '/account/balance', status: 302, headers: { Location: `${other.url}/account/balance` }, json: {} });
    await assert.rejects(client.getBalance(), (error) => error instanceof ApiError && error.status === 302 && /redirect refused/.test(error.message));
    assert.equal(other.state.requests.length, 0);
  } finally {
    await other.close();
  }
});

test('clientOrderId is required for a purchase and a batch; nothing is sent without it', async () => {
  await assert.rejects(client.createOrder({ receiveAddress: ADDRESS, resourceValue: 65000 }), TypeError);
  await assert.rejects(client.createOrders({ items: [{ receiveAddress: ADDRESS, transfers: 1 }] }), TypeError);
  await assert.rejects(client.createOrder(order('x'.repeat(65))), TypeError);
  await assert.rejects(client.getDepositOrder('../account/info'), TypeError);
  assert.equal(fake.state.requests.length, 0);
});

test('keyed methods need a key; open methods work without one', async () => {
  const anonymous = new Trengy({ apiKey: null, baseUrl: fake.url });
  assert.equal(anonymous.hasApiKey, false);
  const info = await anonymous.getEnergyInfo();
  assert.equal(info.energyUnitPriceInSun, 38);
  const deposit = await anonymous.getDepositOrder('A'.repeat(64));
  assert.equal(deposit.status, 'Pending');
  await assert.rejects(anonymous.getBalance(), (error) => error instanceof TrengyError && /needs an API key/.test(error.message));
  assert.ok(fake.state.requests.every((r) => r.headers['x-api-key'] === undefined));
});

test('every method calls its path', async () => {
  await client.getEnergyInfo({ extended: true });
  await client.getDepositOrder('b'.repeat(64));
  const accepted = await client.createOrder({ ...order('all-1'), expectedPrice: 38 });
  const batch = await client.createOrders({ clientOrderId: 'batch-1', items: [{ receiveAddress: ADDRESS, transfers: 1 }, { receiveAddress: ADDRESS, transfers: 2 }] });
  assert.equal(batch.orders.length, 2);
  const replay = await client.createOrders({ clientOrderId: 'batch-1', items: [{ receiveAddress: ADDRESS, transfers: 1 }, { receiveAddress: ADDRESS, transfers: 2 }] });
  assert.equal(replay.replayed, true);
  const quote = await client.quote({ items: [{ receiveAddress: ADDRESS, transfers: 2 }] });
  assert.equal(quote.items[0].transfers, 2);
  const one = await client.getOrder(accepted.id);
  assert.equal(one.id, accepted.id);
  const page = await client.listOrders({ page: 1, limit: 2 });
  assert.equal(page.orders.length, 2);
  assert.equal(page.hasMore, true);
  const account = await client.getAccountInfo();
  assert.equal(account.rechargeAddress.ready, true);
  const balance = await client.getBalance();
  assert.equal(typeof balance.balance, 'number');
  const recharge = await client.getRechargeAddress();
  assert.equal(recharge.address, ADDRESS);
  assert.equal(fake.state.charges, 3);
  const paths = fake.state.requests.map((r) => `${r.method} ${r.url.replace(/^\/api\/v1/, '')}`);
  assert.deepEqual(paths, [
    'GET /energy/info?extended=1',
    `GET /energy/order/${'b'.repeat(64)}`,
    'POST /energy/order',
    'POST /energy/orders',
    'POST /energy/orders',
    'POST /energy/quote',
    `GET /energy/order/api/${accepted.id}`,
    'GET /energy/orders?page=1&limit=2',
    'GET /account/info',
    'GET /account/balance',
    'GET /account/recharge-address',
  ]);
  assert.ok(fake.state.requests.every((r) => r.headers['user-agent'] === 'trengy-js/0.1.1'));
});

test('base URL must be https except localhost', () => {
  assert.throws(() => new Trengy({ baseUrl: 'http://trengy.io/api/v1' }), TypeError);
  assert.throws(() => new Trengy({ baseUrl: 'https://user:pass@trengy.io/api/v1' }), TypeError);
  assert.throws(() => new Trengy({ apiKey: 'a\r\nX-Evil: 1' }), TypeError);
  assert.equal(new Trengy({ apiKey: null }).baseUrl, 'https://trengy.io/api/v1');
});
