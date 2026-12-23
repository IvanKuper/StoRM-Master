import { test, expect } from '@playwright/test'
import mongoose from 'mongoose'

// Cart, orders and accounts in the cases where money, stock or access could go wrong.
const stamp = Date.now()
const password = 'Test#pass1'
let db, buyer, admin, products

const api = async (request, method, path, user, data) => {
  const res = await request.fetch(`/api${path}`, {
    method,
    data,
    // Another visitor address each time, so sign-ups here do not use up the limit of 10.
    headers: {
      'X-Forwarded-For': `10.${[1, 2, 3].map(() => Math.floor(Math.random() * 250)).join('.')}`,
      ...(user && { Authorization: `Bearer ${user.token}` }),
    },
  })
  return res.json()
}
const join = (request, name) =>
  api(request, 'POST', '/users', null, { name, email: `${name}-${stamp}@example.com`, password })

test.beforeAll(async ({ request }) => {
  db = await mongoose
    .createConnection(process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: process.env.STORM_E2E_DB })
    .asPromise()
  buyer = await join(request, 'buyer')
  admin = await join(request, 'boss')
  await db.collection('users').updateOne({ email: admin.email }, { $set: { isAdmin: true } })
  admin.isAdmin = true
  products = (await api(request, 'GET', '/products')).products
})
test.afterAll(() => db.close())

test.beforeEach(({ page }) =>
  page.route((url) => !['127.0.0.1', 'localhost'].includes(url.hostname), (route) => route.abort())
)

const named = (text) => products.find((p) => p.name.includes(text))
const address = { address: '1 Test Street', city: 'Testville', postalCode: '12345', country: 'Testland' }

// Opens the shop already signed in, with a cart; both are read from the browser's storage at start.
const enter = async (page, user, cart = []) => {
  await page.goto('/robots.txt')
  await page.evaluate(
    ([userInfo, cartItems, shippingAddress]) => {
      localStorage.setItem('userInfo', JSON.stringify(userInfo))
      localStorage.setItem('cartItems', JSON.stringify(cartItems))
      localStorage.setItem('shippingAddress', JSON.stringify(shippingAddress))
    },
    [user, cart.map(([p, qty]) => ({ product: p._id, name: p.name, image: p.image, price: p.price, countInStock: p.countInStock, qty })), address]
  )
}
const toPlaceOrder = async (page) => {
  await page.goto('/payment')
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Order Summary' })).toBeVisible()
}
const openProfile = async (page) => {
  await page.locator('#username').click()
  await page.getByText('Profile', { exact: true }).click()
}
const newOrder = (request, user = buyer) =>
  api(request, 'POST', '/orders', user, {
    orderItems: [{ product: named('Yoga')._id, qty: 1 }],
    shippingAddress: address,
    paymentMethod: 'PayPal',
  })

// Stands in for the PayPal script: a button that reports an approved payment. Taking the money is the server's work.
const fakePayPal = async (page) => {
  await page.addInitScript(() => {
    window.paypal = {
      Buttons: {
        driver: (_, { React }) => (props) =>
          React.createElement('button', { onClick: () => props.onApprove({ orderID: 'PAID1' }, {}) }, 'Fake PayPal'),
      },
    }
  })
  await page.route('**/api/config/paypal', (route) => route.fulfill({ body: 'stub' }))
}

test('a double click on Place Order makes one order', async ({ page, request }) => {
  const count = async () => (await api(request, 'GET', '/orders/myorders', buyer)).length
  const before = await count()
  await enter(page, buyer, [[named('Yoga'), 1]])
  await page.route('**/api/orders', async (route) => {
    await new Promise((r) => setTimeout(r, 400))
    await route.continue()
  })
  await toPlaceOrder(page)
  await page.getByRole('button', { name: 'Place Order' }).dblclick()
  await expect(page).toHaveURL(/\/order\//)
  await page.waitForLoadState('networkidle')
  expect(await count()).toBe(before + 1)
})

test('an empty cart cannot be ordered', async ({ page }) => {
  await enter(page, buyer)
  await toPlaceOrder(page)
  await expect(page.getByRole('button', { name: 'Place Order' })).toBeDisabled()
})

test('line totals are shown in whole cents', async ({ page }) => {
  await enter(page, buyer, [[named('Basketball'), 5]])
  await toPlaceOrder(page)
  await expect(page.getByText('5 x $34.99 = $174.95', { exact: true })).toBeVisible()
})

test('cart: a changed quantity survives checkout and Back, a removed item stays removed', async ({ page }) => {
  await enter(page, buyer)
  await page.goto(`/product/${named('Yoga')._id}`)
  await page.getByRole('button', { name: 'Add To Cart' }).click()
  const subtotal = page.getByRole('heading', { name: /Subtotal/ })
  await expect(subtotal).toContainText('(1)')
  await page.locator('select').selectOption('3')
  await expect(subtotal).toContainText('(3)')
  await page.getByRole('button', { name: 'Proceed To Checkout' }).click()
  await expect(page.getByRole('heading', { name: 'Shipping' })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'Shopping Cart' })).toBeVisible()
  await expect(subtotal).toContainText('(3)')

  await page.locator('button:has(.fa-trash)').click()
  await expect(page.getByText('Your cart is empty')).toBeVisible()
  await page.reload()
  await page.waitForLoadState('networkidle')
  await expect(page.getByText('Your cart is empty')).toBeVisible()
})

