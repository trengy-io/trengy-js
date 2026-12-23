const { test } = require('node:test');
const assert = require('node:assert/strict');
const trengy = require('../dist/cjs/index.js');

test('CommonJS build exports the client and errors', () => {
  assert.equal(typeof trengy.Trengy, 'function');
  assert.equal(trengy.default, trengy.Trengy);
  assert.equal(typeof trengy.WaitTimeoutError, 'function');
  const client = new trengy.Trengy({ apiKey: null });
  assert.equal(client.hasApiKey, false);
  assert.equal(trengy.VERSION, '0.1.0');
});
