// Checks that methods, fields, statuses and error codes of this library match openapi.json.
// Uses the copy in test/fixtures; set TRENGY_LIVE_SPEC=1 to check against https://trengy.io/api/v1/openapi.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ERROR_CODES, DEPOSIT_ORDER_FINAL_STATUSES } from '../dist/esm/index.js';

const spec = process.env.TRENGY_LIVE_SPEC === '1'
  ? await (await fetch('https://trengy.io/api/v1/openapi.json')).json()
  : JSON.parse(readFileSync(new URL('./fixtures/openapi.json', import.meta.url), 'utf8'));
const schemas = spec.components.schemas;
const typesSource = readFileSync(new URL('../src/types.ts', import.meta.url), 'utf8');
const clientSource = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8');

// Methods the API documents but this library leaves out on purpose.
const EXCLUDED = new Set(['POST /account/recharge-address/regenerate']);

function interfaceFields(name) {
  const match = typesSource.match(new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, `interface ${name} not found`);
  return match[1]
    .split('\n')
    .map((line) => line.trim().match(/^([A-Za-z]+)(\??):/))
    .filter(Boolean)
    .map((m) => ({ name: m[1], optional: m[2] === '?' }));
}

test('the library covers every current method and no deprecated one', () => {
  const current = new Set();
  for (const [path, operations] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(operations)) {
      if (!['get', 'post', 'put', 'patch', 'delete'].includes(method) || op.deprecated) continue;
      current.add(`${method.toUpperCase()} ${path}`);
    }
  }
  const used = new Set(
    [...clientSource.matchAll(/#request<\w+>\('(GET|POST)', `?'?([^'`,]+)/g)].map(
      (m) => `${m[1]} ${m[2].replace('${depositHash.toLowerCase()}', '{depositHash}').replace('${id}', '{id}')}`,
    ),
  );
  const expected = new Set([...current].filter((op) => !EXCLUDED.has(op)));
  assert.deepEqual([...used].sort(), [...expected].sort());
  for (const op of ['POST /energy/order/{depositHash}/claim', 'GET /prices', 'POST /account/recharge-address/regenerate']) {
    assert.ok(!used.has(op), `${op} must not be used`);
  }
});

const RESPONSES = {
  EnergyInfo: schemas.EnergyInfo,
  DepositOrder: schemas.DepositOrder,
  CreateOrderResponse: schemas.CreateOrderResponse,
  ApiOrder: schemas.ApiOrder,
  RechargeAddress: schemas.RechargeAddress,
  AccountInfo: schemas.AccountInfo,
  AccountBalance: schemas.AccountBalance,
  OrdersResponse: schemas.OrdersResponse,
  OrdersPage: schemas.OrdersPage,
  QuoteResponse: schemas.QuoteResponse,
  QuoteItem: schemas.QuoteResponse.properties.items.items,
};

for (const [name, schema] of Object.entries(RESPONSES)) {
  test(`response type ${name} has exactly the fields of the spec`, () => {
    const fields = interfaceFields(name);
    assert.deepEqual(fields.map((f) => f.name).sort(), Object.keys(schema.properties).sort());
    for (const f of fields) assert.equal(f.optional, !(schema.required ?? []).includes(f.name), `${name}.${f.name}`);
  });
}

test('request types only send fields of the spec', () => {
  const order = schemas.CreateOrderRequest.properties;
  for (const f of interfaceFields('CreateOrderRequest')) assert.ok(f.name in order, f.name);
  const batch = schemas.BatchRequest.properties;
  for (const f of interfaceFields('BatchRequest')) assert.ok(f.name in batch, f.name);
  for (const f of interfaceFields('QuoteRequest')) assert.ok(f.name in batch, f.name);
  const item = batch.items.items;
  assert.deepEqual(interfaceFields('BatchItem').map((f) => f.name).sort(), Object.keys(item.properties).sort());
  assert.equal(schemas.CreateOrderRequest.properties.clientOrderId.maxLength, 64);
  assert.equal(batch.items.maxItems, 20);
});

test('error codes match the spec', () => {
  const description = schemas.BusinessError.properties.code.description;
  const documented = [...description.matchAll(/\b[a-z]+(?:_[a-z]+)+\b|\bforbidden\b/g)].map((m) => m[0]);
  assert.deepEqual([...ERROR_CODES].sort(), [...new Set(documented)].sort());
  assert.deepEqual(interfaceFields('BusinessError').map((f) => f.name).sort(), Object.keys(schemas.BusinessError.properties).sort());
});

test('statuses match the spec', () => {
  const description = schemas.ApiOrder.properties.status.description;
  const documented = new Set([...description.matchAll(/\b[A-Z][a-z]+(?:[A-Z][a-z]+)*\b/g)].map((m) => m[0]));
  for (const status of ['Created', 'Pending', ...DEPOSIT_ORDER_FINAL_STATUSES]) assert.ok(documented.has(status), status);
  assert.match(description, /Treat any other value as not final/);
});

test('the key goes in the X-Api-Key header', () => {
  assert.equal(spec.components.securitySchemes.ApiKey.in, 'header');
  assert.equal(spec.components.securitySchemes.ApiKey.name, 'X-Api-Key');
  assert.equal(spec.servers[0].url, 'https://trengy.io/api/v1');
});