test('a price that changed is shown in the cart, and refused at the last step until the buyer sees it', async ({ page }) => {
  const mat = named('Yoga')
  const setPrice = (price) =>
    db.collection('products').updateOne({ _id: new mongoose.Types.ObjectId(mat._id) }, { $set: { price } })
  try {
    await enter(page, buyer, [[mat, 1]])
    await setPrice(30)
    await page.goto('/cart')
    await expect(page.getByText('$30.00').first()).toBeVisible()

    await toPlaceOrder(page)
    await setPrice(40)
    await page.getByRole('button', { name: 'Place Order' }).click()
    await expect(page.getByText(/A price has changed/)).toBeVisible()
    // 40 + 10 shipping + 6 tax
    await expect(page.locator('.list-group-item', { hasText: /^Total/ })).toContainText('$56.00')
    await page.getByRole('button', { name: 'Place Order' }).click()
    await expect(page).toHaveURL(/\/order\//)
    await expect(page.locator('.list-group-item', { hasText: /^Total/ })).toContainText('$56.00')
  } finally {
    await setPrice(mat.price)
  }
})

test('a refused payment is explained', async ({ page, request }) => {
  const order = await newOrder(request)
  await enter(page, buyer)
  await page.route('**/pay', (route) => route.fulfill({ status: 400, json: { message: 'Payment still pending' } }))
  await page.goto(`/order/${order._id}`)
  await page.getByRole('button', { name: 'Pay now (demo)' }).click()
  await expect(page.getByText('Payment still pending')).toBeVisible()
})

test('PayPal took the money but the shop could not check it: check again, never pay twice', async ({ page, request }) => {
  const order = await newOrder(request)
  await enter(page, buyer)
  await fakePayPal(page)
  const sent = []
  await page.route('**/pay', (route) => {
    sent.push(route.request().postDataJSON().id)
    return sent.length === 1
      ? route.fulfill({ status: 502, json: { message: 'Could not verify the payment with PayPal' } })
      : route.fulfill({ json: { ...order, isPaid: true } })
  })
  await page.goto(`/order/${order._id}`)
  await page.getByRole('button', { name: 'Fake PayPal' }).click()
  await expect(page.getByText('Could not verify the payment with PayPal')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Fake PayPal' })).toHaveCount(0)
  await page.reload()
  await expect(page.getByText('Please do not pay again')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Fake PayPal' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Check the payment again' }).click()
  await expect.poll(() => sent).toEqual(['PAID1', 'PAID1'])
})

test('PayPal refused the payment: the buyer is told and can pay again', async ({ page, request }) => {
  const order = await newOrder(request)
  await enter(page, buyer)
  await fakePayPal(page)
  await page.route('**/pay', (route) => route.fulfill({ status: 402, json: { message: 'The payment did not go through' } }))
  await page.goto(`/order/${order._id}`)
  await page.getByRole('button', { name: 'Fake PayPal' }).click()
  await expect(page.getByText('The payment did not go through')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Fake PayPal' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Fake PayPal' })).toBeVisible()
})

test('a payment that waits for a check in another tab is settled before a new one is sent', async ({ page, request }) => {
  const order = await newOrder(request)
  await enter(page, buyer)
  await fakePayPal(page)
  const sent = []
  let answer
  await page.route('**/pay', async (route) => {
    sent.push(route.request().postDataJSON().id)
    await new Promise((r) => (answer = r))
    await route.fulfill({ status: 402, json: { message: 'The payment did not go through' } })
  })
  await page.goto(`/order/${order._id}`)
  const button = page.getByRole('button', { name: 'Fake PayPal' })
  await expect(button).toBeVisible()
  await page.evaluate((id) => localStorage.setItem(`payment-${id}`, '{"id":"OTHERTAB"}'), order._id)
  await button.click()
  await expect.poll(() => sent).toEqual(['OTHERTAB'])
  await expect(button).toBeHidden() // no second click while the shop is asking
  answer()
  await expect(button).toBeVisible()
})

