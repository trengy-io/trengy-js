export {
  Trengy,
  VERSION,
  DEFAULT_BASE_URL,
  API_ORDER_FINAL_STATUSES,
  DEPOSIT_ORDER_FINAL_STATUSES,
  isFinalStatus,
} from './client.js';
export type { TrengyOptions, WaitOptions, LogEvent } from './client.js';
export {
  ERROR_CODES,
  TrengyError,
  ApiError,
  BadRequestError,
  AuthenticationError,
  PermissionDeniedError,
  NotFoundError,
  ConflictError,
  RateLimitError,
  ServiceUnavailableError,
  ApiConnectionError,
  PurchaseOutcomeUnknownError,
  WaitTimeoutError,
  OrderCheckFailedError,
} from './errors.js';
export type { ErrorCode, ApiErrorInit } from './errors.js';
export type * from './types.js';
export { Trengy as default } from './client.js';
