# Trengy for JavaScript: details

Fine points that the [README](https://github.com/trengy-io/trengy-js/blob/main/README.md) leaves out.

## `clientOrderId`

- Required for `createOrder`, `createOrders` and `buyAndWait`.
- Up to 64 characters, counted in UTF-16 code units, as the API counts them.
- Unique in your account.
- A `clientOrderId` that contains the API key is refused before sending, also by `waitForOrder`.

## Automatic repeats

- The library repeats a purchase by itself only after a connection failure, 429 (it waits for `Retry-After`) and 503.
- Every repeat has the same body and the same `clientOrderId`, so the API returns the same order instead of charging again.
- `maxRetries` (0 to 10, default 2) and `maxRetryDelayMs` (default 60000) limit the repeats.

## When "nothing was charged" is proven

The outcome of a purchase is known only when the API confirmed the order, or when every attempt got a
refusal that the API contract describes for its status, in its documented form:

| Status | Counts as a refusal when |
|---|---|
| 401 | always, by the status alone, even when the body is cut |
| 400 | `application/json` with code `insufficient_balance`, `invalid_address`, `receiver_not_activated`, `invalid_resource_value`, `invalid_rent_duration`, `invalid_client_order_id`, `key_daily_limit` or `invalid_request` |
| 400 | `application/problem+json` (a validation problem) whose `errors` is a non-empty object of string arrays |
| 403 | `application/json` with code `forbidden` or `recipient_not_allowed` |
| 409 | `application/json` with code `idempotency_conflict` or `price_changed` |
| 429 | `application/json` with code `rate_limited` |
| 503 | `application/json` with code `system_inactive` or `check_unavailable` |

If any attempt may have reached the API, the call throws `PurchaseOutcomeUnknownError`, even when a later
attempt was refused. Such attempts are:

- no answer, or a cut answer (other than 401);
- 500, 502, 504;
- an HTML page;
- a code of another status, such as 409 `rate_limited`;
- a 200 without a readable confirmation.

A refusal speaks only about that call. If an earlier call with the same `clientOrderId` had an unknown
outcome, that outcome stays unknown. Repeat the purchase with the same `clientOrderId` and the same
parameters, or find it with `listOrders()`. A new `clientOrderId` would be a second purchase.

The "no" rows of the README error table follow the same rule.

## `buyAndWait` and `waitForOrder`

- They ask for the status every `pollIntervalMs` (default 3000) until `ResourcesDelegated` (delivered)
  or `Refunded` (not delivered, the money is back on the balance). `Refunded` is a normal result, not an error.
- `timeoutMs` (default 300000) and `pollIntervalMs` are checked before the purchase is sent.
- `timeoutMs` is one limit for all status requests and pauses, counted from the moment the order was accepted.
- Sending the purchase is not part of it. It is bounded by the client `timeoutMs` and `maxRetries`.
- An answer that comes after the limit is not used.
- When the time runs out, `WaitTimeoutError` is thrown with `orderId`. It does not mean "not bought".
- A status answer that names another order is not taken: it throws `OrderCheckFailedError`.
- When the purchase answer already has a final status (a repeat of a finished order), `buyAndWait`
  returns that answer at once, without `delegationHash`. `getOrder(id)` has it.

## Answers and units

- Answers are returned exactly as the API sends them, new fields included.
- 1 TRX = 1 000 000 SUN. Prices are in SUN per unit of Energy, balances in TRX.
- An unknown status is not final. `isFinalStatus(status)` follows that rule.
- Of the optional query parameters, only `extended` of `GET /energy/info` is offered. Other API options,
  such as the server-side `wait=1`, are not: `waitForOrder` polls instead.

## Batch and quote items

Items of `createOrders` and `quote` each have a `receiveAddress`, and:

- `transfers` (1 to 30) for every item, or
- `resourceValue` (at least 32000) for every item.

`createOrders` takes up to 20 items.

## Methods and API paths

| Method | API |
|---|---|
| `getEnergyInfo` | `GET /energy/info` |
| `getDepositOrder` | `GET /energy/order/{depositHash}` |
| `createOrder` | `POST /energy/order` |
| `createOrders` | `POST /energy/orders` |
| `quote` | `POST /energy/quote` |
| `getOrder` | `GET /energy/order/api/{id}` |
| `listOrders` | `GET /energy/orders` |
| `getAccountInfo` | `GET /account/info` |
| `getBalance` | `GET /account/balance` |
| `getRechargeAddress` | `GET /account/recharge-address` |
| `waitForOrder` | polls `GET /energy/order/api/{id}` |
| `buyAndWait` | `createOrder` + `waitForOrder` |

## Errors

- Wrong arguments or options (a missing `clientOrderId`, a bad address, an amount out of range) throw a
  standard `TypeError` before anything is sent. They are not `TrengyError`.
- `ApiError` is the base of the HTTP errors. It has `status`, `code` (`null` when the body has none),
  `requestId` (the `X-Request-Id` header), `retryAfter` and `details` (the parsed body).
- `PurchaseOutcomeUnknownError` has `clientOrderId`, `status`, `code` and `requestId`.
- `OrderCheckFailedError` has `orderId`, `clientOrderId`, `lastStatus` and `cause` (the error of the check).
- `WaitTimeoutError` has `orderId` and `lastStatus`.
- `ServiceUnavailableError` covers `system_inactive`, `check_unavailable` and server failures of a read.
- `PermissionDeniedError` covers `forbidden` (a read-only key) and `recipient_not_allowed`.
- `NotFoundError` means no such order, or a TRX transfer that the API has not seen yet.
- `RateLimitError` has the pause the API asks for in `retryAfter`.
- Branch on the class, `status` and `code`, never on the message text. New codes may appear.

## Key handling

- Without `apiKey`, the client takes the `TRENGY_API_KEY` environment variable, but only with the default
  address `https://trengy.io`. With another `baseUrl`, pass the key yourself.
- Only `https` base URLs are accepted (plain `http` only for `localhost`).
- The key is sent only in the `X-Api-Key` header, never in a URL. Redirects are not followed, so the key
  never goes to another address.
- The key is removed from every string value of error messages, error fields and `logger` events, even
  when an answer repeats it. Names of fields and numbers are kept as they are, so a key that an answer puts
  into a field name stays there.
- `JSON.stringify(client)` and `console.log(client)` do not show the key.
- A key must be printable ASCII, at least 16 characters.

### Proxies

With a key and plain `http`, the client refuses to start when Node may use a proxy from the environment:

- `NODE_USE_ENV_PROXY`, or
- `--use-env-proxy` in the command line or in `NODE_OPTIONS`.

`NO_PROXY` does not change that. A proxy that your own code installs as the global fetch dispatcher is
not seen: use `https` then.

## Client options

- `timeoutMs` is the longest time of one HTTP request, the answer body included.
- `maxRetryDelayMs` is the longest pause before a repeat. A longer `Retry-After` is returned as an error.
- `logger` is called for every answer, repeat and connection failure.
