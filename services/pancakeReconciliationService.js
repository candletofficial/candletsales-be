const Order = require('../models/Order');
const SystemConfig = require('../models/SystemConfig');
const {
  isShopeePancakeOrder,
  isPancakeOrderSettled,
  pancakeOrderAmount,
  hasPancakeOrderAmount,
  pancakePaidAt,
  pancakeShopeeStatus,
} = require('../utils/pancakeSettlement');
const { settleShopeeOrder } = require('./shopeeSettlementService');
const { decryptConfigSecret, encryptConfigSecret } = require('../utils/encryptedConfig');

const LAST_SYNC_KEY = 'pancake_shopee_reconciliation_last_sync';
const CONFIG_KEY = 'pancake_api_config';
const PAGE_SIZE = 100;
const DEFAULT_LOOKBACK_DAYS = 400;
let activeRun = null;
let schedulerTimer = null;

const normalizedInterval = value => Math.max(5, Math.min(1440, Number(value || 10) || 10));

const loadConfiguration = async () => {
  const stored = await SystemConfig.findOne({ key: CONFIG_KEY }).lean();
  const value = stored?.value || {};
  let storedApiKey = '';
  if (value.api_key_encrypted) storedApiKey = decryptConfigSecret(value.api_key_encrypted);
  const apiKey = storedApiKey || String(process.env.PANCAKE_API_KEY || '').trim();
  const shopId = String(value.shop_id || process.env.PANCAKE_SHOP_ID || '').trim();
  return {
    apiKey,
    shopId,
    shopName: String(value.shop_name || '').trim(),
    intervalMinutes: normalizedInterval(value.interval_minutes || process.env.PANCAKE_RECONCILIATION_INTERVAL_MINUTES),
    autoSyncEnabled: value.auto_sync_enabled !== false && Boolean(apiKey && shopId),
    source: storedApiKey && value.shop_id ? 'database' : (apiKey && shopId ? 'environment' : 'none'),
  };
};

const isConfigured = async () => {
  const { apiKey, shopId } = await loadConfiguration();
  return Boolean(apiKey && shopId);
};

const requireConfiguration = async () => {
  const config = await loadConfiguration();
  if (!config.apiKey || !config.shopId) {
    const error = new Error('Chưa cấu hình API key và Shop ID Pancake trong Cài đặt.');
    error.statusCode = 503;
    throw error;
  }
  return config;
};

async function checkPancakeConfiguration({ apiKey, shopId }) {
  const key = String(apiKey || '').trim();
  const id = String(shopId || '').trim();
  if (!key || !id) throw Object.assign(new Error('Vui lòng nhập đầy đủ API key và Shop ID Pancake.'), { statusCode: 400 });
  const url = new URL('https://pos.pages.fm/api/v1/shops');
  url.searchParams.set('api_key', key);
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success === false) {
    const error = new Error(body.message || `Pancake API trả về HTTP ${response.status}`);
    error.statusCode = response.status === 401 || response.status === 403 ? 401 : 502;
    throw error;
  }
  const shops = Array.isArray(body.data) ? body.data : Array.isArray(body.shops) ? body.shops : Array.isArray(body) ? body : [];
  const shop = shops.find(item => String(item.id || item.shop_id) === id);
  if (!shop) throw Object.assign(new Error(`API key không có quyền truy cập Shop ID ${id}.`), { statusCode: 400 });
  return { shopId: id, shopName: String(shop.name || shop.shop_name || shop.title || id) };
}

