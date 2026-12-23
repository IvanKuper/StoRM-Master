// End-to-end API test: starts the real server against a throwaway database.
// Needs a MongoDB: TEST_MONGO_URI (default mongodb://127.0.0.1:27017). Run: npm test
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { rm } from 'node:fs/promises'
import mongoose from 'mongoose'

const MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017'
const DB_NAME = `storm_test_${process.pid}`
const PORT = 5600 + (process.pid % 300)
const BASE = `http://127.0.0.1:${PORT}/api`

let server
const api = async (path, { method = 'GET', body, token, headers, base = BASE } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body && JSON.stringify(body),
  })
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  return { status: res.status, data }
}

// Another visitor address each time, so the tests do not use up the limit of 10 sign-ups.
let visitor = 0
const register = async (name) =>
  (
    await api('/users', {
      method: 'POST',
      headers: { 'X-Forwarded-For': `198.18.0.${++visitor}` },
      body: { name, email: `${name}-${DB_NAME}@example.com`, password: 'Test#pass1' },
    })
  ).data.token

let products, alice, bob

before(async () => {
  server = spawn(process.execPath, ['backend/server.js'], {
    env: { ...process.env, MONGO_URI, DB_NAME, PORT: String(PORT), JWT_SECRET: 'test-secret', NODE_ENV: 'test', PAYPAL_CLIENT_ID: '', PAYPAL_APP_SECRET: '' },
    stdio: 'ignore',
  })
  // Wait for the server and the sample catalog it adds to an empty database.
  for (let i = 0; i < 60; i++) {
    try {
      const r = await api('/products')
      if (r.status === 200 && r.data.products.length) {
        products = r.data.products
        break
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250))
  }
  assert.ok(products, 'server did not start with sample products')
  alice = await register('alice')
  bob = await register('bob')
})

after(async () => {
  server.kill()
  await mongoose.connect(MONGO_URI, { dbName: DB_NAME })
  await mongoose.connection.db.dropDatabase()
  await mongoose.disconnect()
})

const byName = (name) => products.find((p) => p.name.includes(name))
const order = (items, token = alice) =>
  api('/orders', {
    method: 'POST',
    token,
    body: {
      orderItems: items,
      shippingAddress: { address: 'Test 1', city: 'Haifa', postalCode: '1', country: 'IL' },
      paymentMethod: 'PayPal',
    },
  })

test('sample catalog has 7 products', () => {
  assert.equal(products.length, 7)
})

test('order total uses database prices, not the browser price', async () => {
  const p = products.find((x) => x.price === 29.99)
  const r = await order([{ product: p._id, qty: 2, price: 0.01, name: 'x' }])
  assert.equal(r.status, 201)
  assert.equal(r.data.orderItems[0].price, 29.99)
  // 59.98 items, $10 shipping (under $100), 15% tax 9.00 -> 78.98
  assert.equal(r.data.shippingPrice, 10)
  assert.equal(r.data.taxPrice, 9)
  assert.equal(r.data.totalPrice, 78.98)
})

test('free shipping over $100', async () => {
  const p = products.find((x) => x.price === 59.99)
  const r = await order([{ product: p._id, qty: 2 }])
  assert.equal(r.status, 201)
  // 119.98 items, free shipping, tax 18.00 -> 137.98
  assert.equal(r.data.shippingPrice, 0)
  assert.equal(r.data.totalPrice, 137.98)
})

test('rejects bad quantities, out of stock and unknown products', async () => {
  const p = products.find((x) => x.countInStock === 7)
  const out = products.find((x) => x.countInStock === 0)
  assert.equal((await order([{ product: p._id, qty: 8 }])).status, 400)
  assert.equal((await order([{ product: p._id, qty: 4 }, { product: p._id, qty: 4 }])).status, 400)
  assert.equal((await order([{ product: p._id, qty: 0 }])).status, 400)
  assert.equal((await order([{ product: out._id, qty: 1 }])).status, 400)
  assert.equal((await order([{ product: 'nope', qty: 1 }])).status, 400)
  assert.equal((await order([{ product: new mongoose.Types.ObjectId().toString(), qty: 1 }])).status, 400)
  assert.equal((await order([])).status, 400)
})

