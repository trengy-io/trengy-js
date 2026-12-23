/** Refusal codes documented in API v1. New codes may appear: never treat this list as complete. */
export const ERROR_CODES = [
  'insufficient_balance',
  'invalid_address',
  'receiver_not_activated',
  'invalid_resource_value',
  'invalid_rent_duration',
  'invalid_client_order_id',
  'invalid_request',
  'system_inactive',
  'address_change_too_soon',
  'forbidden',
  'recipient_not_allowed',
  'key_daily_limit',
  'idempotency_conflict',
  'price_changed',
  'rate_limited',
  'check_unavailable',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number] | (string & {});

/**
 * Base class of the errors this library throws about the API and the network.
 * Wrong arguments are a `TypeError`, thrown before anything is sent.
 */
export class TrengyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export interface ApiErrorInit {
  status: number;
  code: string | null;
  message: string;
  requestId: string | null;
  retryAfter: number | null;
  details: Record<string, unknown> | null;
}

/**
 * The API answered with an error status (or a read method got something that is not JSON).
 * For `createOrder`/`createOrders` it means that every attempt of this call was refused, so this call
 * charged nothing; an answer that does not prove it is a `PurchaseOutcomeUnknownError` instead.
 * Branch on `status` and `code`; `message` is for people and may change.
 */
export class ApiError extends TrengyError {
  /** HTTP status. */
  readonly status: number;
  /** Refusal code such as `insufficient_balance`; `null` when the body has none (401, 404, malformed body, plain text). */
  readonly code: string | null;
  /** The `X-Request-Id` header (or `requestId` of the body): give it to support. */
  readonly requestId: string | null;
  /** Seconds from `Retry-After`, when the answer had it. */
  readonly retryAfter: number | null;
  /** The parsed JSON body of the refusal, when it was a JSON object. */
  readonly details: Record<string, unknown> | null;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId;
    this.retryAfter = init.retryAfter;
    this.details = init.details;
  }
}

/** 400: the request was refused, nothing charged. */
export class BadRequestError extends ApiError {}
/** 401: no key, a wrong or revoked key. */
export class AuthenticationError extends ApiError {}
/** 403: `forbidden` (read-only key) or `recipient_not_allowed`. */
export class PermissionDeniedError extends ApiError {}
/** 404: no such order (or a TRX transfer that is not seen yet). */
export class NotFoundError extends ApiError {}
/** 409: `idempotency_conflict` or `price_changed`, nothing charged. */
export class ConflictError extends ApiError {}
/** 429: `rate_limited`; see `retryAfter`. */
export class RateLimitError extends ApiError {}
/** 5xx: `system_inactive`, `check_unavailable` or a server problem. */
export class ServiceUnavailableError extends ApiError {}

/**
 * A read method got no answer: the connection failed or timed out on every attempt.
 * Purchases never throw it: see `PurchaseOutcomeUnknownError`.
 */
export class ApiConnectionError extends TrengyError {}

/**
 * A purchase (`createOrder`, `createOrders`, `buyAndWait`) may or may not have been charged.
 * At least one attempt may have reached Trengy (a lost connection, a timeout, 500/502/504, a 503 without
 * a documented code, an unreadable confirmation), and no later answer proved the outcome.
 * A refusal after such an attempt does not prove "nothing charged" either.
 * Repeat the same purchase with the same `clientOrderId` and the same parameters (it never charges twice),
 * or find the order with `listOrders()`. Never buy again with a new `clientOrderId`.
 */
export class PurchaseOutcomeUnknownError extends TrengyError {
  /** The `clientOrderId` of the purchase: repeat with it. */
  readonly clientOrderId: string;
  /** HTTP status of the last answer; `null` when the last attempt got no answer. */
  readonly status: number | null;
  /** Refusal code of the last answer, or `null`. */
  readonly code: string | null;
  /** `X-Request-Id` of the last answer, or `null`. */
  readonly requestId: string | null;
  constructor(
    message: string,
    clientOrderId: string,
    last: { status: number | null; code: string | null; requestId: string | null },
  ) {
    super(message);
    this.clientOrderId = clientOrderId;
    this.status = last.status;
    this.code = last.code;
    this.requestId = last.requestId;
  }
}

/**
 * The order was accepted but did not reach a final status in time.
 * This is NOT "not bought": the order exists and may still be delivered.
 */
export class WaitTimeoutError extends TrengyError {
  readonly orderId: number;
  readonly clientOrderId: string | null;
  readonly lastStatus: string | null;
  constructor(message: string, orderId: number, clientOrderId: string | null, lastStatus: string | null) {
    super(message);
    this.orderId = orderId;
    this.clientOrderId = clientOrderId;
    this.lastStatus = lastStatus;
  }
}

/**
 * The order was accepted, then checking its status failed with an error that waiting does not fix
 * (for example 401 after the key was revoked). This is NOT "not bought": the order exists.
 * `cause` is the error of the status check.
 */
export class OrderCheckFailedError extends TrengyError {
  readonly orderId: number;
  readonly clientOrderId: string | null;
  readonly lastStatus: string | null;
  constructor(
    message: string,
    orderId: number,
    clientOrderId: string | null,
    lastStatus: string | null,
    cause: TrengyError,
  ) {
    super(message, { cause });
    this.orderId = orderId;
    this.clientOrderId = clientOrderId;
    this.lastStatus = lastStatus;
  }
}

export function errorClassFor(status: number): new (init: ApiErrorInit) => ApiError {
  if (status === 400) return BadRequestError;
  if (status === 401) return AuthenticationError;
  if (status === 403) return PermissionDeniedError;
  if (status === 404) return NotFoundError;
  if (status === 409) return ConflictError;
  if (status === 429) return RateLimitError;
  if (status >= 500) return ServiceUnavailableError;
  return ApiError;
}
