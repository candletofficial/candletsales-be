const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  pancakeOrderAmount,
  reconciliationSnapshot,
  settlementStateForStatus,
} = require('../utils/pancakeSettlement');

test('only Pancake reconciliation status 16 infers Shopee settlement', () => {
  for (const code of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 15, 17, 20]) {
    assert.equal(settlementStateForStatus(code), 'unknown');
  }
  assert.equal(settlementStateForStatus(16), 'settled');
  assert.equal(settlementStateForStatus('16'), 'settled');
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