test('needs a login', async () => {
  assert.equal((await api('/orders/myorders')).status, 401)
  assert.equal((await order([{ product: products[0]._id, qty: 1 }], 'bad-token')).status, 401)
})

test('another user cannot see or pay my order', async () => {
  const mine = (await order([{ product: products[0]._id, qty: 1 }])).data
  assert.equal((await api(`/orders/${mine._id}`, { token: bob })).status, 404)
  assert.equal((await api(`/orders/${mine._id}/pay`, { method: 'PUT', token: bob, body: { demo: true } })).status, 404)
  assert.equal((await api(`/orders/${mine._id}`, { token: alice })).status, 200)
  const bobs = (await api('/orders/myorders', { token: bob })).data
  assert.equal(bobs.length, 0)
})

test('demo payment pays once', async () => {
  const mine = (await order([{ product: products[0]._id, qty: 1 }])).data
  const pay = (body) => api(`/orders/${mine._id}/pay`, { method: 'PUT', token: alice, body })
  assert.equal((await pay({ id: 'FAKE' })).status, 400)
  const paid = await pay({ demo: true })
  assert.equal(paid.status, 200)
  assert.equal(paid.data.isPaid, true)
  assert.equal(paid.data.paymentResult.id, `DEMO-${mine._id}`)
  assert.equal((await pay({ demo: true })).status, 400)
})

const stockOf = async (id) => (await api(`/products/${id}`)).data.countInStock

test('an order takes its items out of stock', async () => {
  const p = byName('Yoga')
  const before = await stockOf(p._id)
  assert.equal((await order([{ product: p._id, qty: 2 }, { product: p._id, qty: 1 }])).status, 201)
  assert.equal(await stockOf(p._id), before - 3)
})

test('buyers racing for the last item: one gets it, the others change no stock', async () => {
  const plenty = byName('Yoga')
  const last = byName('Gloves')
  const left = await stockOf(last._id)
  if (left > 1) assert.equal((await order([{ product: last._id, qty: left - 1 }])).status, 201)
  const before = await stockOf(plenty._id)
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      order([{ product: plenty._id, qty: 1 }, { product: last._id, qty: 1 }], i % 2 ? alice : bob)
    )
  )
  assert.deepEqual(results.map((r) => r.status).sort(), [201, ...Array(9).fill(400)])
  assert.equal(await stockOf(last._id), 0)
  assert.equal(await stockOf(plenty._id), before - 1)
})

test('two carts with the same last items in opposite order: one of them gets both', async () => {
  const pair = products.filter((p) => !/Yoga|Gloves/.test(p.name)).slice(0, 2)
  const stock = () => Promise.all(pair.map((p) => stockOf(p._id)))
  // Each cart wants more than half of what is left, so only one can get it.
  for (let left = await stock(); left.every((n) => n > 0); left = await stock()) {
    const cart = pair.map((p, i) => ({ product: p._id, qty: Math.floor(left[i] / 2) + 1 }))
    const results = await Promise.all([order(cart), order([...cart].reverse(), bob)])
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 400])
  }
})

test('stock goes back when the database refuses the order', async () => {
  const p = byName('Yoga')
  const before = await stockOf(p._id)
  await mongoose.connect(MONGO_URI, { dbName: DB_NAME })
  const rule = (validator) => mongoose.connection.db.command({ collMod: 'orders', validator })
  try {
    await rule({ neverSet: { $exists: true } })
    assert.equal((await order([{ product: p._id, qty: 1 }])).status, 500)
  } finally {
    await rule({})
    await mongoose.disconnect()
  }
  assert.equal(await stockOf(p._id), before)
})

