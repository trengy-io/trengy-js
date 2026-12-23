import {
  ApiConnectionError,
  ApiError,
  OrderCheckFailedError,
  PurchaseOutcomeUnknownError,
  TrengyError,
  WaitTimeoutError,
  errorClassFor,
} from './errors.js';
import type {
  AccountBalance,
  AccountInfo,
  ApiOrder,
  BatchItem,
  BatchRequest,
  CreateOrderRequest,
  CreateOrderResponse,
  DepositOrder,
  EnergyInfo,
  OrdersPage,
  OrdersResponse,
  QuoteRequest,
  QuoteResponse,
  RechargeAddress,
} from './types.js';

export const VERSION = '0.1.0';
export const DEFAULT_BASE_URL = 'https://trengy.io/api/v1';

/** Final statuses of an order bought from the balance. */
export const API_ORDER_FINAL_STATUSES: readonly string[] = ['ResourcesDelegated', 'Refunded'];
/** Final statuses of an order bought by a TRX transfer. */
export const DEPOSIT_ORDER_FINAL_STATUSES: readonly string[] = [
  'ResourcesDelegated',
  'Refunded',
  'AmountNotMatched',
  'RecipientNotActivated',
  'Failed',
];

/**
 * Whether a status is final. Unknown statuses are never final.
 * `kind` is `api` for orders bought from the balance, `deposit` for TRX transfers.
 */
export function isFinalStatus(status: string, kind: 'api' | 'deposit' = 'api'): boolean {
  return (kind === 'api' ? API_ORDER_FINAL_STATUSES : DEPOSIT_ORDER_FINAL_STATUSES).includes(status);
}


/** What the logger receives. It never contains the API key or request headers. */
export interface LogEvent {
  event: 'response' | 'retry' | 'connection_error';
  method: string;
  path: string;
  attempt: number;
  status?: number;
  code?: string | null;
  requestId?: string | null;
  delayMs?: number;
  message?: string;
}

export interface TrengyOptions {
  /**
   * API key. Without this option the `TRENGY_API_KEY` environment variable is used, but only with the
   * default `https://trengy.io` address: for another `baseUrl` pass the key here. Open methods work without it.
   */
  apiKey?: string | null;
  /** Defaults to `https://trengy.io/api/v1`. Only https is allowed, except for localhost. */
  baseUrl?: string;
  /** The longest time of one HTTP request, answer body included, ms. Default 20000. */
  timeoutMs?: number;
  /** Automatic repeats after a connection failure, 429 or 503: a whole number from 0 to 10. Default 2. */
  maxRetries?: number;
  /** The longest pause before a repeat, ms; a longer `Retry-After` is returned as an error. Default 60000. */
  maxRetryDelayMs?: number;
  /** Your own fetch implementation. */
  fetch?: typeof fetch;
  /** Called for every answer, repeat and connection failure. */
  logger?: (event: LogEvent) => void;
}

export interface WaitOptions {
  /**
   * How long to wait for the final status, ms, counted from the start of the waiting (for `buyAndWait`:
   * after the purchase is accepted). It bounds the status requests and the pauses together. Default 300000.
   */
  timeoutMs?: number;
  /** Pause between status requests, ms. Default 3000. */
  pollIntervalMs?: number;
}

/**
 * What `buyAndWait` returns: the order in `ResourcesDelegated` or `Refunded`. When the purchase answer itself already
 * carried a final status (a repeat of a finished order), that answer is returned as it is, without a status request:
 * it has no `delegationHash`, ask `getOrder(id)` for it.
 */
export type BuyAndWaitResult = ApiOrder | CreateOrderResponse;

type RetryPolicy = 'read' | 'purchase';

interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  auth: boolean;
  retry: RetryPolicy;
  clientOrderId?: string;
  /** Purchases: whether a 2xx answer is a readable confirmation. */
  confirms?: (data: unknown) => boolean;
  /** Overrides of the client settings for one call. */
  timeoutMs?: number;
  maxRetries?: number;
}

