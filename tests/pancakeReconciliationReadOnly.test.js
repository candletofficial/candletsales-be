const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Order = require('../models/Order');
const FundTransaction = require('../models/FundTransaction');
const SystemConfig = require('../models/SystemConfig');
const { applyReconciliation } = require('../services/pancakeReconciliationService');

afterEach(() => mock.restoreAll());

test('Pancake API reconciliation settles status 16 orders missed by the webhook', async () => {
  const local = [{
    _id: 'local-1', orderId: 'SHOPEE-1', pancake_order_id: 'remote-1', source: 'shopee',
    status: 'pending', payment_status: 'pending', total_price: 900000,
    marketplace_reconciliation: { provider: 'pancake', settlement_state: 'pending', amount: 900000 },
    async save() { return this; },
  }];
  mock.method(Order, 'find', () => ({
    async select() { return local; },
  }));
  mock.method(Order, 'aggregate', async () => ([
    { _id: 'pending', count: 8, amount: 920500 },
    { _id: 'expected', count: 2, amount: 233980 },
  ]));
  mock.method(FundTransaction, 'findOneAndUpdate', async () => ({}));
  mock.method(SystemConfig, 'findOneAndUpdate', async () => ({}));

  const report = await applyReconciliation([{
    id: 'remote-1', display_id: 'SHOPEE-1', status: 16, buyer_total_amount: 999999,
  }], { mode: 'test' });

  assert.equal(report.readOnly, false);
  assert.equal(report.matched, 1);
  assert.equal(report.changed, 1);
  assert.equal(local[0].status, 'completed');
  assert.equal(local[0].marketplace_reconciliation.settlement_state, 'settled');
  assert.equal(local[0].marketplace_reconciliation.amount, 999999);
  assert.equal(report.counts.pending, 8);
  assert.equal(report.totals.expected, 233980);
});