test('an order without an address is refused before any stock is taken', async () => {
  const p = byName('Yoga')
  const before = await stockOf(p._id)
  const r = await api('/orders', { method: 'POST', token: alice, body: { orderItems: [{ product: p._id, qty: 1 }] } })
  assert.notEqual(r.status, 201)
  assert.equal(await stockOf(p._id), before)
})

test('admin-only routes refuse a normal user', async () => {
  assert.equal((await api('/orders', { token: alice })).status, 401)
  assert.equal((await api('/users', { token: alice })).status, 401)
  assert.equal((await api(`/products/${products[0]._id}`, { method: 'DELETE', token: alice })).status, 401)
})

test('login: right password works, wrong one is refused', async () => {
  const email = `alice-${DB_NAME}@example.com`
  assert.equal((await api('/users/login', { method: 'POST', body: { email, password: 'Test#pass1' } })).status, 200)
  assert.equal((await api('/users/login', { method: 'POST', body: { email, password: 'nope' } })).status, 401)
})

test('admin can delete a product and a user', async () => {
  await mongoose.connect(MONGO_URI, { dbName: DB_NAME })
  await mongoose.connection.db
    .collection('users')
    .updateOne({ email: `bob-${DB_NAME}@example.com` }, { $set: { isAdmin: true } })
  await mongoose.disconnect()
  const victim = products.find((x) => x.countInStock === 0)
  assert.equal((await api(`/products/${victim._id}`, { method: 'DELETE', token: bob })).status, 200)
  assert.equal((await api(`/products/${victim._id}`)).status, 404)
  const temp = await register('temp')
  const users = (await api('/users', { token: bob })).data
  const tempUser = users.find((u) => u.email.startsWith('temp-'))
  assert.equal((await api(`/users/${tempUser._id}`, { method: 'DELETE', token: bob })).status, 200)
  assert.equal((await api('/orders/myorders', { token: temp })).status, 401)
})

