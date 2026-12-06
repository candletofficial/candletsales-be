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
  return String(payload?.reconciliation?.payment_status || '').trim().toLowerCase() === 'paid';
};

const settlementStateForPayload = payload => isPancakeOrderSettled(payload) ? 'settled' : 'unknown';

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

const pancakeOrderAmount = payload => {
  // Pancake already calculates "Tiền cần thu" after every shop discount,
  // marketplace voucher and platform fee. Prefer that final value when sent.
  const amountToCollect = numberValue(payload?.money_to_collect || payload?.cod);
  if (amountToCollect > 0) return amountToCollect;

  const marketplaceAmount = numberValue(payload?.buyer_total_amount || payload?.total_price_after_sub_discount);
  if (marketplaceAmount > 0) return marketplaceAmount;

  const marketplaceFee = numberValue(payload?.fee_marketplace);
  if (marketplaceFee > 0) {
    return Math.max(0,
      numberValue(payload.total_price)
      - numberValue(payload.total_discount)
      - marketplaceFee);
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
  shopee_status: String(payload?.shopee_status
    || payload?.partner?.partner_status
    || payload?.histories?.find?.(entry => entry?.shopee_status)?.shopee_status?.new
    || ''),
  settlement_state: settlementStateForPayload(payload),
  amount: pancakeOrderAmount(payload),
  source_updated_at: sourceUpdatedAt(payload),
  synced_at: syncedAt,
});

module.exports = {
  isShopeePancakeOrder,
  pancakeOrderAmount,
  pancakePaidAt,
  pancakeStatusCode,
  isPancakeOrderSettled,
  reconciliationSnapshot,
  settlementStateForPayload,
  settlementStateForStatus,
};
