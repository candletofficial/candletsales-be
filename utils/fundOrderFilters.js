const recognizedRevenueFilter = () => ({
  status: { $nin: ['cancelled', 'returned'] },
  delivery_status: { $nin: ['returning', 'returned', 'failed', 'cancelled'] },
  $or: [
    { source: 'shopee', 'marketplace_reconciliation.settlement_state': 'settled' },
    {
      source: 'shopee',
      marketplace_reconciliation: { $exists: false },
      status: 'completed',
    },
    {
      source: { $ne: 'shopee' },
      $or: [
        { status: 'completed' },
        { payment_method: 'transfer', payment_status: 'paid' },
      ],
    },
  ],
});

const legacyUnpaidFilter = () => ({
  total_price: { $gt: 0 },
  $and: [
    {
      $or: [
        { payment_status: 'pending' },
        { payment_status: { $exists: false } },
      ],
    },
    {
      $or: [
        { source: { $ne: 'shopee' } },
        { source: 'shopee', marketplace_reconciliation: { $exists: false } },
      ],
    },
  ],
  status: 'pending',
  delivery_status: { $nin: ['delivered', 'returning', 'returned', 'failed', 'cancelled'] },
  is_replacement: { $ne: true },
  is_seeding: { $ne: true },
});

module.exports = { legacyUnpaidFilter, recognizedRevenueFilter };