test('PayPal payment: right payee, amount, currency and order, and only once', async () => {
  const payments = {}
  const captured = []
  // Stands in for PayPal: a token, the payments listed above by id, and taking the money of one of them.
  const stub = http.createServer((req, res) => {
    const [, id, capture] = req.url.match(/\/orders\/(\w+)(\/capture)?$/) || []
    const answer = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    if (req.url === '/v1/oauth2/token') return answer(200, { access_token: 'stub' })
    if (id === 'DOWN') return answer(500, {})
    const found = payments[id]
    if (!found) return answer(404, {})
    if (!capture) return answer(200, found)
    if (found.refuse || found.busy || found.status !== 'APPROVED') return answer(422, { name: 'UNPROCESSABLE_ENTITY' })
    if (found.unclear) return answer(200, {})
    captured.push(id)
    found.busy = true // until the money is taken, reading the payment still says APPROVED
    setTimeout(() => {
      const [unit] = found.purchase_units
      unit.payments = { captures: [{ status: 'COMPLETED', amount: unit.amount }] }
      found.status = 'COMPLETED'
      // Like PayPal's short answer: what was bought is not repeated
      answer(201, { id, status: 'COMPLETED', purchase_units: [{ payments: unit.payments }] })
    }, 300)
  })
  await new Promise((r) => stub.listen(0, '127.0.0.1', r))
  const port = PORT - 300
  const base = `http://127.0.0.1:${port}/api`
  const shop = spawn(process.execPath, ['backend/server.js'], {
    env: { ...process.env, MONGO_URI, DB_NAME, PORT: String(port), JWT_SECRET: 'test-secret', NODE_ENV: 'test', PAYPAL_CLIENT_ID: 'stub', PAYPAL_APP_SECRET: 'stub', PAYPAL_MERCHANT_ID: 'SHOP123', PAYPAL_API_URL: `http://127.0.0.1:${stub.address().port}` },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let log = ''
  shop.stderr.on('data', (chunk) => (log += chunk))
  try {
    let up
    for (let i = 0; i < 60 && !up; i++) {
      up = await api('/products', { base }).then((r) => r.status === 200, () => false)
      if (!up) await new Promise((r) => setTimeout(r, 250))
    }
    assert.ok(up, 'server with PayPal did not start')

    const first = (await order([{ product: byName('Yoga')._id, qty: 1 }])).data
    const second = (await order([{ product: byName('Yoga')._id, qty: 1 }])).data
    const payment = (id, { orderId = first._id, payee = 'SHOP123', value = first.totalPrice.toFixed(2), currency_code = 'USD', status = 'COMPLETED', capture = 'COMPLETED' } = {}) => {
      const amount = { currency_code, value }
      payments[id] = {
        id,
        status,
        purchase_units: [{ custom_id: orderId, payee: { merchant_id: payee }, amount, payments: { captures: [{ status: capture, amount }] } }],
      }
    }
    const pay = (orderId, id) => api(`/orders/${orderId}/pay`, { method: 'PUT', token: alice, body: { id }, base })

    payment('PAYEE', { payee: 'OTHER' })
    payment('AMOUNT', { value: '0.01' })
    payment('CURRENCY', { currency_code: 'EUR' })
    payment('ORDER', { orderId: second._id })
    for (const id of ['PAYEE', 'AMOUNT', 'CURRENCY', 'ORDER']) assert.equal((await pay(first._id, id)).status, 400, id)
    assert.equal((await pay(first._id, 'DOWN')).status, 502)
    assert.equal((await api(`/orders/${first._id}/pay`, { method: 'PUT', token: alice, body: { demo: true }, base })).status, 400)
    assert.equal((await api(`/orders/${first._id}`, { token: alice })).data.isPaid, false)

    payment('GOOD')
    const paid = await pay(first._id, 'GOOD')
    assert.equal(paid.status, 200)
    assert.equal(paid.data.isPaid, true)
    // The first answer may get lost on the way; asking again about the same payment is fine.
    assert.equal((await pay(first._id, 'GOOD')).status, 200)
    // Even when PayPal would name the second order, a used payment is refused.
    payment('GOOD', { orderId: second._id })
    const again = await pay(second._id, 'GOOD')
    assert.equal(again.status, 400)
    assert.match(again.data.message, /already used/)

    // 402 tells the buyer's page that no money is held, so it may offer to pay again; 400 does not.
    // PayPal forgets a payment that was never finished.
    payment('CREATED', { orderId: second._id, status: 'CREATED' })
    payment('REFUSED', { orderId: second._id, status: 'APPROVED' })
    payments.REFUSED.refuse = true
    for (const capture of ['DECLINED', 'FAILED', 'REFUNDED', 'PENDING']) payment(capture, { orderId: second._id, capture })
    for (const id of ['CREATED', 'REFUSED', 'UNKNOWN', 'DECLINED', 'FAILED', 'REFUNDED']) assert.equal((await pay(second._id, id)).status, 402, id)
    assert.equal((await pay(second._id, 'PENDING')).status, 400)

    // The server takes the money, and only when the payment is right and the order still needs it.
    payment('CHEAP', { orderId: second._id, status: 'APPROVED', value: '0.01' })
    payment('SECOND', { status: 'APPROVED' })
    assert.equal((await pay(second._id, 'CHEAP')).status, 402)
    assert.equal((await pay(first._id, 'SECOND')).status, 400)
    assert.deepEqual(captured, [])

    // One approved payment sent twice at once is taken once.
    const third = (await order([{ product: byName('Yoga')._id, qty: 1 }])).data
    payment('TWICE', { orderId: third._id, status: 'APPROVED' })
    const twice = await Promise.all([pay(third._id, 'TWICE'), pay(third._id.toUpperCase(), 'TWICE')])
    assert.deepEqual(twice.map((r) => r.status), [200, 200])
    assert.deepEqual(captured, ['TWICE'])

    // Two payments approved in two tabs at the same moment: only one is taken.
    const fourth = (await order([{ product: byName('Yoga')._id, qty: 1 }])).data
    payment('LEFT', { orderId: fourth._id, status: 'APPROVED' })
    payment('RIGHT', { orderId: fourth._id, status: 'APPROVED' })
    const both = await Promise.all([pay(fourth._id, 'LEFT'), pay(fourth._id, 'RIGHT')])
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 400])
    assert.equal(captured.length, 2)

    // An answer that does not say what happened is not "no money taken", and the log names the payment.
    payment('UNCLEAR', { orderId: second._id, status: 'APPROVED' })
    payments.UNCLEAR.unclear = true
    assert.equal((await pay(second._id, 'UNCLEAR')).status, 502)
    assert.match(log, new RegExp(`UNCLEAR.*${second._id}`))

    // Two payments whose money is already taken: the one that lost is in the log for a refund.
    payment('TAB1', { orderId: second._id })
    payment('TAB2', { orderId: second._id })
    const tabs = await Promise.all([pay(second._id, 'TAB1'), pay(second._id, 'TAB2')])
    assert.deepEqual(tabs.map((r) => r.status).sort(), [200, 400])
    assert.match(log, new RegExp(`Second payment.*${tabs[0].status === 400 ? 'TAB1' : 'TAB2'}`))
  } finally {
    shop.kill()
    stub.close()
  }
})

