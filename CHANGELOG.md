# Changelog

## 0.1.1 - Documentation rewritten, no code changes

- README rewritten to be shorter and easier to read; fine points moved to `docs/details.md`.

## 0.1.0 - 2026-12-23

- First release: every current method of Trengy API v1 (energy info, order by TRX transfer hash,
  purchase, batch purchase, quote, order status, order list, account info, balance, top-up address).
- `buyAndWait` / `waitForOrder`: poll until `ResourcesDelegated` or `Refunded`; one time limit for all
  status requests and pauses, counted from acceptance. `OrderCheckFailedError` when the status check of an
  accepted order fails.
- Safe automatic repeats of purchases (same body, same `clientOrderId`) after a connection failure, 429 and 503.
- `PurchaseOutcomeUnknownError` (with `clientOrderId`, `status`, `code`, `requestId`) whenever a purchase
  may have reached the API and no answer proved the outcome; a 200 without a readable confirmation counts.
- Typed errors with HTTP status, `code` and `X-Request-Id`; the key is removed from every string value of errors and log events (names of fields are kept).
- `TRENGY_API_KEY` is used only with `https://trengy.io`; documented argument bounds are checked before sending.
- ESM and CommonJS builds with TypeScript types, no dependencies.
