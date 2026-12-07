const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Order = require('../models/Order');
const FundTransaction = require('../models/FundTransaction');
const SystemConfig = require('../models/SystemConfig');
const { applyReconciliation } = require('../services/pancakeReconciliationService');

afterEach(() => mock.restoreAll());

test('documented order reconciliation field settles delivered orders without paid_at', async () => {
  const order = {
    _id: 'paid-order', orderId: 'PAID-API', pancake_order_id: 'paid-remote', source: 'shopee',
    status: 'pending', payment_status: 'pending', delivery_status: 'delivered', total_price: 106545,
    marketplace_reconciliation: { provider: 'pancake', settlement_state: 'pending', amount: 106545 },
    async save() { return this; },
  };
  mock.method(Order, 'find', () => ({ select: async () => [order] }));
  mock.method(Order, 'aggregate', async () => []);
  mock.method(SystemConfig, 'findOneAndUpdate', async () => ({}));
  const ledger = mock.method(FundTransaction, 'findOneAndUpdate', async () => ({}));
  const remote = { id: 'paid-remote', status: 3, money_to_collect: 106545, reconciliation: { status_reconciliation: 'paid' } };
  assert.equal((await applyReconciliation([remote])).changed, 1);
  assert.equal(order.payment_status, 'paid');
  assert.equal(order.marketplace_reconciliation.settlement_state, 'settled');
  assert.equal(ledger.mock.calls[0].arguments[1].$set.platform_change, 106545);
  assert.equal((await applyReconciliation([remote])).changed, 0);
});

test('COMPLETED recognizes the Shopee payout and repeated sync does not double credit', async () => {
  const order = {
    _id: 'local-display', orderId: '2612030A3GD636', pancake_order_id: 'remote-display', source: 'shopee',
    status: 'pending', payment_status: 'pending', total_price: 106545,
    marketplace_reconciliation: { provider: 'pancake', settlement_state: 'pending', amount: 106545 },
    async save() { return this; },
  };
  mock.method(Order, 'find', () => ({ select: async () => [order] }));
  mock.method(Order, 'aggregate', async () => []);
  mock.method(SystemConfig, 'findOneAndUpdate', async () => ({}));
  const ledger = new Map();
  mock.method(FundTransaction, 'findOneAndUpdate', async (filter, update) => {
    ledger.set(`${filter.order_id}:${filter.type}`, update.$set);
  });
  const remote = { id: 'remote-display', status: 3, histories: [{ shopee_status: { new: 'COMPLETED' } }] };
  assert.equal((await applyReconciliation([remote])).changed, 1);
  assert.equal((await applyReconciliation([remote])).changed, 0);
  assert.equal(order.marketplace_reconciliation.shopee_status, 'COMPLETED');
  assert.equal(order.marketplace_reconciliation.settlement_state, 'settled');
  assert.equal(order.payment_status, 'paid');
  assert.equal(order.status, 'completed');
  assert.equal(order.total_price, 106545);
  assert.equal(ledger.size, 1);
  assert.equal([...ledger.values()][0].platform_change, 106545);
});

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

test('a paid reconciliation session settles its matching Shopee order', async () => {
  const local = [{
    _id: 'local-2', orderId: 'SHOPEE-2', pancake_order_id: 'remote-2', pancake_system_id: 'system-2', source: 'shopee',
    status: 'pending', payment_status: 'pending', total_price: 120000,
    marketplace_reconciliation: { provider: 'pancake', settlement_state: 'pending', amount: 120000 },
    async save() { return this; },
  }];
  mock.method(Order, 'find', () => ({ async select() { return local; } }));
  mock.method(Order, 'aggregate', async () => ([]));
  mock.method(FundTransaction, 'findOneAndUpdate', async () => ({}));
  mock.method(SystemConfig, 'findOneAndUpdate', async () => ({}));

  const report = await applyReconciliation([], {
    mode: 'test',
    reconciliationSessions: [{
      payment_status: 'paid', paid_at: '2026-12-06T10:30:00.000Z',
      orders: [{ order_id: 'system-2', result: 'succeed', cod_amount: 111058 }],
    }],
  });

  assert.equal(report.changed, 1);
  assert.equal(report.reconciliationSessions, 1);
  assert.equal(local[0].status, 'completed');
  assert.equal(local[0].marketplace_reconciliation.amount, 111058);
});

test('delivered status without a seller payout signal remains pending', async () => {
  const local = [{
    _id: 'local-3', orderId: 'SHOPEE-3', pancake_order_id: 'remote-3', source: 'shopee',
    status: 'pending', payment_status: 'pending', total_price: 105745,
    marketplace_reconciliation: { provider: 'pancake', settlement_state: 'pending', amount: 105745 },
    async save() { return this; },
  }];
  mock.method(Order, 'find', () => ({ async select() { return local; } }));
  mock.method(Order, 'aggregate', async () => ([]));
  mock.method(FundTransaction, 'findOneAndUpdate', async () => ({}));
  mock.method(SystemConfig, 'findOneAndUpdate', async () => ({}));

  const report = await applyReconciliation([{ id: 'remote-3', status: 3 }], { mode: 'test' });

  assert.equal(report.matched, 1);
  assert.equal(report.changed, 0);
  assert.equal(local[0].status, 'pending');
});

test('a reconciliation mismatch never settles the order', async () => {
  const local = [{
    _id: 'local-4', orderId: 'SHOPEE-4', pancake_system_id: 'system-4', source: 'shopee',
    status: 'pending', payment_status: 'pending', total_price: 500000,
    marketplace_reconciliation: { provider: 'pancake', settlement_state: 'pending', amount: 500000 },
    async save() { return this; },
  }];
  mock.method(Order, 'find', () => ({ async select() { return local; } }));
  mock.method(Order, 'aggregate', async () => ([]));
  mock.method(SystemConfig, 'findOneAndUpdate', async () => ({}));

  const report = await applyReconciliation([], {
    reconciliationSessions: [{
      payment_status: 'paid',
      orders: [{ order_id: 'system-4', result: 'mismatch', cod_amount: 500000 }],
    }],
  });

  assert.equal(report.changed, 0);
  assert.equal(local[0].status, 'pending');
  assert.equal(report.differences[0].type, 'reconciliation_mismatch');
});
