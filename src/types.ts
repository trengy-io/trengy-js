/**
 * Types of the Trengy API v1 (https://trengy.io/api/v1/openapi.json).
 *
 * The API only adds fields in v1, so every response type allows extra keys:
 * a new field is never an error.
 */

/** Order status. Unknown values are possible: treat them as not final. */
export type OrderStatus =
  | 'Created'
  | 'Pending'
  | 'ResourcesDelegated'
  | 'Refunded'
  | 'AmountNotMatched'
  | 'RecipientNotActivated'
  | 'Failed'
  | (string & {});

/** GET /energy/info */
export interface EnergyInfo {
  isSystemActive: boolean;
  maximumEnergyAvailable: number;
  energyUnitPriceInSun: number;
  minEnergyOrderAmount: number;
  depositAddress: string | null;
  serverTime: string;
  [extra: string]: unknown;
}

/** GET /energy/order/{depositHash} */
export interface DepositOrder {
  depositHash: string;
  delegationHash: string | null;
  refundHash: null;
  status: OrderStatus;
  created: string;
  executed: string;
  targetAddress: string | null;
  depositAmount: number;
  energyAmount: number;
  [extra: string]: unknown;
}

/** Body of POST /energy/order. `clientOrderId` is required by this library. */
export interface CreateOrderRequest {
  receiveAddress: string;
  resourceValue: number;
  clientOrderId: string;
  rentDurationInHours?: 1;
  expectedPrice?: number;
}

/** Answer of POST /energy/order */
export interface CreateOrderResponse {
  id: number;
  status: OrderStatus;
  chargedInSun: number;
  priceInSun: number;
  balance: number;
  [extra: string]: unknown;
}

/** GET /energy/order/api/{id}; also an item of batch answers and of the order list. */
export interface ApiOrder {
  id: number;
  clientOrderId: string | null;
  status: OrderStatus;
  receiveAddress: string;
  resourceValue: number;
  rentDurationInHours: number;
  chargedInSun: number;
  delegationHash: string | null;
  created: string;
  updated: string;
  [extra: string]: unknown;
}

/** GET /account/recharge-address */
export interface RechargeAddress {
  address: string | null;
  ready: boolean;
  nextChangeAllowedAt: string;
  [extra: string]: unknown;
}

/** GET /account/info */
export interface AccountInfo {
  balance: number;
  energyUnitPriceInSun: number;
  rechargeAddress: RechargeAddress;
  [extra: string]: unknown;
}

/** GET /account/balance */
export interface AccountBalance {
  balance: number;
  [extra: string]: unknown;
}

/** One recipient of a batch or a quote: give `resourceValue` or `transfers`. */
export interface BatchItem {
  receiveAddress: string;
  resourceValue?: number;
  transfers?: number;
}

/** Body of POST /energy/orders. `clientOrderId` is required by this library. */
export interface BatchRequest {
  items: BatchItem[];
  clientOrderId: string;
  rentDurationInHours?: 1;
  expectedPrice?: number;
}

/** Body of POST /energy/quote. */
export interface QuoteRequest {
  items: BatchItem[];
  rentDurationInHours?: 1;
}

/** Answer of POST /energy/orders */
export interface OrdersResponse {
  orders: ApiOrder[];
  chargedInSun: number;
  priceInSun: number;
  balance: number;
  balanceSun: string;
  replayed: boolean;
  [extra: string]: unknown;
}

/** GET /energy/orders */
export interface OrdersPage {
  orders: ApiOrder[];
  page: number;
  limit: number;
  hasMore: boolean;
  [extra: string]: unknown;
}

/** One item of a quote answer. */
export interface QuoteItem {
  receiveAddress: string;
  resourceValue: number;
  transfers: number | null;
  chargedInSun: number;
  [extra: string]: unknown;
}

/** Answer of POST /energy/quote */
export interface QuoteResponse {
  items: QuoteItem[];
  chargedInSun: number;
  priceInSun: number;
  [extra: string]: unknown;
}

/** Body of a refusal: `{code, message}` plus optional details. */
export interface BusinessError {
  code: string;
  message: string;
  [extra: string]: unknown;
}
