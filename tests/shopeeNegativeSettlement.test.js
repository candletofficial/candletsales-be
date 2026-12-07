const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Order = require('../models/Order');
const FundTransaction = require('../models/FundTransaction');
const SystemConfig = require('../models/SystemConfig');
const { settleShopeeOrder } = require('../services/shopeeSettlementService');
const { applyReconciliation } = require('../services/pancakeReconciliationService');
const { markMarketplaceSettled, orderRevenueAmount } = require('../controllers/orderController');

afterEach(() => mock.restoreAll());

test('editing a Shopee order keeps signed revenue while customer sales retain their floor', () => {
  assert.equal(orderRevenueAmount({ source: 'shopee', total_price: -3000 }), -3000);
  assert.equal(orderRevenueAmount({ source: 'website', total_price: -3000 }), 0);
});

function makeOrder() {
  const order = new Order({
    orderId: 'NEGATIVE-SHOPEE', pancake_order_id: 'remote-negative', source: 'shopee',
    total_price: 0, status: 'pending', payment_status: 'pending',
    marketplace_reconciliation: { provider: 'pancake', settlement_state: 'pending', amount: 0, synced_at: new Date() },
  });
  mock.method(order, 'save', async () => { await order.validate(); return order; });
  return order;
}

test('negative settlement validates and upserts one signed debit, including retries and corrections', async () => {
  const order = makeOrder();
  const ledger = new Map();
  mock.method(FundTransaction, 'findOneAndUpdate', async (filter, update) => {
    await new FundTransaction({ type: filter.type, ...update.$set }).validate();
    ledger.set(`${filter.order_id}:${filter.type}`, update.$set);
  });
  assert.equal(await settleShopeeOrder(order, { amount: -3000 }), true);
  assert.equal(await settleShopeeOrder(order, { amount: -3000 }), false);
  assert.equal(order.total_price, -3000);
  assert.equal(order.marketplace_reconciliation.amount, -3000);
  assert.equal(order.status, 'completed');
  assert.equal(order.payment_status, 'paid');
  assert.equal(ledger.size, 1);
  assert.equal([...ledger.values()][0].platform_change, -3000);
  assert.equal([...ledger.values()][0].amount, 3000);
  assert.equal([...ledger.values()][0].fund_change, 0);
  assert.equal(await settleShopeeOrder(order, { amount: 0 }), true);
  assert.equal(ledger.size, 1);
  assert.equal([...ledger.values()][0].platform_change, 0);
  assert.equal(order.total_price, 0);
});

test('manual settlement accepts a negative payout and rejects invalid input', async () => {
  const order = makeOrder();
  mock.method(Order, 'findById', async () => order);
  mock.method(FundTransaction, 'findOneAndUpdate', async () => ({}));
  const response = () => ({ status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
  const res = response();
  await markMarketplaceSettled({ params: { id: order.id }, body: { amount: -3000 } }, res, error => { throw error; });
  assert.equal(res.code, 200);
  assert.equal(order.marketplace_reconciliation.provider, 'shopee_manual');
  assert.equal(order.total_price, -3000);
  const invalid = response();
  await markMarketplaceSettled({ params: { id: order.id }, body: { amount: 'invalid' } }, invalid, error => { throw error; });
  assert.equal(invalid.code, 400);
});

test('Pancake refreshes a pending negative payout without debiting, then settles it once', async () => {
  const order = makeOrder();
  mock.method(Order, 'find', () => ({ select: async () => [order] }));
  mock.method(Order, 'aggregate', async () => []);
  mock.method(SystemConfig, 'findOneAndUpdate', async () => ({}));
  const ledger = mock.method(FundTransaction, 'findOneAndUpdate', async () => ({}));
  const remote = { id: 'remote-negative', money_to_collect: -3000, status: 3 };
  await applyReconciliation([remote]);
  assert.equal(order.total_price, -3000);
  assert.equal(order.marketplace_reconciliation.amount, -3000);
  assert.equal(order.status, 'pending');
  assert.equal(ledger.mock.callCount(), 0);
  assert.equal((await applyReconciliation([{ ...remote, status: 16 }])).changed, 1);
  assert.equal(order.status, 'completed');
  assert.equal(ledger.mock.calls[0].arguments[1].$set.platform_change, -3000);
  assert.equal((await applyReconciliation([{ ...remote, status: 16 }])).changed, 0);
});
