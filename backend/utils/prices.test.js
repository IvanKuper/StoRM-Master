import test from 'node:test'
import assert from 'node:assert/strict'
import calcPrices from './calcPrices.js'
import { checkPayPalOrder } from './paypal.js'

test('small order pays $10 shipping and 15% tax', () => {
  assert.deepEqual(calcPrices([{ price: 29.99, qty: 2 }]), {
    itemsPrice: 59.98,
    shippingPrice: 10,
    taxPrice: 9,
    totalPrice: 78.98,
  })
})

test('order over $100 ships free', () => {
  assert.deepEqual(calcPrices([{ price: 89.99, qty: 1 }, { price: 19.99, qty: 1 }]), {
    itemsPrice: 109.98,
    shippingPrice: 0,
    taxPrice: 16.5,
    totalPrice: 126.48,
  })
})

test('exactly $100 still pays shipping', () => {
  assert.equal(calcPrices([{ price: 100, qty: 1 }]).shippingPrice, 10)
  assert.equal(calcPrices([{ price: 100.01, qty: 1 }]).shippingPrice, 0)
})

process.env.PAYPAL_MERCHANT_ID = 'SHOP123'
const order = { _id: 'order-1', totalPrice: 126.48 }
const paid = (value, currency_code = 'USD', status = 'COMPLETED') => ({
  status,
  purchase_units: [
    {
      custom_id: 'order-1',
      payee: { merchant_id: 'SHOP123' },
      amount: { currency_code, value },
      payments: { captures: [{ status: 'COMPLETED', amount: { currency_code, value } }] },
    },
  ],
})

test('PayPal check accepts a full payment', () => {
  assert.equal(checkPayPalOrder(paid('126.48'), order), null)
})

test('PayPal check rejects a lower amount, other currency or unfinished payment', () => {
  assert.match(checkPayPalOrder(paid('0.01'), order), /does not match/)
  assert.match(checkPayPalOrder(paid('126.48', 'EUR'), order), /currency/)
  assert.match(checkPayPalOrder(paid('126.48', 'USD', 'APPROVED'), order), /not completed/)
  assert.match(checkPayPalOrder({ status: 'COMPLETED' }, order), /pending/)
  const pending = paid('126.48')
  pending.purchase_units[0].payments.captures[0].status = 'PENDING'
  assert.match(checkPayPalOrder(pending, order), /pending/)
  const authorizedOnly = paid('126.48')
  authorizedOnly.purchase_units[0].payments = { authorizations: [{ status: 'CREATED' }] }
  assert.match(checkPayPalOrder(authorizedOnly, order), /pending/)
})

test('PayPal check rejects a payment to another account or for another order', () => {
  const otherPayee = paid('126.48')
  otherPayee.purchase_units[0].payee.merchant_id = 'OTHER'
  assert.match(checkPayPalOrder(otherPayee, order), /another account/)
  const otherOrder = paid('126.48')
  otherOrder.purchase_units[0].custom_id = 'order-2'
  assert.match(checkPayPalOrder(otherOrder, order), /another order/)
  const unmarked = paid('126.48')
  delete unmarked.purchase_units[0].custom_id
  assert.match(checkPayPalOrder(unmarked, order), /another order/)
})

test('PayPal check accepts nothing while the merchant ID is not set', () => {
  delete process.env.PAYPAL_MERCHANT_ID
  const noPayee = paid('126.48')
  delete noPayee.purchase_units[0].payee
  assert.match(checkPayPalOrder(noPayee, order), /another account/)
  process.env.PAYPAL_MERCHANT_ID = 'SHOP123'
})