test('a half-done PayPal setup shows no button and never pays for free', async () => {
  const all = { PAYPAL_CLIENT_ID: 'stub', PAYPAL_APP_SECRET: 'stub', PAYPAL_MERCHANT_ID: 'SHOP123' }
  const unpaid = (await order([{ product: byName('Yoga')._id, qty: 1 }])).data
  const port = PORT - 300
  const base = `http://127.0.0.1:${port}/api`
  for (const missing of Object.keys(all)) {
    const shop = spawn(process.execPath, ['backend/server.js'], {
      env: { ...process.env, MONGO_URI, DB_NAME, PORT: String(port), JWT_SECRET: 'test-secret', NODE_ENV: 'test', ...all, [missing]: '' },
      stdio: 'ignore',
    })
    const closed = new Promise((r) => shop.once('exit', r))
    try {
      let up
      for (let i = 0; i < 60 && !up; i++) {
        up = await api('/products', { base }).then((r) => r.status === 200, () => false)
        if (!up) await new Promise((r) => setTimeout(r, 250))
      }
      assert.ok(up, `server without ${missing} did not start`)
      assert.equal((await api('/config/paypal', { base })).status, 500, missing)
      const pay = await api(`/orders/${unpaid._id}/pay`, { method: 'PUT', token: alice, body: { demo: true }, base })
      assert.equal(pay.status, 400, missing)
    } finally {
      shop.kill()
      await closed
    }
  }
  assert.equal((await api(`/orders/${unpaid._id}`, { token: alice })).data.isPaid, false)
})

test('responses carry a content security policy and are not framable', async () => {
  const res = await fetch(BASE + '/products')
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/)
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/)
})

test('changing only the name keeps the password working', async () => {
  const token = await register('carol')
  const email = `carol-${DB_NAME}@example.com`
  assert.equal((await api('/users/profile', { method: 'PUT', token, body: { name: 'Carol Two' } })).status, 200)
  assert.equal((await api('/users/login', { method: 'POST', body: { email, password: 'Test#pass1' } })).status, 200)
})

test('login refuses query operators instead of an email', async () => {
  for (const email of [{ $ne: null }, { $regex: '^alice' }]) {
    const r = await api('/users/login', { method: 'POST', body: { email, password: 'Test#pass1' } })
    assert.notEqual(r.status, 200, JSON.stringify(email))
    assert.equal(r.data.token, undefined)
  }
})

test('a review rating must be a whole number from 1 to 5', async () => {
  const p = products[1]._id
  for (const rating of [1000, 0, -3, 2.5, true, ['5'], '0x3']) {
    const r = await api(`/products/${p}/reviews`, { method: 'POST', token: alice, body: { rating, comment: 'x' } })
    assert.equal(r.status, 400, String(rating))
  }
  assert.equal((await api(`/products/${p}/reviews`, { method: 'POST', token: alice, body: { rating: 5, comment: 'great' } })).status, 201)
})

