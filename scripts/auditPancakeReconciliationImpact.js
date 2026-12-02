require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Order = require('../models/Order');
const FundTransaction = require('../models/FundTransaction');
const SystemConfig = require('../models/SystemConfig');
const { recognizedRevenueFilter } = require('../utils/fundOrderFilters');

const ACTIVE_IDS = new Set([
  '261201QYN1GHAT', '261201Q3PD5KT8', '261130NT2P957Y', '261130NCDTC6KU',
  '261130MF1D5RNT', '261129KCV5G9FJ', '261129JTVP3TNT', '2611244T8FU7JQ',
  '261201QWCAKKTX', '261202T42CC9H1', '260921KQMF9JHG',
]);

async function run() {
  await connectDB();
  const [reconciled, recognized, withdrawals, adjustments, lastSync] = await Promise.all([
    Order.find({ source: 'shopee', marketplace_reconciliation: { $exists: true } })
      .select('_id orderId status delivery_status total_price ordered_at marketplace_reconciliation')
      .lean(),
    Order.find({ ...recognizedRevenueFilter(), source: 'shopee' }).select('total_price').lean(),
    FundTransaction.aggregate([
      { $match: { type: 'revenue_withdrawal', source: 'shopee' } },
      { $group: { _id: null, amount: { $sum: '$amount' } } },
    ]),
    FundTransaction.aggregate([
      { $match: { type: 'platform_adjustment', source: 'shopee' } },
      { $group: { _id: null, amount: { $sum: '$platform_change' } } },
    ]),
    SystemConfig.findOne({ key: 'pancake_shopee_reconciliation_last_sync' }).lean(),
  ]);
  const unexpected = reconciled.filter(order => !ACTIVE_IDS.has(order.orderId));
  const txOrderIds = new Set((await FundTransaction.find({
    order_id: { $in: unexpected.map(order => order._id) }, type: 'order_revenue',
  }).distinct('order_id')).map(String));
  const grouped = {};
  for (const order of unexpected) {
    const state = order.marketplace_reconciliation?.settlement_state || 'none';
    const key = `${state}|${order.status}|${order.delivery_status}|${order.marketplace_reconciliation?.shopee_status || '-'}`;
    grouped[key] ||= { count: 0, amount: 0, revenueRows: 0 };
    grouped[key].count += 1;
    grouped[key].amount += Number(order.total_price || 0);
    grouped[key].revenueRows += txOrderIds.has(String(order._id)) ? 1 : 0;
  }
  const revenue = recognized.reduce((sum, order) => sum + Number(order.total_price || 0), 0);
  const withdrawn = withdrawals[0]?.amount || 0;
  const adjustment = adjustments[0]?.amount || 0;
  console.log(JSON.stringify({
    reconciledCount: reconciled.length,
    unexpectedCount: unexpected.length,
    knownCount: reconciled.length - unexpected.length,
    recognizedRevenue: revenue,
    available: revenue - withdrawn + adjustment,
    withdrawn,
    adjustment,
    lastSync: lastSync?.value || null,
    unexpectedGroups: grouped,
    knownOrders: reconciled.filter(order => ACTIVE_IDS.has(order.orderId)).map(order => ({
      orderId: order.orderId,
      status: order.status,
      delivery: order.delivery_status,
      amount: order.total_price,
      provider: order.marketplace_reconciliation?.provider,
      state: order.marketplace_reconciliation?.settlement_state,
      reconciliationAmount: order.marketplace_reconciliation?.amount,
      statusCode: order.marketplace_reconciliation?.status_code,
      shopeeStatus: order.marketplace_reconciliation?.shopee_status,
    })),
  }, null, 2));
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => mongoose.connection.close());
