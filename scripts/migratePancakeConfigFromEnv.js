require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const { saveConfiguration } = require('../services/pancakeReconciliationService');

async function run() {
  const apiKey = String(process.env.PANCAKE_API_KEY || '').trim();
  const shopId = String(process.env.PANCAKE_SHOP_ID || '').trim();
  if (!apiKey || !shopId) throw new Error('PANCAKE_API_KEY hoặc PANCAKE_SHOP_ID đang trống trong .env');
  await connectDB();
  const result = await saveConfiguration({
    apiKey,
    shopId,
    intervalMinutes: process.env.PANCAKE_RECONCILIATION_INTERVAL_MINUTES || 10,
  });
  console.log(JSON.stringify({
    configured: result.configured,
    source: result.source,
    shopId: result.shopId,
    shopName: result.shopName,
    intervalMinutes: result.intervalMinutes,
  }));
}

run()
  .catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.connection.close());
