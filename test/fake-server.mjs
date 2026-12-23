// A fake Trengy API for tests. It keeps orders in memory and charges a balance,
// so tests can count charges. `plan` forces answers or dropped connections:
//   { method, path, status, json | text, headers }  - a forced answer
//   { method, path, drop: true }                    - close the connection, nothing done
//   { method, path, dropAfterAccept: true }         - do the work (charge), then close without an answer
//   { method, path, partialBody: true }             - do the work, send 200 headers and half a body, then close
//   { ..., delayMs, hold: Promise }                 - wait before answering
import { createServer } from 'node:http';

// A synthetic marker, not a real key format.
export const TEST_KEY = 'TEST-KEY-not-a-real-key-0123456789';
export const ADDRESS = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';

export async function startFakeServer() {
  const state = {
    requests: [],
    plan: [],
    orders: new Map(),
    byClientOrderId: new Map(),
    charges: 0,
    nextId: 1000,
    price: 38,
    balanceSun: 100_000_000,
    statusSequence: ['Created', 'Pending', 'ResourcesDelegated'],
    leakKeyInErrors: false,
    echoKey: false,
  };

  const send = (res, status, payload, headers = {}) => {
    const isText = typeof payload === 'string';
    const all = {
      'Content-Type': isText ? 'text/plain' : headers['Content-Type'] ?? 'application/json',
      'X-Request-Id': `req-${state.requests.length}`,
      ...headers,
    };
    for (const name of Object.keys(all)) if (all[name] === null) delete all[name];
    res.writeHead(status, all);
    res.end(isText ? payload : JSON.stringify(payload));
  };

  const apiOrder = (order) => {
    const status = order.sequence[Math.min(order.polls, order.sequence.length - 1)];
    return {
    id: order.id,
    clientOrderId: order.clientOrderId,
    status,
    receiveAddress: order.receiveAddress,
    resourceValue: order.resourceValue,
    rentDurationInHours: 1,
    chargedInSun: order.chargedInSun,
    delegationHash: status === 'ResourcesDelegated' ? 'd'.repeat(64) : null,
    created: '2026-12-23T10:00:00.000Z',
    updated: '2026-12-23T10:00:05.000Z',
    someFutureField: 'ignored by clients',
    };
  };

  const createOne = (receiveAddress, resourceValue, clientOrderId) => {
    const chargedInSun = resourceValue * state.price;
    state.balanceSun -= chargedInSun;
    state.charges += 1;
    const order = {
      id: state.nextId++,
      clientOrderId,
      receiveAddress,
      resourceValue,
      chargedInSun,
      polls: 0,
      sequence: [...state.statusSequence],
    };
    state.orders.set(order.id, order);
    return order;
  };

  const route = (req, body) => {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const keyed = !(path === '/energy/info' || /^\/energy\/order\/[^/]+$/.test(path) && req.method === 'GET' && !path.startsWith('/energy/order/api'));
    if (keyed && req.headers['x-api-key'] !== TEST_KEY) {
      return [401, { type: 'https://tools.ietf.org/html/rfc9110#section-15.5.2', title: 'Unauthorized', status: 401 }, { 'Content-Type': 'application/problem+json' }];
    }
    if (req.method === 'GET' && path === '/energy/info') {
      return [200, {
        isSystemActive: true, maximumEnergyAvailable: 5000000, energyUnitPriceInSun: state.price,
        minEnergyOrderAmount: 32000, depositAddress: ADDRESS, serverTime: '2026-12-23T10:00:00.000Z',
        brandNewField: { nested: true },
        ...(url.searchParams.get('extended') === '1'
          ? { packages: [{ transfers: 1, energy: 65526, amountSun: '2490000', amountTrx: '2.49' }] }
          : {}),
      }];
    }
    let m = path.match(/^\/energy\/order\/api\/(\d+)$/);
    if (req.method === 'GET' && m) {
      const order = state.orders.get(Number(m[1]));
      if (!order) return [404, { title: 'Not Found', status: 404 }, { 'Content-Type': 'application/problem+json' }];
      const answer = apiOrder(order);
      order.polls += 1;
      return [200, answer];
    }
    m = path.match(/^\/energy\/order\/([^/]+)$/);
    if (req.method === 'GET' && m) {
      if (!/^[0-9a-f]{64}$/i.test(m[1])) return [400, 'Invalid deposit hash'];
      return [200, {
        depositHash: m[1], delegationHash: null, refundHash: null, status: 'Pending',
        created: '2026-12-23T10:00:00.000Z', executed: '2026-12-23T10:00:00.000Z',
        targetAddress: ADDRESS, depositAmount: 2.49, energyAmount: 65526,
      }];
    }
    if (req.method === 'POST' && path === '/energy/order') {
      const data = JSON.parse(body);
      const canonical = JSON.stringify(data);
      const existing = data.clientOrderId ? state.byClientOrderId.get(data.clientOrderId) : undefined;
      if (existing) {
        if (existing.canonical !== canonical) {
          return [409, { code: 'idempotency_conflict', message: 'The same clientOrderId with another body' }];
        }
        const order = state.orders.get(existing.id);
        return [200, { id: order.id, status: apiOrder(order).status, chargedInSun: order.chargedInSun, priceInSun: state.price, balance: state.balanceSun / 1e6 }];
      }
      if (data.expectedPrice !== undefined && data.expectedPrice !== state.price) {
        return [409, { code: 'price_changed', message: 'The price changed', energyUnitPriceInSun: state.price }];
      }
      if (data.resourceValue * state.price > state.balanceSun) {
        return [400, { code: 'insufficient_balance', message: 'Insufficient balance' }];
      }
      const order = createOne(data.receiveAddress, data.resourceValue, data.clientOrderId ?? null);
      if (data.clientOrderId) state.byClientOrderId.set(data.clientOrderId, { id: order.id, canonical });
      return [200, { id: order.id, status: 'Created', chargedInSun: order.chargedInSun, priceInSun: state.price, balance: state.balanceSun / 1e6 }];
    }
    if (req.method === 'POST' && path === '/energy/orders') {
      const data = JSON.parse(body);
      const canonical = JSON.stringify(data);
      const existing = state.byClientOrderId.get(`batch:${data.clientOrderId}`);
      if (existing) {
        if (existing.canonical !== canonical) return [409, { code: 'idempotency_conflict', message: 'conflict' }];
        const orders = existing.ids.map((id) => apiOrder(state.orders.get(id)));
        return [200, { orders, chargedInSun: existing.charged, priceInSun: state.price, balance: state.balanceSun / 1e6, balanceSun: String(state.balanceSun), replayed: true }];
      }
      const created = data.items.map((item) => createOne(item.receiveAddress, item.resourceValue ?? item.transfers * 65526, data.clientOrderId));
      const charged = created.reduce((sum, o) => sum + o.chargedInSun, 0);
      state.byClientOrderId.set(`batch:${data.clientOrderId}`, { ids: created.map((o) => o.id), canonical, charged });
      return [200, { orders: created.map(apiOrder), chargedInSun: charged, priceInSun: state.price, balance: state.balanceSun / 1e6, balanceSun: String(state.balanceSun), replayed: false }];
    }
    if (req.method === 'POST' && path === '/energy/quote') {
      const data = JSON.parse(body);
      const items = data.items.map((item) => {
        const resourceValue = item.resourceValue ?? item.transfers * 65526;
        return { receiveAddress: item.receiveAddress, resourceValue, transfers: item.transfers ?? null, chargedInSun: resourceValue * state.price };
      });
      return [200, { items, chargedInSun: items.reduce((s, i) => s + i.chargedInSun, 0), priceInSun: state.price }];
    }
    if (req.method === 'GET' && path === '/energy/orders') {
      const page = Number(url.searchParams.get('page') ?? 1);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const orders = [...state.orders.values()].reverse().map(apiOrder);
      return [200, { orders: orders.slice((page - 1) * limit, page * limit), page, limit, hasMore: orders.length > page * limit }];
    }
    const recharge = { address: ADDRESS, ready: true, nextChangeAllowedAt: '9999-12-31T23:59:59Z' };
    if (req.method === 'GET' && path === '/account/info') {
      return [200, { balance: state.balanceSun / 1e6, energyUnitPriceInSun: state.price, rechargeAddress: recharge }];
    }
    if (req.method === 'GET' && path === '/account/balance') return [200, { balance: state.balanceSun / 1e6 }];
    if (req.method === 'GET' && path === '/account/recharge-address') return [200, recharge];
    return [404, { title: 'Not Found', status: 404 }, { 'Content-Type': 'application/problem+json' }];
  };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      state.requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body, at: Date.now() });
      const path = new URL(req.url, 'http://x').pathname.replace(/^\/api\/v1/, '');
      const index = state.plan.findIndex((p) => p.method === req.method && (p.path instanceof RegExp ? p.path.test(path) : p.path === path));
      const step = index >= 0 ? state.plan.splice(index, 1)[0] : null;
      if (step?.drop) {
        req.socket.destroy();
        return;
      }
      let [status, payload, headers] = step?.status ? [step.status, step.json ?? step.text ?? '', { ...step.headers }] : route(req, body);
      headers = { ...headers };
      if (step?.hold) await step.hold;
      if (step?.delayMs) await new Promise((resolve) => setTimeout(resolve, step.delayMs));
      if (step?.dropAfterAccept) {
        req.socket.destroy();
        return;
      }
      if (step?.partialBody) {
        const raw = JSON.stringify(payload);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(raw.length), 'X-Request-Id': headers['X-Request-Id'] ?? `req-${state.requests.length}` });
        res.write(raw.slice(0, Math.floor(raw.length / 2)));
        setTimeout(() => req.socket.destroy(), 20);
        return;
      }
      const key = req.headers['x-api-key'];
      if (state.leakKeyInErrors && status >= 400 && payload && typeof payload === 'object') {
        payload.message = `bad key ${key}`;
      }
      if (state.echoKey && status >= 400 && payload && typeof payload === 'object') {
        payload = { ...payload, code: `code-${key}`, message: `bad key ${key}`, requestId: `body-${key}`, field: [key] };
        if (headers['X-Request-Id'] !== null) headers['X-Request-Id'] = `hdr-${key}`;
      }
      send(res, status, payload, headers);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    state,
    url: `http://127.0.0.1:${port}/api/v1`,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}