test('Back from another order still remembers the payment that waits for a check', async ({ page, request }) => {
  const [waiting, other] = [await newOrder(request), await newOrder(request)]
  await enter(page, buyer)
  await fakePayPal(page)
  await page.evaluate((id) => localStorage.setItem(`payment-${id}`, '{"id":"PAID1"}'), waiting._id)
  const row = (order) => page.locator('tr', { hasText: order._id }).locator('a, .btn').last()
  await page.goto('/profile')
  await row(waiting).click()
  await expect(page.getByText('Please do not pay again')).toBeVisible()
  await openProfile(page)
  await row(other).click()
  await expect(page.getByRole('button', { name: 'Fake PayPal' })).toBeVisible()
  await page.evaluate(() => window.history.go(-2)) // over the profile page, as with a long press on Back
  await expect(page.getByRole('heading', { name: `Order ${waiting._id}` })).toBeVisible()
  await expect(page.getByText('Please do not pay again')).toBeVisible()
})

test('an admin is not asked to pay for a customer', async ({ page, request }) => {
  const order = await newOrder(request)
  await enter(page, admin)
  await page.goto(`/order/${order._id}`)
  await expect(page.getByText('Not Paid')).toBeVisible()
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('button', { name: 'Pay now (demo)' })).toHaveCount(0)
})