async function saveConfiguration({ apiKey, shopId, intervalMinutes }) {
  const current = await loadConfiguration();
  const nextApiKey = String(apiKey || '').trim() || current.apiKey;
  const nextShopId = String(shopId || '').trim();
  const checked = await checkPancakeConfiguration({ apiKey: nextApiKey, shopId: nextShopId });
  const value = {
    api_key_encrypted: encryptConfigSecret(nextApiKey),
    shop_id: checked.shopId,
    shop_name: checked.shopName,
    interval_minutes: normalizedInterval(intervalMinutes),
    auto_sync_enabled: true,
  };
  await SystemConfig.findOneAndUpdate(
    { key: CONFIG_KEY },
    { value },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  refreshPancakeReconciliationScheduler();
  return configurationSummary({ ...value, source: 'database' });
}

async function deleteStoredConfiguration() {
  await SystemConfig.deleteOne({ key: CONFIG_KEY });
  refreshPancakeReconciliationScheduler();
  return configurationSummary(await loadConfiguration());
}

const configurationSummary = config => ({
  configured: Boolean(config.apiKey || config.api_key_encrypted) && Boolean(config.shopId || config.shop_id),
  hasApiKey: Boolean(config.apiKey || config.api_key_encrypted),
  shopId: String(config.shopId || config.shop_id || ''),
  shopName: String(config.shopName || config.shop_name || ''),
  intervalMinutes: normalizedInterval(config.intervalMinutes || config.interval_minutes),
  autoSyncEnabled: config.autoSyncEnabled === true || config.auto_sync_enabled === true,
  source: config.source || 'none',
});

async function getConfigurationSummary() {
  return configurationSummary(await loadConfiguration());
}

async function fetchPancakeOrders({ since, timeField = 'updated_at' } = {}) {
  const { apiKey, shopId } = await requireConfiguration();
  const records = [];
  let page = 1;
  let totalPages = 1;
  do {
    const url = new URL(`https://pos.pages.fm/api/v1/shops/${encodeURIComponent(shopId)}/orders`);
    url.searchParams.set('api_key', apiKey);
    url.searchParams.set('page_size', String(PAGE_SIZE));
    url.searchParams.set('page_number', String(page));
    url.searchParams.set('option_sort', 'last_updated_order_asc');
    if (since) {
      url.searchParams.set('updateStatus', timeField);
      url.searchParams.set('startDateTime', String(Math.floor(since.getTime() / 1000)));
      url.searchParams.set('endDateTime', String(Math.floor(Date.now() / 1000)));
    }
    const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.success === false) {
      const error = new Error(body.message || `Pancake API trả về HTTP ${response.status}`);
      error.statusCode = response.status === 429 ? 429 : 502;
      throw error;
    }
    const data = Array.isArray(body.data) ? body.data : Array.isArray(body.orders) ? body.orders : [];
    records.push(...data.filter(isShopeePancakeOrder));
    totalPages = Math.max(1, Number(body.total_pages || Math.ceil(Number(body.total_entries || data.length) / PAGE_SIZE)) || 1);
    page += 1;
    if (page > 100) throw Object.assign(new Error('Dữ liệu Pancake vượt giới hạn 10.000 đơn mỗi lần đối soát.'), { statusCode: 422 });
  } while (page <= totalPages);
  return records;
}

async function fetchPancakeReconciliations({ since } = {}) {
  const { apiKey, shopId } = await requireConfiguration();
  const records = [];
  let page = 1;
  let totalPages = 1;
  do {
    const url = new URL(`https://pos.pages.fm/api/v1/shops/${encodeURIComponent(shopId)}/reconciliations`);
    url.searchParams.set('api_key', apiKey);
    url.searchParams.set('page', String(page));
    url.searchParams.set('page_size', '50');
    url.searchParams.set('sort_by', 'updated_at');
    if (since) url.searchParams.set('startDateUpdatedAt', String(Math.floor(since.getTime() / 1000)));
    const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.success === false) {
      const error = new Error(body.message || `Pancake API returned HTTP ${response.status}`);
      error.statusCode = response.status === 429 ? 429 : 502;
      throw error;
    }
    const data = Array.isArray(body.data) ? body.data : Array.isArray(body.reconciliations) ? body.reconciliations : [];
    records.push(...data);
    totalPages = Math.max(1, Number(body.total_pages || Math.ceil(Number(body.total_entries || data.length) / 50)) || 1);
    page += 1;
    if (page > 100) throw Object.assign(new Error('Pancake reconciliation data exceeds 5,000 sessions per sync.'), { statusCode: 422 });
  } while (page <= totalPages);
  return records;
}

const reconciliationIsPaid = session => String(session?.payment_status || '').trim().toLowerCase() === 'paid'
  || Boolean(session?.paid_at);

const reconciliationOrderAmount = item => Number(item?.cod_amount ?? item?.pos_cod ?? item?.amount ?? 0);

const deduplicateRemoteOrders = groups => {
  const result = new Map();
  for (const remote of groups.flat()) {
    const key = String(remote?.id || remote?.system_id || remote?.display_id || '');
    if (key) result.set(key, remote);
  }
  return [...result.values()];
};