interface Answer {
  status: number | null;
  code: string | null;
  requestId: string | null;
}

const DEPOSIT_HASH = /^[0-9a-fA-F]{64}$/;
const DEFAULT_ORIGIN = new URL(DEFAULT_BASE_URL).origin;
/**
 * Refusals of a purchase (POST /energy/order and /energy/orders) the contract documents, so the attempt charged
 * nothing: 'status' - by the HTTP status alone; a list - only an application/json body with one of these codes for
 * this status. 400 is also a validation problem: application/problem+json with no code, whose `errors` is a
 * non-empty object of string arrays. Anything else may have been charged. The same table is in trengy-python and trengy-php.
 */
const PURCHASE_REFUSALS: Readonly<Record<number, 'status' | readonly string[]>> = {
  400: ['insufficient_balance', 'invalid_address', 'receiver_not_activated', 'invalid_resource_value', 'invalid_rent_duration', 'invalid_client_order_id', 'key_daily_limit', 'invalid_request'],
  401: 'status',
  403: ['forbidden', 'recipient_not_allowed'],
  409: ['idempotency_conflict', 'price_changed'],
  429: ['rate_limited'],
  503: ['system_inactive', 'check_unavailable'],
};
const MIN_RESOURCE_VALUE = 32_000;
const MIN_KEY_LENGTH = 16;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const now = () => performance.now();

function processEnv(): Record<string, string | undefined> {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}

function parseRetryAfter(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

function backoffMs(attempt: number): number {
  const base = Math.min(8000, 500 * 2 ** attempt);
  return Math.round(base * (0.5 + Math.random() / 2));
}

function isInteger(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The media type of a Content-Type header, lower case and without parameters. */
function mediaTypeOf(header: string | null): string {
  return ((header ?? '').split(';')[0] ?? '').trim().toLowerCase();
}

/** `errors` of a validation problem: a non-empty object whose every value is an array of strings. */
function isValidationErrors(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const lists = Object.values(value);
  return lists.length > 0 && lists.every((list) => Array.isArray(list) && list.every((item) => typeof item === 'string'));
}

/**
 * Whether an answer to a purchase is a refusal the contract documents, by status, code and form together
 * (see PURCHASE_REFUSALS), so the attempt charged nothing. Anything else may have been charged.
 */
function isDocumentedRefusal(status: number, mediaType: string, object: Record<string, unknown> | null, code: string | null): boolean {
  const allowed = PURCHASE_REFUSALS[status];
  if (allowed === undefined) return false;
  if (allowed === 'status') return true;
  if (object === null) return false;
  if (mediaType === 'application/json') return code !== null && allowed.includes(code);
  return status === 400 && mediaType === 'application/problem+json' && object.code === undefined && isValidationErrors(object.errors);
}

/** Order number of an answer: a whole number from 1 within the safe range (17.0 is 17), otherwise null. */
function orderIdOf(value: unknown): number | null {
  return isInteger(value, 1) ? value : null;
}

function requireClientOrderId(value: unknown): string {
  // Length in UTF-16 code units: never more than the number of characters, so it fits either way of counting.
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
    throw new TypeError(
      'clientOrderId is required: a string of 1 to 64 characters (UTF-16 code units), unique in your account. ' +
        'A repeat with the same clientOrderId returns the same order and does not charge again.',
    );
  }
  return value;
}

function requireInteger(name: string, value: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (!isInteger(value, min) || value > max) {
    throw new TypeError(`${name} must be a whole number from ${min}${max === Number.MAX_SAFE_INTEGER ? '' : ` to ${max}`}`);
  }
  return value;
}

function requireRentDuration(value: unknown): 1 {
  if (value != null && value !== 1) throw new TypeError('rentDurationInHours can only be 1');
  return 1;
}

function requireAddress(name: string, value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new TypeError(`${name} is required: a TRON address`);
  return value;
}

/** Items of a batch or a quote: 1 to 20, each with an address and exactly one of resourceValue and transfers, the same one for all. */
function requireItems(items: unknown): BatchItem[] {
  if (!Array.isArray(items) || items.length === 0 || items.length > 20) {
    throw new TypeError('items must be an array of 1 to 20 recipients');
  }
  const copy = items.map((item: unknown, index): BatchItem => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new TypeError(`items[${index}] must be an object`);
    }
    // null is "not given", the same as a missing field.
    const { receiveAddress, resourceValue, transfers } = item as Record<string, unknown>;
    requireAddress(`items[${index}].receiveAddress`, receiveAddress);
    if ((resourceValue == null) === (transfers == null)) {
      throw new TypeError(`items[${index}] needs exactly one of resourceValue and transfers`);
    }
    if (resourceValue != null) requireInteger(`items[${index}].resourceValue`, resourceValue, MIN_RESOURCE_VALUE);
    if (transfers != null) requireInteger(`items[${index}].transfers`, transfers, 1, 30);
    const copy: Record<string, unknown> = { ...(item as Record<string, unknown>) };
    if (resourceValue == null) delete copy.resourceValue;
    if (transfers == null) delete copy.transfers;
    return copy as unknown as BatchItem;
  });
  if (new Set(copy.map((item) => item.transfers === undefined)).size > 1) {
    throw new TypeError('use transfers for every item or resourceValue for every item');
  }
  return copy;
}

