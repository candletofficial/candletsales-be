require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Order = require('../models/Order');
const FundTransaction = require('../models/FundTransaction');

const ORDER_ID = '260921KQMF9JHG';
const SETTLED_AMOUNT = 93560;

async function run() {
  await connectDB();
  const apply = process.argv.includes('--apply');
  const order = await Order.findOne({ orderId: ORDER_ID, source: 'shopee' });
  if (!order) throw new Error(`Không tìm thấy đơn Shopee ${ORDER_ID}`);

  const preview = {
    apply,
    orderId: ORDER_ID,
    previousStatus: order.status,
    previousPaymentStatus: order.payment_status,
    previousReconciliation: order.marketplace_reconciliation,
    nextStatus: 'completed',
    nextPaymentStatus: 'paid',
    nextSettlementState: 'settled',
    amount: SETTLED_AMOUNT,
  };
  if (!apply) return console.log(JSON.stringify(preview));

  const syncedAt = new Date();
  order.status = 'completed';
  order.payment_status = 'paid';
  order.revenue_account = 'shopee';
  order.marketplace_reconciliation = {
    provider: 'shopee_manual',
    status_code: 16,
    status_name: 'Đã thanh toán - xác minh trực tiếp trên Shopee',
    shopee_status: 'COMPLETED',
    settlement_state: 'settled',
    amount: SETTLED_AMOUNT,
    source_updated_at: syncedAt,
    synced_at: syncedAt,
  };
  await order.save();
  await FundTransaction.findOneAndUpdate(
    { order_id: order._id, type: 'order_revenue' },
    { $set: {
      amount: SETTLED_AMOUNT,
      fund_change: 0,
      platform_change: SETTLED_AMOUNT,
      source: 'shopee',
      order_id: order._id,
      note: `Doanh thu đơn hàng ${ORDER_ID} - xác minh trực tiếp trên Shopee`,
      created_by: 'System',
    } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  console.log(JSON.stringify({ ...preview, applied: true }));
}

run()
  .catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.connection.close());
