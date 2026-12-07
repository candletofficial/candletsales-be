const FundTransaction = require('../models/FundTransaction');

const isBlocked = order => ['returned', 'cancelled'].includes(order.status)
  || ['returning', 'returned', 'failed', 'cancelled'].includes(order.delivery_status)
  || ['refund_pending', 'refunded'].includes(order.payment_status);

async function settleShopeeOrder(order, {
  amount,
  provider = 'pancake',
  statusName = 'Đã đối soát trên Pancake',
  settledAt = new Date(),
  createdBy = 'System',
} = {}) {
  if (!order || order.source !== 'shopee') {
    const error = new Error('Chỉ có thể đối soát đơn Shopee.');
    error.statusCode = 400;
    throw error;
  }
  if (isBlocked(order)) {
    const error = new Error('Không thể ghi nhận thanh toán cho đơn đã huỷ hoặc hoàn.');
    error.statusCode = 400;
    throw error;
  }

  const paidAmount = Number(amount ?? order.marketplace_reconciliation?.amount ?? order.total_price ?? 0);
  if (!Number.isFinite(paidAmount)) {
    const error = new Error('Số tiền Shopee thanh toán không hợp lệ.');
    error.statusCode = 400;
    throw error;
  }

  // A manual verification is authoritative and must never be overwritten by
  // later Pancake events. Automatic runs may update their own amount when
  // Pancake publishes a correction for the same order.
  const current = order.marketplace_reconciliation;
  if (provider === 'pancake'
    && current?.provider === 'shopee_manual'
    && current?.settlement_state === 'settled') return false;

  const alreadyIdentical = current?.settlement_state === 'settled'
    && current?.provider === provider
    && Number(current?.amount || 0) === paidAmount
    && order.status === 'completed'
    && order.payment_status === 'paid';

  order.total_price = paidAmount;
  order.status = 'completed';
  order.payment_status = 'paid';
  order.paid_at = order.paid_at || settledAt;
  order.revenue_account = 'shopee';
  order.marketplace_reconciliation = {
    provider,
    status_code: 16,
    status_name: statusName,
    shopee_status: current?.shopee_status || 'COMPLETED',
    settlement_state: 'settled',
    amount: paidAmount,
    source_updated_at: settledAt,
    synced_at: new Date(),
  };
  await order.save();

  await FundTransaction.findOneAndUpdate(
    { order_id: order._id, type: 'order_revenue' },
    { $set: {
      amount: Math.abs(paidAmount),
      fund_change: 0,
      platform_change: paidAmount,
      source: 'shopee',
      order_id: order._id,
      note: order.is_seeding
        ? `Tiền Shopee thanh toán đơn seeding ${order.orderId} - ${statusName}`
        : `Doanh thu đơn hàng ${order.orderId} - ${statusName}`,
      created_by: createdBy,
    } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  return !alreadyIdentical;
}

module.exports = { settleShopeeOrder };