function isOrderSummary(value: unknown): boolean {
  return isPlainObject(value) && orderIdOf(value.id) !== null && typeof value.status === 'string';
}

/** Whether an answer of POST /energy/order is a readable confirmation of an accepted order. */
function confirmsOrder(data: unknown): boolean {
  return isOrderSummary(data) && isInteger((data as Record<string, unknown>).chargedInSun, 0);
}

/** Whether an answer of POST /energy/orders confirms one accepted order per item: `orders` must be a JSON array. */
function confirmsBatch(count: number): (data: unknown) => boolean {
  return (data) => {
    if (!isPlainObject(data)) return false;
    const { orders, chargedInSun } = data;
    return Array.isArray(orders) && orders.length === count && orders.every(isOrderSummary) && isInteger(chargedInSun, 0);
  };
}

/** Any sign that Node may send requests through a proxy from the environment. */
function envProxyMayBeOn(env: Record<string, string | undefined>): boolean {
  const execArgv = (globalThis as { process?: { execArgv?: string[] } }).process?.execArgv ?? [];
  return (
    (env.NODE_USE_ENV_PROXY ?? '') !== '' ||
    execArgv.some((arg) => arg.startsWith('--use-env-proxy')) ||
    (env.NODE_OPTIONS ?? '').includes('--use-env-proxy')
  );
}

function waitSettings(options: WaitOptions | null | undefined): { timeoutMs: number; intervalMs: number } {
  const timeoutMs = options?.timeoutMs ?? 300_000;
  const intervalMs = options?.pollIntervalMs ?? 3000;
  for (const [name, value] of [['timeoutMs', timeoutMs], ['pollIntervalMs', intervalMs]] as const) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`${name} must be a finite number of milliseconds, 0 or more`);
    }
  }
  return { timeoutMs, intervalMs };
}

/** Client of the Trengy API. */
export class Trengy {
  readonly #apiKey: string | null;
  readonly #keyIgnored: boolean;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #maxRetryDelayMs: number;
  readonly #fetch: typeof fetch;
  readonly #logger: ((event: LogEvent) => void) | null;

  constructor(options: TrengyOptions = {}) {
    const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new TypeError('baseUrl is not a valid URL');
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
      throw new TypeError('baseUrl must use https (plain http is allowed only for localhost)');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new TypeError('baseUrl must not contain credentials, a query or a fragment');
    }

