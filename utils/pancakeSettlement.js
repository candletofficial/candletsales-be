const numberValue = value => {
  const result = Number(value || 0);
  return Number.isFinite(result) ? result : 0;
};

const pancakeStatusCode = payload => {
  const value = Number(payload?.status);
  return Number.isInteger(value) ? value : null;
};

// Pancake status 16 is "Đã đối soát". It is the strongest settlement signal
// available without Shopee Open API and is also used by the live webhook.
const settlementStateForStatus = status => Number(status) === 16 ? 'settled' : 'unknown';

const validDateValue = value => {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

// These fields represent money paid/reconciled to the seller. Do not use generic
// buyer payment fields because a prepaid Shopee order can still be unpaid to shop.
const pancakePaidAt = payload => validDateValue(payload?.paid_at)
  || validDateValue(payload?.partner?.paid_at)
  || validDateValue(payload?.reconciliation?.paid_at);

const isPancakeOrderSettled = payload => {
  if (Number(payload?.status) === 16) return true;
  if (pancakePaidAt(payload)) return true;
  // Shop rule: the latest Shopee COMPLETED event recognizes the seller payout.
  // Never use an old completion event after a return/cancellation.
  if (pancakeShopeeStatus(payload) === 'COMPLETED'
    && ![4, 5, 6, 7, 15].includes(Number(payload?.status))) return true;
  // The order endpoint uses status_reconciliation; reconciliation sessions use
  // payment_status. Both are seller settlement signals in Pancake's API.
  return [payload?.reconciliation?.payment_status, payload?.reconciliation?.status_reconciliation]
    .some(value => String(value || '').trim().toLowerCase() === 'paid');
};

const settlementStateForPayload = payload => isPancakeOrderSettled(payload) ? 'settled' : 'unknown';

// Histories can arrive in either order; use the latest marketplace event.
const pancakeShopeeStatus = payload => {
  if (payload?.shopee_status) return String(payload.shopee_status).trim().toUpperCase();
  const entries = (Array.isArray(payload?.histories) ? payload.histories : [])
    .filter(entry => entry?.shopee_status?.new);
  const latest = entries.reduce((selected, entry) => {
    if (!selected) return entry;
    const selectedTime = Date.parse(selected.updated_at);
    const entryTime = Date.parse(entry.updated_at);
    return Number.isFinite(selectedTime) && Number.isFinite(entryTime) && selectedTime > entryTime
      ? selected : entry;
  }, null);
  return String(latest?.shopee_status?.new || '').trim().toUpperCase();
};

const isShopeePancakeOrder = payload => {
  if (!payload) return false;
  const sources = payload.order_sources || payload.customer?.order_sources || [];
  if (Array.isArray(sources) && sources.flat(Infinity).map(String).includes('-3')) return true;
  return JSON.stringify({
    order_source: payload.order_source,
    source: payload.source,
    page: payload.page,
    histories: payload.histories,
    shop_partner: payload.shop_partner,
  }).toLowerCase().includes('shopee');
};

const amountFields = [
  'money_to_collect', 'cod', 'buyer_total_amount', 'total_price_after_sub_discount',
  'fee_marketplace', 'total_price', 'total_discount', 'cash', 'transfer_money', 'charged_by_card',
];
const hasPancakeOrderAmount = payload => amountFields.some(key =>
  payload?.[key] !== undefined && payload[key] !== null && payload[key] !== ''
  && Number.isFinite(Number(payload[key])));

const pancakeOrderAmount = payload => {
  // Pancake already calculates "Tiền cần thu" after every shop discount,
  // marketplace voucher and platform fee. Prefer that final value when sent.
  for (const key of ['money_to_collect', 'cod']) {
    const value = payload?.[key];
    if (value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value))
      && (key === 'money_to_collect' || Number(value) !== 0)) {
      return Number(value); // Explicit zero and negative payouts are authoritative too.
    }
  }

  const marketplaceAmount = numberValue(payload?.buyer_total_amount || payload?.total_price_after_sub_discount);
  if (marketplaceAmount !== 0) return marketplaceAmount;

  const marketplaceFee = numberValue(payload?.fee_marketplace);
  if (marketplaceFee > 0) {
    return numberValue(payload.total_price)
      - numberValue(payload.total_discount)
      - marketplaceFee;
  }
  const directAmount = numberValue(payload?.cash)
    + numberValue(payload?.transfer_money)
    + numberValue(payload?.charged_by_card);
  return directAmount > 0
    ? directAmount
    : numberValue(payload?.total_price);
};

const sourceUpdatedAt = payload => {
  const value = payload?.updated_at || payload?.last_update_status_at || payload?.paid_at;
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

const reconciliationSnapshot = (payload, syncedAt = new Date()) => ({
  provider: 'pancake',
  status_code: pancakeStatusCode(payload),
  status_name: String(payload?.status_name || ''),
  shopee_status: pancakeShopeeStatus(payload),
  settlement_state: settlementStateForPayload(payload),
  amount: pancakeOrderAmount(payload),
  source_updated_at: sourceUpdatedAt(payload),
  synced_at: syncedAt,
});

module.exports = {
  pancakeShopeeStatus,
  hasPancakeOrderAmount,
  isShopeePancakeOrder,
  pancakeOrderAmount,
  pancakePaidAt,
  pancakeStatusCode,
  isPancakeOrderSettled,
  reconciliationSnapshot,
  settlementStateForPayload,
  settlementStateForStatus,
};