test('search treats the keyword as text, not a pattern', async () => {
  const r = await api('/products?keyword=' + encodeURIComponent('('))
  assert.equal(r.status, 200)
  for (const x of r.data.products) assert.ok(x.name.includes('('))
  assert.equal((await api('/products?keyword=' + encodeURIComponent('.*'))).data.products.length, 0)
  assert.equal((await api('/products?pageNumber=-5')).status, 200)
})

test('admin user list does not include password hashes', async () => {
  const users = (await api('/users', { token: bob })).data
  assert.ok(users.length > 0)
  for (const u of users) assert.equal(u.password, undefined)
})

// Orders, stock and accounts. Bob is an admin from here on.
const put = (path, token, body) => api(path, { method: 'PUT', token, body })

test('an order is refused when the total the buyer saw is no longer the price', async () => {
  const p = byName('Yoga')
  const before = await stockOf(p._id)
  const body = {
    orderItems: [{ product: p._id, qty: 1 }],
    shippingAddress: { address: 'Test 1', city: 'Haifa', postalCode: '1', country: 'IL' },
    paymentMethod: 'PayPal',
  }
  const send = (totalPrice) => api('/orders', { method: 'POST', token: alice, body: { ...body, totalPrice } })
  assert.equal((await send('1.00')).status, 409)
  assert.equal(await stockOf(p._id), before)
  // 24.99 items, 10 shipping, 3.75 tax
  assert.equal((await send('38.74')).status, 201)
})

test('an unpaid order cannot be marked as delivered', async () => {
  const mine = (await order([{ product: byName('Yoga')._id, qty: 1 }])).data
  assert.equal((await put(`/orders/${mine._id}/deliver`, bob)).status, 400)
  await put(`/orders/${mine._id}/pay`, alice, { demo: true })
  const done = await put(`/orders/${mine._id}/deliver`, bob)
  assert.equal(done.status, 200)
  assert.equal(done.data.isDelivered, true)
})

test('a product cannot get a negative price or a broken stock count', async () => {
  const p = (await api(`/products/${byName('Yoga')._id}`)).data
  for (const bad of [{ price: -5 }, { countInStock: -1 }, { countInStock: 1.5 }]) {
    assert.equal((await put(`/products/${p._id}`, bob, { ...p, ...bad })).status, 400, JSON.stringify(bad))
  }
})

test('saving a product without a stock count keeps the stock buyers left', async () => {
  const { countInStock, ...p } = (await api(`/products/${byName('Yoga')._id}`)).data
  assert.equal((await order([{ product: p._id, qty: 1 }])).status, 201)
  assert.equal((await put(`/products/${p._id}`, bob, p)).status, 200)
  assert.equal(await stockOf(p._id), countInStock - 1)
  assert.equal((await put(`/products/${p._id}`, bob, { ...p, countInStock })).status, 200)
  assert.equal(await stockOf(p._id), countInStock)
})

test('an admin cannot delete their own account or drop their own admin rights', async () => {
  const me = (await api('/users/profile', { token: bob })).data
  assert.equal((await api(`/users/${me._id}`, { method: 'DELETE', token: bob })).status, 400)
  assert.equal((await put(`/users/${me._id}`, bob, { isAdmin: false })).status, 400)
  assert.equal((await put(`/users/${me._id}`, bob, { name: 'Bob', isAdmin: true })).status, 200)
  assert.equal((await api('/users', { token: bob })).status, 200)
})

test('an email that belongs to someone else is refused with a plain message', async () => {
  const taken = await put('/users/profile', alice, { email: `bob-${DB_NAME}@example.com` })
  assert.equal(taken.status, 400)
  assert.equal(taken.data.message, 'This email is already in use')
})

