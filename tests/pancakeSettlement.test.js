const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  isPancakeOrderSettled,
  pancakeOrderAmount,
  pancakePaidAt,
  reconciliationSnapshot,
  settlementStateForStatus,
} = require('../utils/pancakeSettlement');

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