    // The key from the environment belongs to trengy.io: it is never sent to another address.
    const env = processEnv();
    const fromEnv = options.apiKey === undefined;
    const defaultOrigin = parsed.origin === DEFAULT_ORIGIN;
    const apiKey = fromEnv ? (defaultOrigin && env.TRENGY_API_KEY ? env.TRENGY_API_KEY : null) : options.apiKey;
    this.#keyIgnored = fromEnv && !defaultOrigin && Boolean(env.TRENGY_API_KEY);
    if (apiKey != null && apiKey !== '' && (typeof apiKey !== 'string' || !/^[\x21-\x7e]+$/.test(apiKey))) {
      throw new TypeError('apiKey must be a single line of visible ASCII characters (the key itself is not shown here)');
    }
    if (typeof apiKey === 'string' && apiKey !== '' && apiKey.length < MIN_KEY_LENGTH) {
      throw new TypeError(`apiKey is too short: a Trengy key has at least ${MIN_KEY_LENGTH} characters (the key itself is not shown here)`);
    }
    this.#apiKey = apiKey ? apiKey : null;

    // Plain http to localhost through a proxy would hand the key to that proxy. Node's own fetch may use a proxy
    // from the environment: on any sign of that, the client refuses before sending anything.
    if (this.#apiKey !== null && parsed.protocol === 'http:' && options.fetch === undefined && envProxyMayBeOn(env)) {
      throw new TypeError(
        'Node may send requests through a proxy from the environment (NODE_USE_ENV_PROXY or --use-env-proxy), ' +
          'and plain http would hand the API key to it: use https, or run without the environment proxy',
      );
    }

