require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const { reconcileShopee } = require('../services/pancakeReconciliationService');

async function run() {
  await connectDB();
  const report = await reconcileShopee({ full: true, lookbackDays: 400 });
  console.log(JSON.stringify({
    readOnly: report.readOnly,
    fetched: report.fetched,
    matched: report.matched,
    missingLocal: report.missingLocal,
    changed: report.changed,
    counts: report.counts,
    totals: report.totals,
  }, null, 2));
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => mongoose.connection.close());
