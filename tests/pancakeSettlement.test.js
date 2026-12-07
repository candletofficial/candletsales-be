const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  hasPancakeOrderAmount,
  pancakeShopeeStatus,
  isPancakeOrderSettled,
  pancakeOrderAmount,
  pancakePaidAt,
  reconciliationSnapshot,
  settlementStateForStatus,
} = require('../utils/pancakeSettlement');

test('latest Shopee COMPLETED history settles an order in either history order', () => {
  const histories = [
    { updated_at: '2026-12-03T15:27:45', shopee_status: { new: 'READY_TO_SHIP' } },
    { updated_at: '2026-12-04T11:33:55', shopee_status: { new: 'TO_CONFIRM_RECEIVE' } },
    { updated_at: '2026-12-07T11:44:09', shopee_status: { new: 'COMPLETED' } },
  ];
  for (const entries of [histories, [...histories].reverse()]) {
    const payload = { status: 3, histories: entries, reconciliation: null, partner: { paid_at: null } };
    assert.equal(pancakeShopeeStatus(payload), 'COMPLETED');
    assert.equal(reconciliationSnapshot(payload).shopee_status, 'COMPLETED');
    assert.equal(isPancakeOrderSettled(payload), true);
  }
  assert.equal(pancakeShopeeStatus({ shopee_status: 'CANCELLED', histories }), 'CANCELLED');
  assert.equal(isPancakeOrderSettled({ shopee_status: 'CANCELLED', histories }), false);
  for (const status of [4, 5, 6, 7, 15]) {
    assert.equal(isPancakeOrderSettled({ status, histories }), false);
  }
  assert.equal(isPancakeOrderSettled({ status: 3, histories: [
    ...histories,
    { updated_at: '2026-12-08T12:00:00', shopee_status: { new: 'CANCELLED' } },
  ] }), false);
});

test('negative Shopee payout is retained from final fields and fee calculation', () => {
  const fees = { total_price: 3190000, total_discount: 3190000, fee_marketplace: 3000 };
  for (const fields of [{}, { money_to_collect: -3000 }, { cod: -3000 }, { buyer_total_amount: 0, total_price_after_sub_discount: -3000 }]) {
    assert.equal(pancakeOrderAmount({ ...fees, ...fields }), -3000);
  }
  assert.equal(pancakeOrderAmount({ ...fees, money_to_collect: 0, cod: 90000 }), 0);
  assert.equal(pancakeOrderAmount({ cod: 0, buyer_total_amount: 90000 }), 90000);
  assert.equal(hasPancakeOrderAmount({ status: 16 }), false);
  assert.equal(hasPancakeOrderAmount({ money_to_collect: 0 }), true);
});

test('Pancake status 16 is the only status code that infers Shopee settlement', () => {
  for (const code of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 15, 17, 20]) {
    assert.equal(settlementStateForStatus(code), 'unknown');
  }
  assert.equal(settlementStateForStatus(16), 'settled');
  assert.equal(settlementStateForStatus('16'), 'settled');
});

test('seller payout signals settle an order even when Pancake order status is still delivered', () => {
  const paidAt = '2026-12-06T10:30:00.000Z';
  assert.equal(isPancakeOrderSettled({ status: 3 }), false);
  assert.equal(isPancakeOrderSettled({ status: 3, payment_status: 'paid' }), false);
  assert.equal(isPancakeOrderSettled({ status: 16 }), true);
  assert.equal(isPancakeOrderSettled({ status: 3, paid_at: paidAt }), true);
  assert.equal(isPancakeOrderSettled({ status: 3, partner: { paid_at: paidAt } }), true);
  assert.equal(isPancakeOrderSettled({ status: 3, reconciliation: { payment_status: 'paid' } }), true);
  assert.equal(isPancakeOrderSettled({ status: 3, reconciliation: { status_reconciliation: 'paid' } }), true);
  assert.equal(isPancakeOrderSettled({ status: 3, reconciliation: { status_reconciliation: 'unpaid' } }), false);
  assert.equal(isPancakeOrderSettled({ status: 3, reconciliation: { paid_at: paidAt } }), true);
  assert.equal(pancakePaidAt({ partner: { paid_at: paidAt } }).toISOString(), paidAt);
});

test('marketplace amount uses selling total minus discounts and platform fee', () => {
  const payload = { total_price: 150000, total_discount: 10000, fee_marketplace: 16560 };
  assert.equal(pancakeOrderAmount(payload), 123440);
  const snapshot = reconciliationSnapshot({ ...payload, status: 3, status_name: 'Đã nhận' });
  assert.equal(snapshot.amount, 123440);
  assert.equal(snapshot.settlement_state, 'unknown');
});

test('Pancake final amount to collect takes priority over incomplete discount fields', () => {
  const payload = {
    total_price: 358000,
    total_discount: 15000,
    fee_marketplace: 97281,
    total_price_after_sub_discount: 227819,
    money_to_collect: 227819,
    cod: 227819,
  };
  assert.equal(pancakeOrderAmount(payload), 227819);
});