    const timeoutMs = options.timeoutMs ?? 20_000;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 1) {
      throw new TypeError('timeoutMs must be a finite number of milliseconds, at least 1');
    }
    const maxRetries = options.maxRetries ?? 2;
    if (!isInteger(maxRetries, 0) || maxRetries > 10) throw new TypeError('maxRetries must be a whole number from 0 to 10');
    const maxRetryDelayMs = options.maxRetryDelayMs ?? 60_000;
    if (typeof maxRetryDelayMs !== 'number' || !Number.isFinite(maxRetryDelayMs) || maxRetryDelayMs < 0) {
      throw new TypeError('maxRetryDelayMs must be a finite number of milliseconds, 0 or more');
    }
    this.#baseUrl = baseUrl;
    this.#timeoutMs = timeoutMs;
    this.#maxRetries = maxRetries;
    this.#maxRetryDelayMs = maxRetryDelayMs;
    const f = options.fetch ?? globalThis.fetch;
    if (typeof f !== 'function') throw new TypeError('fetch is not available: use Node.js 20 or newer');
    this.#fetch = f;
    this.#logger = options.logger ?? null;
  }

  /** Whether the client has an API key. The key itself is never exposed. */
  get hasApiKey(): boolean {
    return this.#apiKey !== null;
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  toJSON(): Record<string, unknown> {
    return { baseUrl: this.#baseUrl, hasApiKey: this.hasApiKey };
  }

  // ---- Open methods ----

  /** GET /energy/info: price, minimum, available Energy, address for buying by a TRX transfer. */
  async getEnergyInfo(options: { extended?: boolean } = {}): Promise<EnergyInfo> {
    return this.#request<EnergyInfo>('GET', '/energy/info', {
      auth: false,
      retry: 'read',
      query: { extended: options.extended ? 1 : undefined },
    });
  }

  /** GET /energy/order/{depositHash}: status of a purchase made by a TRX transfer. */
  async getDepositOrder(depositHash: string): Promise<DepositOrder> {
    if (typeof depositHash !== 'string' || !DEPOSIT_HASH.test(depositHash)) {
      throw new TypeError('depositHash must be 64 hexadecimal characters');
    }
    return this.#request<DepositOrder>('GET', `/energy/order/${depositHash.toLowerCase()}`, {
      auth: false,
      retry: 'read',
    });
  }

  // ---- Keyed methods ----

  /**
   * POST /energy/order: buys Energy from the balance. Spends money.
   * Repeats after a connection failure, 429 or 503 use the same body and the same `clientOrderId`,
   * so the order is never charged twice. Throws `PurchaseOutcomeUnknownError` when the outcome is not known.
   */
  async createOrder(request: CreateOrderRequest): Promise<CreateOrderResponse> {
    const clientOrderId = this.#clientOrderId(request?.clientOrderId);
    const body: Record<string, unknown> = {
      receiveAddress: requireAddress('receiveAddress', request.receiveAddress),
      resourceValue: requireInteger('resourceValue', request.resourceValue, MIN_RESOURCE_VALUE),
      rentDurationInHours: requireRentDuration(request.rentDurationInHours),
      clientOrderId,
    };
    if (request.expectedPrice != null) body.expectedPrice = requireInteger('expectedPrice', request.expectedPrice);
    return this.#request<CreateOrderResponse>('POST', '/energy/order', {
      auth: true,
      retry: 'purchase',
      body,
      clientOrderId,
      confirms: confirmsOrder,
    });
  }

  /** POST /energy/orders: up to 20 recipients in one purchase, all or none. Spends money. */
  async createOrders(request: BatchRequest): Promise<OrdersResponse> {
    const clientOrderId = this.#clientOrderId(request?.clientOrderId);
    const items = requireItems(request.items);
    const body: Record<string, unknown> = {
      items,
      rentDurationInHours: requireRentDuration(request.rentDurationInHours),
      clientOrderId,
    };
    if (request.expectedPrice != null) body.expectedPrice = requireInteger('expectedPrice', request.expectedPrice);
    return this.#request<OrdersResponse>('POST', '/energy/orders', {
      auth: true,
      retry: 'purchase',
      body,
      clientOrderId,
      confirms: confirmsBatch(items.length),
    });
  }

  /** POST /energy/quote: price of a purchase without buying. */
  async quote(request: QuoteRequest): Promise<QuoteResponse> {
    const items = requireItems(request?.items);
    return this.#request<QuoteResponse>('POST', '/energy/quote', {
      auth: true,
      retry: 'read',
      body: { items, rentDurationInHours: requireRentDuration(request.rentDurationInHours) },
    });
  }

  /** GET /energy/order/api/{id}: status of an order bought from the balance. */
  async getOrder(id: number): Promise<ApiOrder> {
    requireInteger('id', id);
    return this.#request<ApiOrder>('GET', `/energy/order/api/${id}`, { auth: true, retry: 'read' });
  }

  /** GET /energy/orders: history of API orders, newest first. `limit` is 1 to 100. */
  async listOrders(options: { page?: number; limit?: number } = {}): Promise<OrdersPage> {
    if (options.page != null) requireInteger('page', options.page);
    if (options.limit != null) requireInteger('limit', options.limit, 1, 100);
    return this.#request<OrdersPage>('GET', '/energy/orders', {
      auth: true,
      retry: 'read',
      query: { page: options.page ?? undefined, limit: options.limit ?? undefined },
    });
  }

  /** GET /account/info: balance, price and top-up address. */
  async getAccountInfo(): Promise<AccountInfo> {
    return this.#request<AccountInfo>('GET', '/account/info', { auth: true, retry: 'read' });
  }

  /** GET /account/balance: balance, TRX. */
  async getBalance(): Promise<AccountBalance> {
    return this.#request<AccountBalance>('GET', '/account/balance', { auth: true, retry: 'read' });
  }

  /** GET /account/recharge-address: your permanent top-up address. */
  async getRechargeAddress(): Promise<RechargeAddress> {
    return this.#request<RechargeAddress>('GET', '/account/recharge-address', { auth: true, retry: 'read' });
  }

  /**
   * Polls GET /energy/order/api/{id} until `ResourcesDelegated` or `Refunded`.
   * `timeoutMs` bounds the whole waiting: every status request and every pause; an answer that comes after the
   * deadline is not used. When it runs out: `WaitTimeoutError` (with the order number), which is not "not bought".
   * When a status request fails with an error that waiting does not fix, or answers about another order:
   * `OrderCheckFailedError` (with the order number).
   */
  async waitForOrder(id: number, options: WaitOptions = {}, clientOrderId: string | null = null): Promise<ApiOrder> {
    requireInteger('id', id);
    if (typeof clientOrderId === 'string' && this.#apiKey !== null && clientOrderId.includes(this.#apiKey)) {
      throw new TypeError('clientOrderId must not contain the API key');
    }
    return this.#wait(id, waitSettings(options), clientOrderId);
  }

  /**
   * Buys from the balance and waits for the final status.
   * Returns the order in `ResourcesDelegated` (delivered) or `Refunded` (not delivered, money back on the balance):
   * check `order.status`. When the purchase answer already has a final status (a repeat of a finished order),
   * it is returned without a status request. `options.timeoutMs` counts from the moment the purchase is accepted;
   * the purchase request itself is bounded by the client `timeoutMs` and `maxRetries`. The waiting options are
   * checked before the purchase is sent.
   */
  async buyAndWait(request: CreateOrderRequest, options: WaitOptions = {}): Promise<BuyAndWaitResult> {
    const clientOrderId = this.#clientOrderId(request?.clientOrderId);
    const wait = waitSettings(options);
    const accepted = await this.createOrder({ ...request, clientOrderId });
    if (isFinalStatus(accepted.status, 'api')) return accepted;
    return this.#wait(accepted.id, wait, clientOrderId);
  }

  async #wait(id: number, wait: { timeoutMs: number; intervalMs: number }, clientOrderId: string | null): Promise<ApiOrder> {
    const { timeoutMs, intervalMs } = wait;
    const deadline = now() + timeoutMs;
    let lastStatus: string | null = null;
    const timedOut = () => {
      const seconds = Math.round(timeoutMs / 1000);
      return new WaitTimeoutError(
        `Order ${id} was accepted but has no final status after ${seconds} s (last status: ${lastStatus ?? 'unknown'}). ` +
          `It is not "not bought": check it later with getOrder(${id}) and do not buy again with a new clientOrderId.`,
        id,
        clientOrderId,
        lastStatus,
      );
    };
    const checkFailed = (cause: TrengyError) =>
      new OrderCheckFailedError(
        `Order ${id} was accepted, but checking its status failed: ${cause.message} ` +
          `It is not "not bought": check it with getOrder(${id}) or listOrders() and do not buy again with a new clientOrderId.`,
        id,
        clientOrderId,
        lastStatus,
        cause,
      );
    for (;;) {
      const remaining = deadline - now();
      if (remaining <= 0) throw timedOut();
      let pause = intervalMs;
      let order: unknown;
      try {
        // One attempt per poll, cut at the deadline: the loop itself repeats and waits.
        order = await this.#request<unknown>('GET', `/energy/order/api/${id}`, {
          auth: true,
          retry: 'read',
          maxRetries: 0,
          timeoutMs: Math.min(this.#timeoutMs, remaining),
        });
      } catch (error) {
        const transient =
          error instanceof ApiConnectionError ||
          (error instanceof ApiError && (error.status === 429 || error.status >= 500 || error.status === 200));
        if (!transient) throw checkFailed(error instanceof TrengyError ? error : new TrengyError(String(error)));
        // Never ask again before the server allows it.
        if (error instanceof ApiError && error.retryAfter !== null) pause = Math.max(pause, error.retryAfter * 1000);
        order = undefined;
      }
      if (order !== undefined) {
        // An answer that came after the deadline is not used.
        if (now() >= deadline) throw timedOut();
        // The status belongs to this order only when the answer names this order.
        if (!isPlainObject(order) || orderIdOf(order.id) !== id) {
          throw checkFailed(new TrengyError(`the status answer is not about order ${id}.`));
        }
        if (typeof order.status === 'string') {
          lastStatus = this.#redact(order.status);
          if (isFinalStatus(order.status, 'api')) return order as unknown as ApiOrder;
        }
      }
      if (pause >= deadline - now()) throw timedOut();
      await sleep(pause);
    }
  }

  #clientOrderId(value: unknown): string {
    const clientOrderId = requireClientOrderId(value);
    if (this.#apiKey !== null && clientOrderId.includes(this.#apiKey)) {
      throw new TypeError('clientOrderId must not contain the API key');
    }
    return clientOrderId;
  }

  // ---- Transport ----

  #redact(text: string): string {
    if (!this.#apiKey) return text;
    return text.split(this.#apiKey).join('[REDACTED]');
  }

  /** A deep copy with the key removed from every string value; names of fields and numbers stay as they are. */
  #clean<T>(value: T): T {
    if (typeof value === 'string') return this.#redact(value) as T;
    if (Array.isArray(value)) return value.map((item) => this.#clean(item)) as T;
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.#clean(v)])) as T;
    }
    return value;
  }

  #log(event: LogEvent): void {
    if (!this.#logger) return;
    try {
      this.#logger(this.#clean(event));
    } catch {
      // A broken logger must not break a purchase.
    }
  }

  #unknownOutcome(clientOrderId: string, why: string, last: Answer, lastText: string): PurchaseOutcomeUnknownError {
    return new PurchaseOutcomeUnknownError(
      this.#redact(
        `Purchase with clientOrderId "${clientOrderId}": the outcome is unknown, it may have been charged. ` +
          `An attempt may have reached Trengy (${why}); the last answer: ${lastText}. ` +
          `Repeat the same purchase with the same clientOrderId and the same parameters (it never charges twice), ` +
          'or find it with listOrders(). Do not buy again with a new clientOrderId.',
      ),
      clientOrderId,
      last,
    );
  }

  async #request<T>(method: string, path: string, options: RequestOptions): Promise<T> {
    const url = new URL(this.#baseUrl + path);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': `trengy-js/${VERSION}`,
    };
    if (options.auth) {
      if (!this.#apiKey) {
        throw new TrengyError(
          `${method} ${path} needs an API key: pass apiKey` +
            (this.#keyIgnored
              ? ' (TRENGY_API_KEY is used only with https://trengy.io, not with another baseUrl).'
              : ' or set TRENGY_API_KEY.') +
            ' Create one at https://trengy.io/account/api-keys',
        );
      }
      headers['X-Api-Key'] = this.#apiKey;
    }
    // The body is serialized once: every repeat sends exactly the same bytes.
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const logPath = url.pathname + url.search;
    const purchase = options.retry === 'purchase' ? (options.clientOrderId ?? '') : null;
    const maxRetries = options.maxRetries ?? this.#maxRetries;
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;
    // Purchases: why an earlier attempt may have reached Trengy; null while every answer was a refusal.
    let mayHaveReached: string | null = null;

    for (let attempt = 0; ; attempt += 1) {
      let response: Response | null = null;
      let text: string;
      const signal = AbortSignal.timeout(Math.ceil(timeoutMs));
      try {
        response = await this.#fetch(url, { method, headers, body, redirect: 'manual', signal });
        // A body cut in the middle is a lost connection too, not a "not JSON" answer.
        text = await response.text();
      } catch (error) {
        const reason = this.#redact(error instanceof Error ? error.message : String(error));
        this.#log({ event: 'connection_error', method, path: logPath, attempt, status: response?.status, message: reason });
        // 401 is a refusal by the status alone: a body cut after it changes nothing. Any other cut body has no code read.
        if (response !== null && PURCHASE_REFUSALS[response.status] === 'status') {
          text = '';
        } else {
          // The headers that did come are kept: the status and X-Request-Id of a cut answer.
          const last: Answer = this.#clean({ status: response?.status ?? null, code: null, requestId: response?.headers.get('x-request-id') ?? null });
          const cut = response !== null ? `HTTP ${response.status}, the body was cut: ${reason}` : null;
          if (purchase !== null) mayHaveReached ??= cut ?? `connection failed: ${reason}`;
          if (attempt < maxRetries) {
            const delayMs = Math.min(backoffMs(attempt), this.#maxRetryDelayMs);
            this.#log({ event: 'retry', method, path: logPath, attempt, delayMs, message: 'connection failed' });
            await sleep(delayMs);
            continue;
          }
          if (purchase !== null) {
            throw this.#unknownOutcome(purchase, mayHaveReached ?? reason, last, cut ?? `no answer (${reason})`);
          }
          throw new ApiConnectionError(`${method} ${path}: connection failed (${cut ?? reason}).`);
        }
      }

      const requestId = response.headers.get('x-request-id');
      let data: unknown = undefined;
      try {
        data = text === '' ? undefined : JSON.parse(text);
      } catch {
        data = undefined;
      }
      const object = data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
      const code = object && typeof object.code === 'string' ? object.code : null;
      const answer: Answer = this.#clean({
        status: response.status,
        code,
        requestId: requestId ?? (object && typeof object.requestId === 'string' ? object.requestId : null),
      });
      this.#log({ event: 'response', method, path: logPath, attempt, status: response.status, code: answer.code, requestId: answer.requestId });

      if (response.status >= 200 && response.status < 300) {
        if (purchase !== null) {
          if (options.confirms?.(data)) return data as T;
          throw this.#unknownOutcome(
            purchase,
            `HTTP ${response.status} without a readable confirmation`,
            answer,
            `HTTP ${response.status}, not a confirmation of an accepted order`,
          );
        }
        if (data === undefined) {
          throw new ApiError({ ...answer, status: response.status, message: `${method} ${path}: the answer is not JSON.`, retryAfter: null, details: null });
        }
        return data as T;
      }

      const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
      if (purchase !== null && !isDocumentedRefusal(response.status, mediaTypeOf(response.headers.get('content-type')), object, code)) {
        mayHaveReached ??= `HTTP ${response.status}${answer.code ? ` ${answer.code}` : ''}`;
      }
      const retryable =
        response.status === 429 ||
        response.status === 503 ||
        (options.retry === 'read' && (response.status === 502 || response.status === 504));
      if (retryable && attempt < maxRetries) {
        const delayMs = retryAfter !== null ? retryAfter * 1000 : Math.min(backoffMs(attempt), this.#maxRetryDelayMs);
        if (delayMs <= this.#maxRetryDelayMs) {
          this.#log({ event: 'retry', method, path: logPath, attempt, status: response.status, code: answer.code, requestId: answer.requestId, delayMs });
          await sleep(delayMs);
          continue;
        }
      }

      let message: string;
      if (response.status >= 300 && response.status < 400) {
        message = `${method} ${path}: HTTP ${response.status}, redirect refused (the API key is never sent to another address).`;
      } else {
        const describe =
          (object && typeof object.message === 'string' ? object.message : null) ??
          (object && typeof object.title === 'string' ? object.title : null) ??
          (object === null && text !== '' ? text.slice(0, 200) : null);
        message =
          `${method} ${path}: HTTP ${response.status}${code ? ` ${code}` : ''}${describe ? `: ${describe}` : ''}` +
          (requestId ? ` (X-Request-Id ${requestId})` : '');
      }
      message = this.#redact(message);
      if (purchase !== null && mayHaveReached !== null) {
        throw this.#unknownOutcome(purchase, mayHaveReached, answer, message);
      }
      const ErrorClass = response.status >= 300 && response.status < 400 ? ApiError : errorClassFor(response.status);
      throw new ErrorClass({ ...answer, status: response.status, message, retryAfter, details: object ? this.#clean(object) : null });
    }
  }
}
