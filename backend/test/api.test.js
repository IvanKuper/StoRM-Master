// End-to-end API test: starts the real server against a throwaway database.
// Needs a MongoDB: TEST_MONGO_URI (default mongodb://127.0.0.1:27017). Run: npm test
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import mongoose from 'mongoose'

const MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017'
const DB_NAME = `storm_test_${process.pid}`
const PORT = 5600 + (process.pid % 300)
const BASE = `http://127.0.0.1:${PORT}/api`

let server
const api = async (path, { method = 'GET', body, token } = {}) => {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }),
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

const register = async (name) =>
  (
    await api('/users', {
      method: 'POST',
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
