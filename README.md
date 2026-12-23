# Trengy for JavaScript

JavaScript and TypeScript client for [Trengy](https://trengy.io): rent TRON Energy for your USDT TRC-20 transfers.
API guide: https://trengy.io/developers

- Every method of API v1, with TypeScript types.
- Buy Energy and wait for delivery in one call: `buyAndWait`.
- Safe repeats: the same order is never charged twice.
- No dependencies. Node.js 20 or newer. ESM and CommonJS.

## Install

```bash
npm install trengy
```

## Quick start

Get the current price. No key is needed:

```js
import { Trengy } from 'trengy';

const trengy = new Trengy();
const info = await trengy.getEnergyInfo();
console.log(info.isSystemActive, info.energyUnitPriceInSun, info.minEnergyOrderAmount);
```

Example output. The price is in SUN per unit of Energy (1 TRX = 1 000 000 SUN):

```text
true 38 32000
```

## Buy Energy

1. Create an API key at https://trengy.io/account/api-keys.
2. Top up your balance: `getRechargeAddress()` gives the address, `getBalance()` shows the balance.
3. Buy with `buyAndWait`. It sends the order and waits until the Energy is delivered.

```js
import { Trengy, OrderCheckFailedError, PurchaseOutcomeUnknownError, WaitTimeoutError } from 'trengy';

const trengy = new Trengy({ apiKey: process.env.TRENGY_API_KEY });
const request = {
  receiveAddress: '<recipient address>', // TRON address that gets the Energy
  resourceValue: 65000, // Energy units
  clientOrderId: 'order-2026-001', // your own unique order number
  expectedPrice: (await trengy.getAccountInfo()).energyUnitPriceInSun, // refuse if the price changed
};
// Save the request now, before it is sent.

try {
  const order = await trengy.buyAndWait(request);
  // ResourcesDelegated: delivered. Refunded: not delivered, the money is back on the balance.
  console.log('Final status:', order.status);
} catch (error) {
  if (error instanceof WaitTimeoutError || error instanceof OrderCheckFailedError) {
    // Accepted and paid. Do not buy again: check it later with getOrder(error.orderId).
    console.log('Accepted, check later:', error.orderId);
  } else if (error instanceof PurchaseOutcomeUnknownError) {
    // Maybe paid. Send the same request again, with the same clientOrderId.
    console.log('Outcome unknown, repeat the same request:', error.clientOrderId);
  } else {
    throw error; // A refusal or a wrong argument: this call charged nothing.
  }
}
```

> **Rule:** save the request before you send it. If the outcome is unknown, send the **same request
> with the same `clientOrderId`** again: you get the same order, never a second charge.
> A new `clientOrderId` is a new purchase.

## Safe purchases in production

This example keeps the request and the order state in a file (use your database in production).
Run it again after any crash: it never buys twice.

```js
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Trengy, ApiError } from 'trengy';

const trengy = new Trengy({ apiKey: process.env.TRENGY_API_KEY });

// Keep the order outside the process (a file here, your database in production).
const file = 'order-2026-001.json';
const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const request = saved.request ?? {
  receiveAddress: '<recipient address>', // TRON address that gets the Energy
  resourceValue: 65000, // Energy units
  clientOrderId: 'order-2026-001', // your own unique order number: required
  expectedPrice: (await trengy.getAccountInfo()).energyUnitPriceInSun, // refuse if the price changed
};
const save = (state, orderId = null) => writeFileSync(file, JSON.stringify({ request, state, orderId }));

let id = saved.state === 'accepted' ? saved.orderId : null;
if (id === null) {
  // Before every send: from here on it may be charged. Any error but ApiError leaves "unknown":
  // run again later, the same request never charges twice.
  save('unknown');
  try {
    id = (await trengy.createOrder(request)).id;
    save('accepted', id);
  } catch (error) {
    // ApiError is a proven refusal of this call. After an earlier unknown outcome it proves nothing.
    if (error instanceof ApiError && saved.state !== 'unknown') save('refused');
    throw error;
  }
}
// Accepted: never buy again, check the order by its number (waitForOrder(id) waits for the final status).
const order = await trengy.getOrder(id);
if (order.id !== id) throw new Error(`Asked for order ${id}, the answer is for ${order.id}`);
console.log('Order', order.id, order.status);
```

- Write the state `unknown` before every send. Write `accepted` and the order number after it.
- `accepted`: never buy again. Check the order by its number with `getOrder` or `waitForOrder`.
- `unknown`: repeat the same saved request, or find the order with `listOrders()`.
- `ApiError` is a proven refusal of this call only. An earlier unknown outcome stays unknown.

## Methods

| Method | What it does | Key |
|---|---|---|
| `getEnergyInfo({ extended? })` | Price and limits | no |
| `getDepositOrder(depositHash)` | Order paid by a TRX transfer | no |
| `createOrder({ receiveAddress, resourceValue, clientOrderId, expectedPrice? })` | Buy Energy for one address | can buy |
| `createOrders({ items, clientOrderId, expectedPrice? })` | Buy for up to 20 addresses | can buy |
| `buyAndWait(request, { timeoutMs?, pollIntervalMs? })` | Buy, then wait for delivery | can buy |
| `quote({ items })` | Price of a purchase | yes |
| `getOrder(id)` | Order status | yes |
| `waitForOrder(id, { timeoutMs?, pollIntervalMs? }, clientOrderId?)` | Wait for the final status | yes |
| `listOrders({ page?, limit? })` | Order history (`limit` up to 100) | yes |
| `getAccountInfo()` | Balance, price, top-up address | yes |
| `getBalance()` | Balance in TRX | yes |
| `getRechargeAddress()` | Your top-up address | yes |

Answers are objects exactly as the API sends them. Waiting defaults: `timeoutMs` 300000, `pollIntervalMs` 3000.

## Client options

`new Trengy(options)`:

| Option | Default | Meaning |
|---|---|---|
| `apiKey` | `TRENGY_API_KEY` | Your key. The variable is read only with the default `baseUrl`. |
| `baseUrl` | `https://trengy.io/api/v1` | API address. `https` only (plain `http` only for `localhost`). |
| `timeoutMs` | `20000` | Time for one request, in milliseconds. |
| `maxRetries` | `2` | Automatic repeats (0 to 10). |
| `maxRetryDelayMs` | `60000` | Longest pause between repeats, in milliseconds. |
| `fetch` | global `fetch` | Your own `fetch` function. |
| `logger` | none | A function that gets an event for each answer, repeat and connection failure. |

## Errors

Every error from the API or the network extends `TrengyError`:

| Class | When | Charged? |
|---|---|---|
| `BadRequestError` (400) | `insufficient_balance`, `invalid_address`, ... | no |
| `AuthenticationError` (401) | no key, a wrong or revoked key | no |
| `PermissionDeniedError` (403) | read-only key, recipient not allowed | no |
| `NotFoundError` (404) | no such order | no |
| `ConflictError` (409) | `price_changed`, `idempotency_conflict` | no |
| `RateLimitError` (429) | too many requests | no |
| `ServiceUnavailableError` (5xx) | sales are off, or a server failure | no |
| `ApiConnectionError` | a read got no answer | no |
| `PurchaseOutcomeUnknownError` | a purchase may have reached the API | maybe |
| `WaitTimeoutError` | accepted, no final status in time | yes |
| `OrderCheckFailedError` | accepted, the status check failed | yes |

- "No" holds only for a documented refusal, and only for this call. Otherwise you get `PurchaseOutcomeUnknownError`.
- `ApiError` has `status`, `code`, `requestId` (for support), `retryAfter` and `details`.
- Wrong arguments throw `TypeError` before anything is sent.

## Key safety

- Keep the key on your server only, never in a browser or a mobile app.
- The key goes only in the `X-Api-Key` header. Redirects are not followed.
- The key is removed from error messages and `logger` events.
- One key per program: "read only" where it does not buy, a 24-hour limit, allowed recipients.
- Revoke a leaked key at https://trengy.io/account/api-keys.

## Details

Exact refusal rules, time limits, proxies, key cleaning and other fine points:
https://github.com/trengy-io/trengy-js/blob/main/docs/details.md

## Links

- Trengy: https://trengy.io
- API guide: https://trengy.io/developers
- Source and issues: https://github.com/trengy-io/trengy-js
- OpenAPI: https://trengy.io/api/v1/openapi.json

## License

MIT
