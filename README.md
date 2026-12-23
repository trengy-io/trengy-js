# trengy

Official JavaScript and TypeScript client for the [Trengy](https://trengy.io) API: TRON Energy for USDT transfers.

- Every current method of API v1, with TypeScript types.
- Purchase with waiting for the result (`buyAndWait`).
- Safe automatic repeats: a purchase is never charged twice.
- No dependencies. Node.js 20 or newer. ESM and CommonJS.

API guide: https://trengy.io/developers

## Install

```bash
npm install trengy
```

## Quick start

Open methods need no key:

```js
import { Trengy } from 'trengy';

const trengy = new Trengy();
const info = await trengy.getEnergyInfo();
console.log(info.isSystemActive, info.energyUnitPriceInSun, info.minEnergyOrderAmount);
```

## Buy Energy from your balance

Create an API key in your account (https://trengy.io/account/api-keys) and top up the balance
(`getRechargeAddress()` gives the address). Then:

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

`buyAndWait(request)` does both steps in one call: it sends the purchase and then asks for the status every 3 seconds until `ResourcesDelegated`
(delivered) or `Refunded` (not delivered, the money is back on the balance; this is a normal result,
not an error). Options: `{ timeoutMs: 300000, pollIntervalMs: 3000 }`, checked before the purchase is sent.
`timeoutMs` is one limit for all status requests and pauses, counted from the moment the order was accepted;
sending the purchase is not included (it is bounded by the client `timeoutMs` and `maxRetries`), and an
answer that comes after the limit is not used. When the time runs out it throws `WaitTimeoutError` with
`orderId`: that does not mean "not bought". A status answer that names another order is not taken: it
throws `OrderCheckFailedError`. When the purchase answer itself already has a final status (a repeat of a
finished order), `buyAndWait` returns that answer at once, without `delegationHash`: `getOrder(id)` has it.

### `clientOrderId` and repeats

`clientOrderId` is required for `createOrder`, `createOrders` and `buyAndWait`: up to 64 characters
(UTF-16 code units), unique in your account. The library repeats a purchase automatically only after a
connection failure, 429 (waiting `Retry-After`) and 503, and always with the same body and the same
`clientOrderId`, so the API returns the same order instead of charging again.

The outcome of a purchase is known only when the API confirmed the order or every attempt got a refusal
that the contract describes for its status: 401 (by the status, even when the body is cut); 400, 403, 409,
429 and 503 only as `application/json` with a code documented for that status (400 `insufficient_balance`,
`invalid_address`, `receiver_not_activated`, `invalid_resource_value`, `invalid_rent_duration`,
`invalid_client_order_id`, `key_daily_limit`, `invalid_request`; 403 `forbidden`, `recipient_not_allowed`;
409 `idempotency_conflict`, `price_changed`; 429 `rate_limited`; 503 `system_inactive`, `check_unavailable`);
or 400 as a validation problem: `application/problem+json` whose `errors` is a non-empty object of string
arrays. If any attempt may have reached the API (no answer, a cut answer other than 401, 500, 502, 504, an
HTML page, a code of another status such as 409 `rate_limited`, or a 200 without a readable confirmation),
the call throws `PurchaseOutcomeUnknownError`, even when a later attempt was refused.
A refusal speaks only about that call: if an earlier call with the same `clientOrderId` had an unknown
outcome, that outcome stays unknown. Keep the state of each order outside the process, as in the example.
Repeat the purchase with the same `clientOrderId` and the same parameters, or find
it with `listOrders()`. A new `clientOrderId` would be a second purchase.

## Methods

| Method | API | Key |
|---|---|---|
| `getEnergyInfo({ extended? })` | `GET /energy/info` | no |
| `getDepositOrder(depositHash)` | `GET /energy/order/{depositHash}` | no |
| `createOrder({ receiveAddress, resourceValue, clientOrderId, expectedPrice? })` | `POST /energy/order` | yes, can buy |
| `createOrders({ items, clientOrderId, expectedPrice? })` | `POST /energy/orders` (up to 20 recipients) | yes, can buy |
| `quote({ items })` | `POST /energy/quote` | yes |
| `getOrder(id)` | `GET /energy/order/api/{id}` | yes |
| `listOrders({ page?, limit? })` | `GET /energy/orders` (`limit` up to 100) | yes |
| `getAccountInfo()` | `GET /account/info` | yes |
| `getBalance()` | `GET /account/balance` | yes |
| `getRechargeAddress()` | `GET /account/recharge-address` | yes |
| `waitForOrder(id, options?, clientOrderId?)` | polls `GET /energy/order/api/{id}` | yes |
| `buyAndWait(request, options?)` | `createOrder` + `waitForOrder` | yes, can buy |

Units: 1 TRX = 1 000 000 SUN. Prices are in SUN per unit of Energy, balances in TRX.
Responses are returned as the API sends them, new fields included. An unknown status is not final:
`isFinalStatus(status)` follows that rule.

Of the optional query parameters, only `extended` of `GET /energy/info` is offered; other API options,
such as the server-side `wait=1`, are not (`waitForOrder` polls instead).

Items of `createOrders` and `quote` use `transfers` (1 to 30) for every item or `resourceValue`
(at least 32000) for every item, with a `receiveAddress` each.

Client options: `apiKey`, `baseUrl` (default `https://trengy.io/api/v1`), `timeoutMs` (one request,
default 20000), `maxRetries` (0 to 10, default 2), `maxRetryDelayMs` (the longest pause between
repeats, default 60000), `fetch`, `logger`. Without `apiKey` the client takes the `TRENGY_API_KEY`
environment variable, but only with the default address `https://trengy.io`: with another `baseUrl`
pass the key yourself.

## Errors

Wrong arguments or options (a missing `clientOrderId`, a bad address, an amount out of range) throw a
standard `TypeError` before anything is sent: they are not `TrengyError`. Everything the API or the
network causes extends `TrengyError`:

| Class | When | Charged? |
|---|---|---|
| `BadRequestError` (400) | `insufficient_balance`, `invalid_address`, `receiver_not_activated`, ... | no |
| `AuthenticationError` (401) | no key, a wrong or revoked key | no |
| `PermissionDeniedError` (403) | `forbidden` (read-only key), `recipient_not_allowed` | no |
| `NotFoundError` (404) | no such order, or a TRX transfer not seen yet | no |
| `ConflictError` (409) | `idempotency_conflict`, `price_changed` | no |
| `RateLimitError` (429) | `rate_limited`; see `retryAfter` | no |
| `ServiceUnavailableError` (5xx) | `system_inactive`, `check_unavailable`, or a server failure of a read | no |
| `PurchaseOutcomeUnknownError` | a purchase may have reached the API and the outcome is unknown: has `clientOrderId`, `status`, `code`, `requestId` | maybe: repeat with the same `clientOrderId` and body |
| `OrderCheckFailedError` | the order was accepted, then checking its status failed: has `orderId`, `clientOrderId`, `lastStatus`, `cause` | yes |
| `WaitTimeoutError` | the order was accepted, no final status in time: has `orderId`, `lastStatus` | yes |
| `ApiConnectionError` | a read got no answer after all repeats | no |

The "no" rows apply to a purchase only when every attempt of this call got that answer in a documented form
(see above); otherwise the purchase throws `PurchaseOutcomeUnknownError`. "No" is about this call only: an earlier call with the same
`clientOrderId` that had an unknown outcome stays unknown.

`ApiError` (the base of the HTTP errors) has `status`, `code` (or `null` when the body has none),
`requestId` (the `X-Request-Id` header: give it to support), `retryAfter` and `details` (the parsed body).
Branch on the class, `status` and `code`, never on the message text. New codes may appear.

## Keep your key safe

- Use the key on your server only, never in a browser or a mobile app.
- The library sends the key only in the `X-Api-Key` header, never in a URL.
- It does not follow redirects, so the key never goes to another address.
- Only `https` base URLs are accepted (plain `http` only for `localhost`). With a key and plain `http`, the
  client refuses to start when Node may use a proxy from the environment (`NODE_USE_ENV_PROXY`, or
  `--use-env-proxy` in the command line or `NODE_OPTIONS`); `NO_PROXY` does not change that. A proxy that
  your own code installs as the global fetch dispatcher is not seen: use `https` then.
- The key is removed from every string value of error messages, error fields and `logger` events, even
  when an answer repeats it; names of fields and numbers are kept as they are, so a key that an answer puts
  into a field name stays there. `JSON.stringify(client)` and `console.log(client)` do not show it. A key
  must be printable ASCII, at least 16 characters; a `clientOrderId` that contains the key is refused
  before sending, also by `waitForOrder`.
- `TRENGY_API_KEY` from the environment is used only with `https://trengy.io`.
- Give each program its own key, with the "read only" right where it does not buy, a 24-hour limit and
  allowed recipients. Revoke a leaked key at https://trengy.io/account/api-keys.

## Links

- Trengy: https://trengy.io
- API guide: https://trengy.io/developers
- Source and issues: https://github.com/trengy-io/trengy-js
- OpenAPI: https://trengy.io/api/v1/openapi.json

## License

MIT
