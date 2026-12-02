const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Order = require('../models/Order');
const SystemConfig = require('../models/SystemConfig');
const { applyReconciliation } = require('../services/pancakeReconciliationService');

afterEach(() => mock.restoreAll());

test('Pancake API reconciliation is read-only for orders and money', async () => {
  const local = [{ _id: 'local-1', orderId: 'SHOPEE-1', pancake_order_id: 'remote-1' }];
  mock.method(Order, 'find', () => ({
    select() { return this; },
    async lean() { return local; },
  }));
  mock.method(Order, 'aggregate', async () => ([
    { _id: 'pending', count: 8, amount: 920500 },
    { _id: 'expected', count: 2, amount: 233980 },
  ]));
  mock.method(Order, 'bulkWrite', () => assert.fail('Read-only scan must not update orders'));
  mock.method(Order, 'updateMany', () => assert.fail('Read-only scan must not update orders'));
  mock.method(SystemConfig, 'findOneAndUpdate', async () => ({}));

  const report = await applyReconciliation([{
    id: 'remote-1', display_id: 'SHOPEE-1', status: 16, buyer_total_amount: 999999,
  }], { mode: 'test' });

  assert.equal(report.readOnly, true);
  assert.equal(report.matched, 1);
  assert.equal(report.changed, 0);
  assert.equal(report.counts.pending, 8);
  assert.equal(report.totals.expected, 233980);
});
