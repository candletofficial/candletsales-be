const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const sift = require('sift').default;
const Order = require('../models/Order');
const FundTransaction = require('../models/FundTransaction');
const ImportTicket = require('../models/ImportTicket');
const SystemConfig = require('../models/SystemConfig');
const { getSummary } = require('../controllers/fundController');

afterEach(() => mock.restoreAll());

test('settled negative Shopee payout reduces only Shopee balance; pending stays unpaid', async () => {
  const orders = [
    { source: 'shopee', status: 'completed', total_price: 100000, marketplace_reconciliation: { settlement_state: 'settled', amount: 100000 } },
    { source: 'shopee', payment_method: 'transfer', status: 'completed', total_price: -3000, marketplace_reconciliation: { settlement_state: 'settled', amount: -3000 } },
    { source: 'shopee', payment_method: 'transfer', status: 'pending', total_price: -5000, marketplace_reconciliation: { settlement_state: 'pending', amount: -5000 } },
  ];
  mock.method(Order, 'find', filter => ({ select() { return this; }, lean: async () => orders.filter(sift(filter)) }));
  mock.method(FundTransaction, 'aggregate', async () => []);
  mock.method(ImportTicket, 'aggregate', async () => []);
  mock.method(SystemConfig, 'findOne', () => ({ lean: async () => null }));
  const res = { status() { return this; }, json(body) { this.body = body; } };
  await getSummary({}, res);
  assert.equal(res.body.success, true);
  const shopee = res.body.data.platformBalances.find(account => account.platform === 'shopee');
  assert.equal(shopee.totalRevenue, 97000);
  assert.equal(shopee.availableBalance, 97000);
  assert.equal(shopee.unpaidAmount, -5000);
  assert.equal(res.body.data.totalFundBalance, 0);
  assert.equal(res.body.data.commonUnpaidAmount, 0);
});

test('unpaid Shopee balance excludes legacy completed orders and returning orders', async () => {
  const pending = total_price => ({ source: 'shopee', status: 'pending', payment_status: 'pending', total_price });
  const legacy = [99130, 99340, 100240, 96160].map(total_price => ({ source: 'shopee', total_price }));
  // The order list hydrates missing statuses with the schema's completed default.
  assert.ok(legacy.every(order => Order.hydrate(order).status === 'completed'));
  const orders = [
    ...legacy,
    ...[113440, 126685, 120540, 122950, 116035, 123280, 123280, 124090, 120540].map(pending),
    { source: 'shopee', status: 'pending', total_price: 93560 }, // Legacy, explicitly unpaid.
    { ...pending(109890), delivery_status: 'returning' },
    { ...pending(50000), payment_status: 'paid' },
    { ...pending(50000), status: 'completed' },
    { ...pending(50000), status: 'cancelled' },
    { ...pending(50000), status: 'returned' },
    { ...pending(50000), delivery_status: 'delivered' },
    { ...pending(50000), delivery_status: 'failed' },
    { ...pending(50000), is_seeding: true },
    { ...pending(50000), is_replacement: true },
  ];
  mock.method(Order, 'find', filter => ({
    select() { return this; },
    async lean() { return orders.filter(sift(filter)); },
  }));
  mock.method(FundTransaction, 'aggregate', async () => []);
  mock.method(ImportTicket, 'aggregate', async () => []);
  mock.method(SystemConfig, 'findOne', () => ({ lean: async () => null }));
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };

  await getSummary({}, res);

  assert.equal(res.body.success, true);
  assert.equal(res.body.data.platformBalances.find(account => account.platform === 'shopee').unpaidAmount, 1184400);
  assert.equal(res.body.data.totalUnpaidAmount, 1184400);
  assert.equal(res.body.data.commonUnpaidAmount, 0);
});

test('reconciled Shopee summary merges legacy expected orders into unpaid', async () => {
  const reconciled = (settlement_state, amount, extra = {}) => ({
    source: 'shopee',
    status: settlement_state === 'settled' ? 'completed' : 'pending',
    total_price: amount,
    marketplace_reconciliation: { settlement_state, amount },
    ...extra,
  });
  const orders = [
    reconciled('settled', 2048795),
    ...[117735, 113500, 107085, 113830, 113830, 124090, 120540, 109890]
      .map((amount, index) => reconciled('pending', amount, index === 7 ? { delivery_status: 'returning' } : {})),
    reconciled('expected', 120540),
    reconciled('expected', 113440),
    reconciled('closed', 93560, { status: 'returned', delivery_status: 'returned' }),
  ];
  mock.method(Order, 'find', filter => ({
    select() { return this; },
    async lean() { return orders.filter(sift(filter)); },
  }));
  mock.method(FundTransaction, 'aggregate', async () => []);
  mock.method(ImportTicket, 'aggregate', async () => []);
  mock.method(SystemConfig, 'findOne', () => ({ lean: async () => null }));
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };

  await getSummary({}, res);

  const shopee = res.body.data.platformBalances.find(account => account.platform === 'shopee');
  assert.equal(shopee.availableBalance, 2048795);
  assert.equal(shopee.unpaidAmount, 1154480);
  assert.equal(res.body.data.totalUnpaidAmount, 1154480);
  assert.equal(shopee.expectedAmount, undefined);
  assert.equal(res.body.data.totalExpectedAmount, undefined);
});

