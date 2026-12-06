const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Order = require('../models/Order');
const FundTransaction = require('../models/FundTransaction');
const { markMarketplaceSettled } = require('../controllers/orderController');

afterEach(() => mock.restoreAll());

const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});
const fail = error => { throw error; };

const shopeeOrder = (overrides = {}) => ({
  _id: 'order-1',
  orderId: '261202T42CC9H1',
  source: 'shopee',
  status: 'pending',
  delivery_status: 'delivered',
  payment_status: 'pending',
  total_price: 120000,
  marketplace_reconciliation: {
    provider: 'pancake',
    settlement_state: 'expected',
    amount: 113440,
    synced_at: new Date(),
  },
  async save() { return this; },
  ...overrides,
});

test('manual Shopee settlement records the verified payout idempotently', async () => {
  const order = shopeeOrder();
  mock.method(Order, 'findById', async () => order);
  const ledger = mock.method(FundTransaction, 'findOneAndUpdate', async (filter, update, options) => {
    assert.deepEqual(filter, { order_id: 'order-1', type: 'order_revenue' });
    assert.equal(update.$set.amount, 113440);
    assert.equal(update.$set.platform_change, 113440);
    assert.equal(update.$set.source, 'shopee');
    assert.equal(options.upsert, true);
    return update.$set;
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = response();
    await markMarketplaceSettled({ params: { id: order._id }, body: { amount: 113440 }, user: { username: 'Admin' } }, res, fail);
    assert.equal(res.statusCode, 200);
  }

  assert.equal(order.status, 'completed');
  assert.equal(order.payment_status, 'paid');
  assert.equal(order.revenue_account, 'shopee');
  assert.equal(order.marketplace_reconciliation.settlement_state, 'settled');
  assert.equal(order.marketplace_reconciliation.amount, 113440);
  assert.equal(ledger.mock.callCount(), 2);
});

test('cancelled or returned marketplace orders cannot be marked as paid', async () => {
  const ledger = mock.method(FundTransaction, 'findOneAndUpdate', async () => assert.fail('No revenue should be written'));
  for (const status of ['cancelled', 'returned']) {
    mock.method(Order, 'findById', async () => shopeeOrder({ status }));
    const res = response();
    await markMarketplaceSettled({ params: { id: 'order-1' }, body: { amount: 113440 } }, res, fail);
    assert.equal(res.statusCode, 400);
    mock.restoreAll();
  }
  assert.equal(ledger.mock.callCount(), 0);
});

test('Shopee payout for a seeding order still credits the Shopee account', async () => {
  const order = shopeeOrder({ is_seeding: true, seeding_cost: 50000 });
  mock.method(Order, 'findById', async () => order);
  mock.method(FundTransaction, 'findOneAndUpdate', async (filter, update) => {
    assert.deepEqual(filter, { order_id: 'order-1', type: 'order_revenue' });
    assert.equal(update.$set.fund_change, 0);
    assert.equal(update.$set.platform_change, 113440);
    assert.match(update.$set.note, /Shopee thanh toán đơn seeding/);
    return update.$set;
  });

  const res = response();
  await markMarketplaceSettled(
    { params: { id: order._id }, body: { amount: 113440 }, user: { username: 'Admin' } },
    res,
    fail,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(order.is_seeding, true);
  assert.equal(order.seeding_cost, 50000);
  assert.equal(order.payment_status, 'paid');
  assert.equal(order.revenue_account, 'shopee');
});
