// Env is read inside the functions: server.js loads dotenv after imports run.
const apiUrl = () =>
  process.env.PAYPAL_API_URL || 'https://api-m.sandbox.paypal.com'

const getAccessToken = async () => {
  const { PAYPAL_CLIENT_ID, PAYPAL_APP_SECRET } = process.env
  if (!PAYPAL_CLIENT_ID || !PAYPAL_APP_SECRET) {
    throw new Error('PayPal is not configured on the server')
  }
  const auth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_APP_SECRET}`).toString(
    'base64'
  )
  const res = await fetch(`${apiUrl()}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error('PayPal authentication failed')
  return (await res.json()).access_token
}

// Fetches the PayPal order from PayPal itself, never trusting the browser.
const getPayPalOrder = async (paypalOrderId) => {
  const token = await getAccessToken()
  const res = await fetch(
    `${apiUrl()}/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    }
  )
  if (!res.ok) throw new Error('PayPal order not found')
  return res.json()
}

// PayPal holds no money for this payment: never finished, refused by the bank, or given back.
const noMoneyHeld = (paypalOrder) =>
  paypalOrder.status !== 'COMPLETED' ||
  ['DECLINED', 'FAILED', 'REFUNDED'].includes(
    paypalOrder.purchase_units?.[0]?.payments?.captures?.[0]?.status
  )

// Returns an error message, or null when the PayPal order pays this order in full.
const checkPayPalOrder = (paypalOrder, order) => {
  if (paypalOrder.status !== 'COMPLETED') return 'Payment not completed'
  const unit = paypalOrder.purchase_units?.[0]
  const capture = unit?.payments?.captures?.[0]
  // Order status can be COMPLETED while the money itself is pending or only authorized.
  if (capture?.status !== 'COMPLETED') return 'Payment still pending'
  const { PAYPAL_MERCHANT_ID } = process.env
  if (!PAYPAL_MERCHANT_ID || unit.payee?.merchant_id !== PAYPAL_MERCHANT_ID) {
    return 'Payment was made to another account'
  }
  // The checkout button writes our order id into custom_id.
  if (unit.custom_id !== String(order._id)) return 'Payment is for another order'
  const amount = capture.amount
  if (!amount || amount.currency_code !== 'USD') return 'Wrong payment currency'
  if (Number(amount.value).toFixed(2) !== order.totalPrice.toFixed(2)) {
    return 'Paid amount does not match the order total'
  }
  return null
}

const keys = () => [
  process.env.PAYPAL_CLIENT_ID,
  process.env.PAYPAL_APP_SECRET,
  process.env.PAYPAL_MERCHANT_ID,
]

// Without any PayPal key the store runs as a demo and orders are paid with a demo button.
// One key is enough to leave demo mode, so a half-done setup never marks orders paid for free.
const isPayPalConfigured = () => keys().some(Boolean)

// Only with all three can a payment be checked, so only then may the button take money.
const isPayPalReady = () => keys().every(Boolean)

export { getPayPalOrder, checkPayPalOrder, noMoneyHeld, isPayPalConfigured, isPayPalReady }