async function applyReconciliation(remoteOrders, { mode = 'manual', reconciliationSessions = [] } = {}) {
  const localOrders = await Order.find({ source: 'shopee' })
    .select('_id orderId pancake_order_id pancake_system_id source status delivery_status payment_status total_price paid_at revenue_account marketplace_reconciliation');
  const byPancakeId = new Map(localOrders.filter(order => order.pancake_order_id)
    .map(order => [String(order.pancake_order_id), order]));
  const bySystemId = new Map(localOrders.filter(order => order.pancake_system_id)
    .map(order => [String(order.pancake_system_id), order]));
  const byDisplayId = new Map(localOrders.map(order => [String(order.orderId), order]));
  const differences = [];
  const matchedIds = new Set();
  let matched = 0;
  let changed = 0;
  let missingLocal = 0;
  const syncedAt = new Date();

  const settleLocalOrder = async (local, { amount, statusName, settledAt }) => {
    try {
      const didChange = await settleShopeeOrder(local, {
        amount: amount ?? local.marketplace_reconciliation?.amount ?? local.total_price ?? 0,
        provider: 'pancake',
        statusName,
        settledAt: settledAt || syncedAt,
      });
      if (didChange) changed += 1;
    } catch (error) {
      if (differences.length < 100) differences.push({
        type: 'settlement_skipped', orderId: local.orderId, reason: error.message,
      });
    }
  };

  for (const remote of remoteOrders) {
    const local = byPancakeId.get(String(remote.id || remote.system_id || ''))
      || bySystemId.get(String(remote.system_id || ''))
      || byDisplayId.get(String(remote.display_id || remote.order_id || ''));
    if (!local) {
      missingLocal += 1;
      if (differences.length < 100) differences.push({
        type: 'missing_local', orderId: remote.display_id || remote.id,
      });
      continue;
    }
    if (matchedIds.has(String(local._id))) continue;
    matchedIds.add(String(local._id));
    matched += 1;

    if (remote.system_id && String(local.pancake_system_id || '') !== String(remote.system_id)) {
      local.pancake_system_id = String(remote.system_id);
      bySystemId.set(String(remote.system_id), local);
      await Order.updateOne({ _id: local._id }, { $set: { pancake_system_id: String(remote.system_id) } });
    }

    if (isPancakeOrderSettled(remote)) {
      await settleLocalOrder(local, {
        amount: hasPancakeOrderAmount(remote) ? pancakeOrderAmount(remote) : undefined,
        statusName: pancakeShopeeStatus(remote) === 'COMPLETED'
          ? 'Shopee đã thanh toán (COMPLETED)'
          : String(remote.status_name || 'Đã đối soát trên Pancake'),
        settledAt: pancakePaidAt(remote) || (remote.updated_at ? new Date(remote.updated_at) : syncedAt),
      });
    } else if ((hasPancakeOrderAmount(remote) || pancakeShopeeStatus(remote))
      && local.marketplace_reconciliation?.provider !== 'shopee_manual'
      && ['pending', 'expected'].includes(local.marketplace_reconciliation?.settlement_state)
      && !['cancelled', 'returned'].includes(local.status)
      && !['returning', 'returned', 'failed', 'cancelled'].includes(local.delivery_status)
      && !['paid', 'refund_pending', 'refunded'].includes(local.payment_status)) {
      // Refresh the expected payout, including legacy amounts clamped to zero.
      // Only settlement above recognizes it in the platform balance.
      const amount = hasPancakeOrderAmount(remote) ? pancakeOrderAmount(remote) : Number(local.total_price);
      const shopeeStatus = pancakeShopeeStatus(remote) || local.marketplace_reconciliation.shopee_status || '';
      if (Number(local.total_price) !== amount || Number(local.marketplace_reconciliation.amount) !== amount
        || shopeeStatus !== (local.marketplace_reconciliation.shopee_status || '')) {
        local.total_price = amount;
        local.marketplace_reconciliation.amount = amount;
        local.marketplace_reconciliation.shopee_status = shopeeStatus;
        local.marketplace_reconciliation.synced_at = syncedAt;
        await local.save();
        changed += 1;
      }
    }
  }

  for (const session of reconciliationSessions.filter(reconciliationIsPaid)) {
    for (const item of Array.isArray(session.orders) ? session.orders : []) {
      if (item.result && String(item.result).toLowerCase() !== 'succeed') {
        if (differences.length < 100) differences.push({
          type: 'reconciliation_mismatch',
          orderId: item.display_id || item.custom_id || item.order_id,
          reason: item.message || String(item.result),
        });
        continue;
      }
      const local = bySystemId.get(String(item.order_id || item.system_id || ''))
        || byPancakeId.get(String(item.custom_id || item.id || ''))
        || byDisplayId.get(String(item.display_id || item.order_code || ''));
      if (!local) {
        missingLocal += 1;
        if (differences.length < 100) differences.push({
          type: 'missing_local_reconciliation', orderId: item.display_id || item.custom_id || item.order_id,
        });
        continue;
      }
      const localKey = String(local._id);
      if (!matchedIds.has(localKey)) {
        matchedIds.add(localKey);
        matched += 1;
      }
      await settleLocalOrder(local, {
        amount: reconciliationOrderAmount(item),
        statusName: 'Đã thanh toán trong phiên đối soát Pancake',
        settledAt: session.paid_at ? new Date(session.paid_at) : (session.updated_at ? new Date(session.updated_at) : syncedAt),
      });
    }
  }

  const states = await Order.aggregate([
    { $match: { source: 'shopee', 'marketplace_reconciliation.settlement_state': { $exists: true } } },
    { $group: {
      _id: '$marketplace_reconciliation.settlement_state',
      count: { $sum: 1 },
      amount: { $sum: { $ifNull: ['$marketplace_reconciliation.amount', '$total_price'] } },
    } },
  ]);
  const totals = { expected: 0, pending: 0, settled: 0, closed: 0, unknown: 0 };
  const counts = { expected: 0, pending: 0, settled: 0, closed: 0, unknown: 0 };
  for (const row of states) {
    counts[row._id] = row.count;
    totals[row._id] = row.amount;
  }
  await SystemConfig.findOneAndUpdate(
    { key: LAST_SYNC_KEY },
    { value: { synced_at: syncedAt, mode, fetched: remoteOrders.length, reconciliation_sessions: reconciliationSessions.length, matched, changed, missing_local: missingLocal } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  return { configured: true, readOnly: false, syncedAt, fetched: remoteOrders.length, reconciliationSessions: reconciliationSessions.length, matched, changed, missingLocal, counts, totals, differences };
}

async function reconcileShopee({ full = false, lookbackDays = DEFAULT_LOOKBACK_DAYS } = {}) {
  if (activeRun) return activeRun;
  activeRun = (async () => {
    const lastSync = await SystemConfig.findOne({ key: LAST_SYNC_KEY }).lean();
    const storedTime = lastSync?.value?.synced_at ? new Date(lastSync.value.synced_at) : null;
    const overlap = storedTime ? new Date(storedTime.getTime() - 5 * 60 * 1000) : null;
    const since = full || !overlap
      ? new Date(Date.now() - Number(lookbackDays) * 86400000)
      : overlap;
    const [updatedOrders, paidOrders, reconciliationSessions] = await Promise.all([
      fetchPancakeOrders({ since, timeField: full ? 'inserted_at' : 'updated_at' }),
      fetchPancakeOrders({ since, timeField: 'paid_at' }),
      fetchPancakeReconciliations({ since }),
    ]);
    const remoteOrders = deduplicateRemoteOrders([updatedOrders, paidOrders]);
    return applyReconciliation(remoteOrders, {
      mode: full ? 'full' : 'incremental',
      reconciliationSessions,
    });
  })();
  try {
    return await activeRun;
  } finally {
    activeRun = null;
  }
}

async function getReconciliationStatus() {
  const [lastSync, states, config] = await Promise.all([
    SystemConfig.findOne({ key: LAST_SYNC_KEY }).lean(),
    Order.aggregate([
    { $match: { source: 'shopee', 'marketplace_reconciliation.settlement_state': { $exists: true } } },
    { $group: {
      _id: '$marketplace_reconciliation.settlement_state',
      count: { $sum: 1 },
      amount: { $sum: { $ifNull: ['$marketplace_reconciliation.amount', '$total_price'] } },
    } },
    ]),
    loadConfiguration(),
  ]);
  return {
    configured: Boolean(config.apiKey && config.shopId),
    lastSync: lastSync?.value || null,
    states: Object.fromEntries(states.map(row => [row._id, { count: row.count, amount: row.amount }])),
  };
}

function startPancakeReconciliationScheduler() {
  const run = async () => {
    let minutes = 10;
    try {
      const config = await loadConfiguration();
      minutes = config.intervalMinutes;
      if (config.autoSyncEnabled && config.apiKey && config.shopId) await reconcileShopee();
    } catch (error) {
      console.error('[Pancake reconciliation]', error.message);
    } finally {
      schedulerTimer = setTimeout(run, minutes * 60000);
      schedulerTimer.unref?.();
    }
  };
  schedulerTimer = setTimeout(run, 15000);
  schedulerTimer.unref?.();
  return schedulerTimer;
}

function refreshPancakeReconciliationScheduler() {
  if (schedulerTimer) clearTimeout(schedulerTimer);
  schedulerTimer = null;
  return startPancakeReconciliationScheduler();
}

module.exports = {
  applyReconciliation,
  checkPancakeConfiguration,
  deleteStoredConfiguration,
  fetchPancakeOrders,
  fetchPancakeReconciliations,
  getConfigurationSummary,
  getReconciliationStatus,
  isConfigured,
  loadConfiguration,
  reconcileShopee,
  saveConfiguration,
  startPancakeReconciliationScheduler,
};
