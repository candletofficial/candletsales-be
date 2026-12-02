require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Order = require('../models/Order');

const records = [
  ['261201QYN1GHAT', 'pending', 117735, 3],
  ['261201Q3PD5KT8', 'pending', 113500, 3],
  ['261130NT2P957Y', 'pending', 107085, 3],
  ['261130NCDTC6KU', 'pending', 113830, 3],
  ['261130MF1D5RNT', 'pending', 113830, 3],
  ['261129KCV5G9FJ', 'pending', 124090, 3],
  ['261129JTVP3TNT', 'pending', 120540, 3],
  ['2611244T8FU7JQ', 'pending', 109890, 4],
  ['261201QWCAKKTX', 'expected', 120540, 9],
  ['261202T42CC9H1', 'expected', 113440, 9],
];

async function run() {
  await connectDB();
  const apply = process.argv.includes('--apply');
  const syncedAt = new Date();
  let matched = 0;
  const preview = [];
  for (const [orderId, settlementState, amount, statusCode] of records) {
    const order = await Order.findOne({ orderId, source: 'shopee' }).select('_id orderId');
    if (!order) {
      console.warn(`Missing local Shopee order: ${orderId}`);
      continue;
    }
    matched += 1;
    preview.push({ orderId, settlementState, amount, statusCode });
    if (!apply) continue;
    await Order.updateOne({ _id: order._id }, {
      $set: {
        marketplace_reconciliation: {
          provider: 'pancake',
          status_code: statusCode,
          status_name: 'Khởi tạo từ danh sách đối soát Shopee',
          shopee_status: '',
          settlement_state: settlementState,
          amount,
          source_updated_at: syncedAt,
          synced_at: syncedAt,
        },
      },
    });
  }
  console.log(JSON.stringify({ apply, matched, requested: records.length, preview }));
}

run()
  .catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.connection.close());