test('capital letters in an email are the same account, and old mixed-case accounts still sign in', async () => {
  const login = (email) => api('/users/login', { method: 'POST', body: { email, password: 'Test#pass1' } })
  const join = (email) => api('/users', { method: 'POST', body: { name: 'Dana', email, password: 'Test#pass1' } })
  assert.equal((await join(` Dana-${DB_NAME}@Example.com `)).data.email, `dana-${DB_NAME}@example.com`)
  assert.equal((await login(`DANA-${DB_NAME}@example.com`)).status, 200)
  assert.equal((await join(`dAnA-${DB_NAME}@example.com`)).status, 400)
  // Stored before emails were lowercased
  await mongoose.connect(MONGO_URI, { dbName: DB_NAME })
  await mongoose.connection.db
    .collection('users')
    .updateOne({ email: `dana-${DB_NAME}@example.com` }, { $set: { email: `Dana-${DB_NAME}@example.com` } })
  await mongoose.disconnect()
  assert.equal((await login(`Dana-${DB_NAME}@example.com`)).status, 200)
  assert.equal((await join(`dana-${DB_NAME}@example.com`)).status, 400)
})

test('sign-up and a password change need a real email and 8 characters', async () => {
  const join = (email, password) => api('/users', { method: 'POST', body: { name: 'Eve', email, password } })
  assert.equal((await join(`eve-${DB_NAME}@example.com`, '1')).status, 400)
  assert.equal((await join('not-an-email', 'Test#pass1')).status, 400)
  assert.equal((await put('/users/profile', alice, { password: '1' })).status, 400)
  assert.equal((await put('/users/profile', alice, { email: 'not-an-email' })).status, 400)
  assert.equal((await put('/users/profile', alice, { email: { $ne: 1 } })).status, 400)
})

test('a huge email is refused at once instead of freezing the server', async () => {
  const start = Date.now()
  const r = await fetch(`${BASE}/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.99' },
    body: JSON.stringify({ name: 'x', email: '@.'.repeat(1500) + ' x', password: 'Test#pass1' }),
  })
  assert.equal(r.status, 400)
  assert.ok(Date.now() - start < 1000)
})

test('an old email that would not pass today does not block saving the profile', async () => {
  const token = await register('frank')
  await mongoose.connect(MONGO_URI, { dbName: DB_NAME })
  await mongoose.connection.db
    .collection('users')
    .updateOne({ email: `frank-${DB_NAME}@example.com` }, { $set: { email: 'Frank@localhost' } })
  await mongoose.disconnect()
  const saved = await put('/users/profile', token, { name: 'Frank Two', email: 'Frank@localhost' })
  assert.equal(saved.status, 200)
  assert.equal(saved.data.email, 'Frank@localhost')
})

test('order lists start with the newest order', async () => {
  for (const [path, token] of [['/orders', bob], ['/orders/myorders', alice]]) {
    const dates = (await api(path, { token })).data.map((o) => o.createdAt)
    assert.ok(dates.length > 1)
    assert.deepEqual(dates, [...dates].sort().reverse(), path)
  }
})

test('an admin can upload a product photo, and only a photo', async () => {
  const upload = async (name, type) => {
    const form = new FormData()
    form.append('image', new Blob(['x'], { type }), name)
    const res = await fetch(`${BASE}/upload`, { method: 'POST', headers: { Authorization: `Bearer ${bob}` }, body: form })
    return { status: res.status, text: await res.text() }
  }
  const good = await upload('photo.png', 'image/png')
  assert.equal(good.status, 200, good.text)
  assert.equal((await fetch(BASE.replace('/api', '') + good.text)).status, 200)
  await rm(`.${good.text}`)
  assert.equal((await upload('page.html', 'image/png')).status, 400)
  assert.equal((await upload('photo.pngx', 'image/png')).status, 400)
})

test('login limit counts the visitor three hops back, not the changing proxy addresses', async () => {
  const statuses = []
  for (let i = 0; i < 11; i++) {
    const res = await fetch(BASE + '/users/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `192.0.2.${i}, 203.0.113.70, 198.51.100.${i}, 10.0.0.${i}` },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong' }),
    })
    statuses.push(res.status)
  }
  assert.deepEqual(statuses, [...Array(10).fill(401), 429])
})