test('the answer to Place Order got lost: the buyer is sent to look for the order first', async ({ page, request }) => {
  await newOrder(request)
  await enter(page, buyer, [[named('Yoga'), 1]])
  let saved
  await page.route('**/api/orders', async (route) => {
    saved = await (await route.fetch()).json()
    await route.abort()
  })
  await page.goto('/profile') // the list of orders is in memory from here on
  await expect(page.getByRole('heading', { name: 'My Orders' })).toBeVisible()
  await expect(page.locator('main tbody tr').first()).toBeVisible()
  await page.getByRole('link', { name: 'Cart' }).click()
  await page.getByRole('button', { name: 'Proceed To Checkout' }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Place Order' }).click()
  await expect(page.getByText(/may have been saved.*My Orders/)).toBeVisible()
  await openProfile(page)
  await expect(page.locator('main tbody tr', { hasText: saved._id })).toHaveCount(1)
})

test('an admin can open the order of a deleted user', async ({ page, request }) => {
  const gone = await join(request, 'gone')
  const order = await newOrder(request, gone)
  await api(request, 'DELETE', `/users/${gone._id}`, admin)
  await enter(page, admin)
  await page.goto(`/order/${order._id}`)
  await expect(page.getByRole('heading', { name: `Order ${order._id}` })).toBeVisible()
  await expect(page.getByText('Deleted user')).toBeVisible()
})

test('profile: a taken email is explained, a saved change is confirmed', async ({ page }) => {
  await enter(page, buyer)
  await page.goto('/profile')
  const email = page.getByPlaceholder('Enter email')
  await expect(email).toHaveValue(buyer.email)
  await email.fill(admin.email)
  await page.getByRole('button', { name: 'Update' }).click()
  await expect(page.getByText('This email is already in use')).toBeVisible()
  await email.fill(buyer.email)
  await page.getByPlaceholder('Enter name').fill('Buyer Two')
  await page.getByRole('button', { name: 'Update' }).click()
  await expect(page.getByText('Profile Updated')).toBeVisible()
  await expect(page.getByPlaceholder('Enter name')).toHaveValue('Buyer Two')
})

test('admin product edit: starts from the current stock and sends it only when changed', async ({ page, request }) => {
  const mat = named('Yoga')
  await enter(page, admin)
  await page.goto('/admin/productlist')
  const sent = []
  page.on('request', (r) => r.method() === 'PUT' && sent.push(r.postDataJSON()))
  const edit = () => page.locator('tr', { hasText: mat.name }).locator('.btn:has(.fa-edit)').click()
  await edit()
  await expect(page.getByPlaceholder('Enter name')).toHaveValue(mat.name)
  await page.getByPlaceholder('Enter price').fill('25.5')
  await page.getByPlaceholder('Enter price').press('Enter') // no blur first
  await expect(page.getByRole('heading', { name: 'Products' })).toBeVisible()
  expect(sent[0].price).toBe('25.5')
  expect(sent[0].countInStock).toBeUndefined()

  await newOrder(request) // a sale while the admin is on the list
  const { countInStock } = await api(request, 'GET', `/products/${mat._id}`)
  await edit()
  await expect(page.getByPlaceholder('Enter countInStock')).toHaveValue(String(countInStock))
  await page.getByPlaceholder('Enter countInStock').fill('50')
  await page.getByPlaceholder('Enter price').fill(String(mat.price))
  await page.getByRole('button', { name: 'Update' }).click()
  await expect(page.getByRole('heading', { name: 'Products' })).toBeVisible()
  expect((await api(request, 'GET', `/products/${mat._id}`)).countInStock).toBe(50)
})

test('a link to a missing product, user or someone else\'s order shows a message, not a blank page', async ({ page, request }) => {
  const none = '0123456789abcdef01234567'
  const order = await newOrder(request)
  await enter(page, admin)
  for (const [path, text] of [
    [`/product/${none}`, 'Product not found'],
    [`/admin/product/${none}/edit`, 'Product not found'],
    [`/admin/user/${none}/edit`, 'User not found'],
    [`/order/${none}`, 'Order not found'],
  ]) {
    await page.goto(path)
    await expect(page.getByText(text), path).toBeVisible()
  }
  // Signed out: sign in first, then the order opens
  await page.evaluate(() => localStorage.clear())
  await page.goto(`/order/${order._id}`)
  await page.getByPlaceholder('Enter email').fill(buyer.email)
  await page.getByPlaceholder('Enter password').fill(password)
  await page.getByRole('button', { name: 'Sign In' }).click()
  await expect(page.getByRole('heading', { name: `Order ${order._id}` })).toBeVisible()
})

test('product page: shows the stock left after an order, and a new review at once', async ({ page, request }) => {
  const mat = named('Yoga')
  const stock = () => page.locator('.card select option').count()
  await enter(page, buyer)
  await page.goto('/')
  const open = () => page.locator(`.card a[href="/product/${mat._id}"]`).last().click()
  await open()
  await expect(page.getByRole('button', { name: 'Add To Cart' })).toBeVisible()
  const before = await stock()
  await page.getByRole('link', { name: 'Go Back' }).click()
  await newOrder(request)
  await open()
  await expect.poll(stock).toBe(before - 1)

  await page.getByLabel('Rating').selectOption('4')
  await page.getByLabel('Comment').fill('Good grip')
  await page.getByRole('button', { name: 'Submit' }).click()
  await expect(page.getByText('Review submitted successfully')).toBeVisible()
  await expect(page.locator('p', { hasText: 'Good grip' })).toBeVisible()
})

test('admin user list: a refused delete is explained', async ({ page }) => {
  await enter(page, admin)
  await page.goto('/admin/userlist')
  page.once('dialog', (d) => d.accept())
  await page.locator('tr', { hasText: admin.email }).locator('.btn:has(.fa-trash)').click()
  await expect(page.getByText('You cannot delete your own account')).toBeVisible()
})

test.describe('phone', () => {
  test.use({ viewport: { width: 375, height: 800 } })

  test('order and admin tables show their buttons without scrolling sideways', async ({ page, request }) => {
    await newOrder(request, admin)
    await enter(page, admin)
    for (const path of ['/profile', '/admin/orderlist', '/admin/productlist', '/admin/userlist']) {
      await page.goto(path)
      const last = page.locator('main tbody tr').first().locator('td').last()
      await expect(last).toBeVisible()
      const { x, width } = await last.boundingBox()
      await page.screenshot({ path: `test-results/phone${path.replaceAll('/', '-')}.png` })
      expect.soft(x + width, `${path} hides its buttons`).toBeLessThanOrEqual(375)
    }
    // The title next to the Create Product button is not cut in the middle of the word
    await page.goto('/admin/productlist')
    const title = page.getByRole('heading', { name: 'Products', exact: true })
    await title.evaluate((h) => (h.style.fontSize = '2.4rem')) // the shop's own font is wider than the fallback here
    const fits = await title.evaluate((h) => {
      const range = document.createRange()
      range.selectNodeContents(h)
      return range.getClientRects().length
    })
    expect(fits, 'lines in the title').toBe(1)
  })
})
