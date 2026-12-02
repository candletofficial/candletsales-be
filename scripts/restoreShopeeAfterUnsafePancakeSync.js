require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Order = require('../models/Order');
const FundTransaction = require('../models/FundTransaction');
const SystemConfig = require('../models/SystemConfig');
const { recognizedRevenueFilter } = require('../utils/fundOrderFilters');

const LAST_SYNC_KEY = 'pancake_shopee_reconciliation_last_sync';
const EXPECTED_REVENUE = 24226339;
const SETTLED_ID = '260921KQMF9JHG';
const ACTIVE = [
  ['261201QYN1GHAT', 'pending', 117735],
  ['261201Q3PD5KT8', 'pending', 113500],
  ['261130NT2P957Y', 'pending', 107085],
  ['261130NCDTC6KU', 'pending', 113830],
  ['261130MF1D5RNT', 'pending', 113830],
  ['261129KCV5G9FJ', 'pending', 124090],
  ['261129JTVP3TNT', 'pending', 120540],
  ['2611244T8FU7JQ', 'pending', 109890],
  ['261201QWCAKKTX', 'expected', 120540],
  ['261202T42CC9H1', 'expected', 113440],
];
const KEEP_IDS = new Set([...ACTIVE.map(row => row[0]), SETTLED_ID]);

async function recognizedRevenue() {
  const rows = await Order.find({ ...recognizedRevenueFilter(), source: 'shopee' }).select('total_price').lean();
  return rows.reduce((sum, row) => sum + Number(row.total_price || 0), 0);
}

async function run() {
  await connectDB();
  const apply = process.argv.includes('--apply');
  const reconciled = await Order.find({ source: 'shopee', marketplace_reconciliation: { $exists: true } })
    .select('_id orderId status delivery_status total_price revenue_account payment_status ordered_at marketplace_reconciliation')
    .lean();
  const known = new Map(reconciled.filter(order => KEEP_IDS.has(order.orderId)).map(order => [order.orderId, order]));
  const missing = [...KEEP_IDS].filter(orderId => !known.has(orderId));
  if (missing.length) throw new Error(`Thiếu ${missing.length} đơn bắt buộc: ${missing.join(', ')}`);

  const unexpected = reconciled.filter(order => !KEEP_IDS.has(order.orderId));
  const restoreCompleted = unexpected.filter(order => (
    order.marketplace_reconciliation?.settlement_state === 'pending'
    && order.status === 'pending'
    && !['returning', 'returned', 'failed', 'cancelled'].includes(order.delivery_status)
  ));
  const projectedRevenue = await recognizedRevenue()
    + restoreCompleted.reduce((sum, order) => sum + Number(order.total_price || 0), 0);
  const summary = {
    apply,
    reconciled: reconciled.length,
    removeUnsafeSnapshots: unexpected.length,
    restoreCompleted: restoreCompleted.length,
    restoreRevenue: restoreCompleted.reduce((sum, order) => sum + Number(order.total_price || 0), 0),
    projectedRevenue,
    expectedRevenue: EXPECTED_REVENUE,
  };
  if (projectedRevenue !== EXPECTED_REVENUE) {
    throw new Error(`Dừng phục hồi: doanh thu dự kiến ${projectedRevenue} không khớp mốc an toàn ${EXPECTED_REVENUE}`);
  }
  if (!apply) return console.log(JSON.stringify(summary, null, 2));

  const backupDir = path.join(__dirname, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `pancake-sync-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(reconciled, null, 2));

  if (unexpected.length) {
    await Order.updateMany(
      { _id: { $in: unexpected.map(order => order._id) } },
      { $unset: { marketplace_reconciliation: 1 } },
    );
  }
  if (restoreCompleted.length) {
    await Order.updateMany(
      { _id: { $in: restoreCompleted.map(order => order._id) } },
      { $set: { status: 'completed', revenue_account: 'shopee' } },
    );
    await FundTransaction.bulkWrite(restoreCompleted.map(order => ({
      updateOne: {
        filter: { order_id: order._id, type: 'order_revenue' },
        update: {
          $set: {
            amount: Number(order.total_price || 0),
            fund_change: 0,
            platform_change: Number(order.total_price || 0),
            source: 'shopee',
            order_id: order._id,
            note: `Doanh thu đơn hàng ${order.orderId}`,
            created_by: 'System',
          },
          $setOnInsert: { createdAt: order.ordered_at || new Date() },
        },
        upsert: true,
      },
    })), { ordered: false });
  }

  const syncedAt = new Date();
  for (const [orderId, state, amount] of ACTIVE) {
    const isReturning = orderId === '2611244T8FU7JQ';
    await Order.updateOne({ orderId, source: 'shopee' }, {
      $set: {
        status: 'pending',
        ...(isReturning ? { delivery_status: 'returning' } : {}),
        marketplace_reconciliation: {
          provider: 'shopee_manual',
          status_code: null,
          status_name: 'Đối chiếu trực tiếp từ Shopee',
          shopee_status: '',
          settlement_state: state,
          amount,
          source_updated_at: syncedAt,
          synced_at: syncedAt,
        },
      },
    });
  }
  const activeOrders = await Order.find({ orderId: { $in: ACTIVE.map(row => row[0]) } }).select('_id').lean();
  await FundTransaction.deleteMany({ order_id: { $in: activeOrders.map(order => order._id) }, type: 'order_revenue' });
  await SystemConfig.findOneAndUpdate(
    { key: LAST_SYNC_KEY },
    { value: { synced_at: syncedAt, mode: 'rollback', fetched: 0, matched: 0, changed: 0, missing_local: 0 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  const actualRevenue = await recognizedRevenue();
  if (actualRevenue !== EXPECTED_REVENUE) throw new Error(`Phục hồi chưa đạt mốc: ${actualRevenue}`);
  console.log(JSON.stringify({ ...summary, actualRevenue, backupPath }, null, 2));
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => mongoose.connection.close());
