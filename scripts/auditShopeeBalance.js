require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Order = require('../models/Order');
const FundTransaction = require('../models/FundTransaction');
const { legacyUnpaidFilter, recognizedRevenueFilter } = require('../utils/fundOrderFilters');
const { buildOrderRevenueMap } = require('../utils/carrierCodAccounts');

async function run() {
  await connectDB();
  const [allShopee, recognized, oldRecognized, withdrawn, adjustments, settlementTotals, legacyUnpaid, recentMovements] = await Promise.all([
    Order.find({ source: 'shopee' })
      .select('_id orderId status delivery_status total_price payment_method payment_status revenue_account marketplace_reconciliation')
      .lean(),
    Order.find({ ...recognizedRevenueFilter(), source: 'shopee' })
      .select('_id orderId status delivery_status total_price marketplace_reconciliation')
      .lean(),
    Order.find({
      source: 'shopee',
      $or: [
        { status: 'completed' },
        { payment_method: 'transfer', payment_status: 'paid' },
      ],
      status: { $nin: ['cancelled', 'returned'] },
      delivery_status: { $nin: ['returning', 'returned', 'failed', 'cancelled'] },
    }).select('_id orderId source status delivery_status total_price payment_method payment_status revenue_account').lean(),
    FundTransaction.aggregate([
      { $match: { type: 'revenue_withdrawal', source: 'shopee' } },
      { $group: { _id: null, amount: { $sum: '$amount' } } },
    ]),
    FundTransaction.aggregate([
      { $match: { type: 'platform_adjustment', source: 'shopee' } },
      { $group: { _id: null, amount: { $sum: '$platform_change' } } },
    ]),
    Order.aggregate([
      { $match: { source: 'shopee', 'marketplace_reconciliation.settlement_state': { $exists: true } } },
      { $group: {
        _id: '$marketplace_reconciliation.settlement_state',
        amount: { $sum: '$marketplace_reconciliation.amount' },
        count: { $sum: 1 },
      } },
    ]),
    Order.find({ ...legacyUnpaidFilter(), source: 'shopee' }).select('total_price').lean(),
    FundTransaction.find({
      source: 'shopee',
      type: { $in: ['revenue_withdrawal', 'platform_adjustment'] },
    })
      .select('type amount platform_change note createdAt')
      .sort({ createdAt: -1 })
      .limit(40)
      .lean(),
  ]);
  const recognizedIds = new Set(recognized.map(order => String(order._id)));
  const oldRecognizedIds = new Set(oldRecognized.map(order => String(order._id)));
  const [recognizedMap, oldRecognizedMap] = await Promise.all([
    buildOrderRevenueMap(recognized),
    buildOrderRevenueMap(oldRecognized),
  ]);
  const excludedCompleted = allShopee
    .filter(order => order.status === 'completed' && !recognizedIds.has(String(order._id)))
    .map(order => ({
      orderId: order.orderId,
      amount: order.total_price,
      delivery: order.delivery_status,
      state: order.marketplace_reconciliation?.settlement_state,
      code: order.marketplace_reconciliation?.status_code,
    }));
  console.log(JSON.stringify({
    recognizedRevenue: recognized.reduce((sum, order) => sum + Number(order.total_price || 0), 0),
    recognizedShopee: recognizedMap.shopee || 0,
    oldRecognizedShopee: oldRecognizedMap.shopee || 0,
    oldOnly: allShopee.filter(order => oldRecognizedIds.has(String(order._id)) && !recognizedIds.has(String(order._id))).map(order => ({
      orderId: order.orderId,
      amount: order.total_price,
      status: order.status,
      delivery: order.delivery_status,
      paymentMethod: order.payment_method,
      paymentStatus: order.payment_status,
      state: order.marketplace_reconciliation?.settlement_state,
    })),
    withdrawn: withdrawn[0]?.amount || 0,
    adjustments: adjustments[0]?.amount || 0,
    settlementTotals: Object.fromEntries(settlementTotals.map(row => [row._id, { amount: row.amount, count: row.count }])),
    effective: {
      available: recognized.reduce((sum, order) => sum + Number(order.total_price || 0), 0)
        - (withdrawn[0]?.amount || 0) + (adjustments[0]?.amount || 0),
      unpaid: (settlementTotals.find(row => row._id === 'pending')?.amount || 0)
        + legacyUnpaid.reduce((sum, order) => sum + Number(order.total_price || 0), 0),
      expected: settlementTotals.find(row => row._id === 'expected')?.amount || 0,
    },
    recentMovements: recentMovements.map(row => ({
      type: row.type,
      amount: row.amount,
      platformChange: row.platform_change,
      note: row.note,
      createdAt: row.createdAt,
    })),
    excludedCompleted,
  }));
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => mongoose.connection.close());
