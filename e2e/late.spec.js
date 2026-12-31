import { test, expect } from '@playwright/test'
import mongoose from 'mongoose'

// Slow answers that arrive after the visitor has moved on must not show or save the wrong item.
const stamp = Date.now()
let db, admin, bob, ann, products

const api = async (request, method, path, user, data) =>
  (
    await request.fetch(`/api${path}`, {
      method,
      data,
      headers: { 'X-Forwarded-For': `10.8.${Math.floor(Math.random() * 250)}.7`, ...(user && { Authorization: `Bearer ${user.token}` }) },
    })
  ).json()
const join = (request, name) =>
  api(request, 'POST', '/users', null, { name, email: `late-${name}-${stamp}@example.com`, password: 'Test#pass1' })

test.beforeAll(async ({ request }) => {
  db = await mongoose
    .createConnection(process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: process.env.STORM_E2E_DB })
    .asPromise()
  admin = await join(request, 'Chief')
  bob = await join(request, 'Bob')
  ann = await join(request, 'Ann')
  await db.collection('users').updateOne({ email: admin.email }, { $set: { isAdmin: true } })
  admin.isAdmin = true
  products = (await api(request, 'GET', '/products')).products
})
test.afterAll(() => db.close())
test.beforeEach(({ page }) =>
  page.route((url) => !['127.0.0.1', 'localhost'].includes(url.hostname), (route) => route.abort())
)

const named = (text) => products.find((p) => p.name.includes(text))
const signIn = async (page, user) => {
  await page.goto('/robots.txt')
  await page.evaluate((u) => localStorage.setItem('userInfo', JSON.stringify(u)), user)
}
// Keeps the first matching answer back until the returned function is called; with `error` it is a failure
const hold = async (page, method, path, error) => {
  let release, taken
  const gate = new Promise((resolve) => (release = resolve))
  await page.route(
    (url) => (url.pathname + url.search).includes(path),
    async (route) => {
      if (taken || route.request().method() !== method) return route.fallback()
      taken = true
      const answer = error ? { status: 500, json: { message: error } } : { response: await route.fetch() }
      await gate
      await route.fulfill(answer)
    }
  )
  return async () => {
    const answer = page.waitForResponse((r) => r.request().method() === method && r.url().includes(path))
    release()
    await (await answer).finished()
    await page.waitForTimeout(300)
  }
}
const edit = (page, text) => page.locator('tr', { hasText: text }).locator('.btn:has(.fa-edit)').click()
const open = (page, name) => page.locator('.card a .card-title', { hasText: name }).click()

test('product: the page keeps the product of its address', async ({ page }) => {
  await page.goto('/')
  const release = await hold(page, 'GET', `/api/products/${named('Yoga')._id}`)
  await open(page, 'Yoga')
  await page.goBack()
  await open(page, 'Soccer')
  await expect(page.locator('h3')).toHaveText(named('Soccer').name)
  await release()
  await expect(page).toHaveURL(new RegExp(named('Soccer')._id))
  await expect(page.locator('h3')).toHaveText(named('Soccer').name)
})

test('search: the list belongs to the last search', async ({ page }) => {
  await page.goto('/')
  const release = await hold(page, 'GET', 'keyword=basketball')
  const box = page.getByPlaceholder('Search Products...')
  for (const text of ['basketball', 'yoga']) {
    await box.fill(text)
    await page.getByRole('button', { name: 'Search' }).click()
  }
  const titles = page.locator('.card a .card-title')
  await expect(titles).toHaveText([named('Yoga').name])
  await release()
  await expect(titles).toHaveText([named('Yoga').name])
})

test('cart: the last quantity counts, and a removed item stays removed', async ({ page }) => {
  const mat = named('Yoga')
  await page.goto(`/cart/${mat._id}?qty=1`)
  await expect(page).toHaveURL(/\/cart$/)
  await page.waitForLoadState('networkidle')
  const qty = page.getByRole('combobox', { name: `Quantity of ${mat.name}` })
  let release = await hold(page, 'GET', `/api/products/${mat._id}`)
  await qty.selectOption('3')
  await qty.selectOption('5')
  await expect(qty).toHaveValue('5')
  await release()
  await expect(qty).toHaveValue('5')

  release = await hold(page, 'GET', `/api/products/${mat._id}`)
  await qty.selectOption('2')
  await page.getByRole('button', { name: `Remove ${mat.name}` }).click()
  await release()
  await expect(page.getByText('Your cart is empty')).toBeVisible()
})

test('admin, product: a late answer about another product does not lose a stock change', async ({ page, request }) => {
  const [first, second] = [named('Yoga'), named('Soccer')]
  expect(first.countInStock).not.toBe(second.countInStock)
  await signIn(page, admin)
  await page.goto('/admin/productlist')
  const release = await hold(page, 'GET', `/api/products/${first._id}`)
  await edit(page, first.name)
  await page.getByRole('link', { name: 'Go Back' }).click()
  await edit(page, second.name)
  await expect(page.getByLabel('Name')).toHaveValue(second.name)
  await release()
  await page.getByLabel('Count In Stock').fill(String(first.countInStock))
  await page.getByRole('button', { name: 'Update' }).click()
  await expect(page).toHaveURL(/productlist/)
  expect((await api(request, 'GET', `/products/${second._id}`)).countInStock).toBe(first.countInStock)
})

test('admin, product: a slow save does not close the form of the next product', async ({ page }) => {
  await signIn(page, admin)
  await page.goto('/admin/productlist')
  await edit(page, named('Yoga').name)
  await expect(page.getByLabel('Name')).toHaveValue(named('Yoga').name)
  const release = await hold(page, 'PUT', `/api/products/${named('Yoga')._id}`)
  await page.getByRole('button', { name: 'Update' }).click()
  await page.getByRole('link', { name: 'Go Back' }).click()
  await edit(page, named('Soccer').name)
  await expect(page.getByLabel('Name')).toHaveValue(named('Soccer').name)
  await page.getByLabel('Brand').fill('Half typed')
  await release()
  await expect(page).toHaveURL(new RegExp(named('Soccer')._id))
  await expect(page.getByLabel('Brand')).toHaveValue('Half typed')
})

test('admin, user: late answers about another user leave the open form alone', async ({ page }) => {
  await signIn(page, admin)
  await page.goto('/admin/userlist')
  let release = await hold(page, 'GET', `/api/users/${bob._id}`)
  await edit(page, bob.email)
  await page.getByRole('link', { name: 'Go Back' }).click()
  await edit(page, ann.email)
  await expect(page.getByLabel('Name')).toHaveValue('Ann')
  await page.getByLabel('Name').fill('Half typed')
  await release()
  await expect(page.getByLabel('Name')).toHaveValue('Half typed')

  await page.getByRole('link', { name: 'Go Back' }).click()
  await edit(page, bob.email)
  await expect(page.getByLabel('Name')).toHaveValue('Bob')
  release = await hold(page, 'PUT', `/api/users/${bob._id}`)
  await page.getByRole('button', { name: 'Update' }).click()
  await page.getByRole('link', { name: 'Go Back' }).click()
  await edit(page, ann.email)
  await expect(page.getByLabel('Name')).toHaveValue('Ann')
  await page.getByLabel('Name').fill('Half typed')
  await release()
  await expect(page).toHaveURL(new RegExp(ann._id))
  await expect(page.getByLabel('Name')).toHaveValue('Half typed')
})

test('profile: shows the admin, not the user who was edited before', async ({ page }) => {
  await signIn(page, admin)
  await page.goto('/admin/userlist')
  await edit(page, bob.email)
  await expect(page.getByLabel('Name')).toHaveValue('Bob')
  await page.locator('#username').click()
  await page.locator('a[href="/profile"]').click()
  await expect(page.getByRole('heading', { name: 'User Profile' })).toBeVisible()
  await page.waitForTimeout(500)
  await expect(page.getByLabel('Name')).toHaveValue('Chief')
  await expect(page.getByLabel('Email Address')).toHaveValue(admin.email)
})

test('review: a slow answer says nothing on the next product and keeps the text typed there', async ({ page }) => {
  await signIn(page, ann)
  await page.goto(`/product/${named('Yoga')._id}`)
  await page.getByLabel('Rating').selectOption('4')
  await page.getByLabel('Comment').fill('Good mat')
  const release = await hold(page, 'POST', `/api/products/${named('Yoga')._id}/reviews`)
  await page.getByRole('button', { name: 'Submit' }).click()
  await page.getByRole('link', { name: 'Go Back' }).click()
  await open(page, 'Soccer')
  await expect(page.locator('h3')).toHaveText(named('Soccer').name)
  await page.getByLabel('Comment').fill('Half typed')
  await release()
  await expect(page.getByLabel('Comment')).toHaveValue('Half typed')
  await expect(page.getByText('Review submitted')).toHaveCount(0)
})

test('admin, product: while a picture is uploaded no other can be chosen and nothing is saved', async ({ page }) => {
  await signIn(page, admin)
  await page.goto(`/admin/product/${named('Yoga')._id}/edit`)
  await expect(page.getByLabel('Name')).toHaveValue(named('Yoga').name)
  let release
  await page.route('**/api/upload', async (route) => {
    await new Promise((resolve) => (release = resolve))
    await route.fulfill({ body: '/uploads/new.jpg' })
  })
  await page.locator('#image-file').setInputFiles({ name: 'new.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('x') })
  await expect(page.locator('#image-file')).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Update' })).toBeDisabled()
  release()
  await expect(page.locator('#image')).toHaveValue('/uploads/new.jpg')
  await expect(page.getByRole('button', { name: 'Update' })).toBeEnabled()
})

test('order: a slow answer to Place Order keeps what was put in the cart meanwhile', async ({ page }) => {
  await signIn(page, bob)
  await page.evaluate(() =>
    localStorage.setItem('shippingAddress', JSON.stringify({ address: 'a', city: 'b', postalCode: 'c', country: 'd' }))
  )
  const checkout = async () => {
    await page.getByRole('button', { name: 'Proceed To Checkout' }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { name: 'Order Summary' })).toBeVisible()
  }
  await page.goto(`/cart/${named('Yoga')._id}?qty=1`)
  await expect(page).toHaveURL(/\/cart$/)
  await checkout()
  const release = await hold(page, 'POST', '/api/orders')
  await page.getByRole('button', { name: 'Place Order' }).click()
  await page.locator('a.navbar-brand').click()
  await open(page, 'Soccer')
  await page.getByRole('button', { name: 'Add To Cart' }).click()
  const line = (name) => page.getByRole('combobox', { name: `Quantity of ${name}` })
  await expect(line(named('Soccer').name)).toBeVisible()
  await release()
  await expect(line(named('Soccer').name)).toBeVisible()
  await expect(line(named('Yoga').name)).toHaveCount(0)
  // The next checkout is about the new cart, not the order that was answered late
  await checkout()
  await expect(page).toHaveURL(/\/placeorder$/)
  await expect(page.locator('main')).toContainText(named('Soccer').name)
})

test('admin: a slow save that fails is told by name and does not disturb the next save', async ({ page }) => {
  await signIn(page, admin)
  const told = []
  page.on('dialog', (dialog) => {
    told.push(dialog.message())
    return dialog.accept()
  })
  for (const [list, path, first, second] of [
    ['productlist', 'products', { id: named('Yoga')._id, name: named('Yoga').name }, { id: named('Soccer')._id, name: named('Soccer').name }],
    ['userlist', 'users', { id: bob._id, name: 'Bob' }, { id: ann._id, name: 'Ann' }],
  ]) {
    const row = (item) => page.locator('tr', { hasText: item.id }).locator('.btn:has(.fa-edit)').click()
    await page.goto(`/admin/${list}`)
    await row(first)
    await expect(page.getByLabel('Name')).toHaveValue(first.name)
    const fail = await hold(page, 'PUT', `/api/${path}/${first.id}`, 'The database is away')
    await page.getByRole('button', { name: 'Update' }).click()
    await page.getByRole('link', { name: 'Go Back' }).click()
    await row(second)
    await expect(page.getByLabel('Name')).toHaveValue(second.name)
    const save = await hold(page, 'PUT', `/api/${path}/${second.id}`)
    await page.getByRole('button', { name: 'Update' }).click()
    await fail()
    await expect(page.locator('.alert')).toHaveCount(0)
    await save()
    await expect(page).toHaveURL(new RegExp(`/admin/${list}$`))
    expect(told.pop()).toBe(`${first.name} was not saved: The database is away`)
  }
})

test('review: a slow failure does not disturb the review of the next product', async ({ page, request }) => {
  const text = `Good ball ${Date.now()}`
  await signIn(page, await join(request, `Rita${Date.now()}`))
  await page.goto(`/product/${named('Tennis')._id}`)
  const write = async (text) => {
    await page.getByLabel('Rating').selectOption('4')
    await page.getByLabel('Comment').fill(text)
    await page.getByRole('button', { name: 'Submit' }).click()
  }
  const fail = await hold(page, 'POST', `/api/products/${named('Tennis')._id}/reviews`, 'The database is away')
  await write('Good balls')
  await page.getByRole('link', { name: 'Go Back' }).click()
  await open(page, 'Soccer')
  await expect(page.locator('h3')).toHaveText(named('Soccer').name)
  const save = await hold(page, 'POST', `/api/products/${named('Soccer')._id}/reviews`)
  await write(text)
  await fail()
  await expect(page.getByText('The database is away')).toHaveCount(0)
  await save()
  await expect(page.getByText('Review submitted successfully')).toBeVisible()
  await expect(page.getByText(text)).toBeVisible()
})

test('review: saved while the same product is still loading again, it is confirmed and shown', async ({ page, request }) => {
  const text = `Good weight ${Date.now()}`
  await signIn(page, await join(request, `Nora${Date.now()}`))
  await page.goto(`/product/${named('Dumbbell')._id}`)
  await page.getByLabel('Rating').selectOption('5')
  await page.getByLabel('Comment').fill(text)
  const save = await hold(page, 'POST', `/api/products/${named('Dumbbell')._id}/reviews`)
  await page.getByRole('button', { name: 'Submit' }).click()
  await page.getByRole('link', { name: 'Go Back' }).click()
  const load = await hold(page, 'GET', `/api/products/${named('Dumbbell')._id}`)
  await open(page, 'Dumbbell')
  await expect(page.getByLabel('Comment')).toHaveValue('')
  await save()
  await expect(page.getByText('Review submitted successfully')).toBeVisible()
  await expect(page.locator('p', { hasText: text })).toBeVisible()
  await load()
  await expect(page.locator('p', { hasText: text })).toBeVisible()
})

test('review: leaving and coming back to the same product still shows it', async ({ page, request }) => {
  const text = `Heavy enough ${Date.now()}`
  await signIn(page, await join(request, `Rita${Date.now()}`))
  await page.goto(`/product/${named('Dumbbell')._id}`)
  await page.getByLabel('Rating').selectOption('5')
  await page.getByLabel('Comment').fill(text)
  // The shop gets to it only after the page was opened again
  let post
  await page.route('**/reviews', async (route) => {
    await new Promise((resolve) => (post = resolve))
    await route.continue()
  })
  await page.getByRole('button', { name: 'Submit' }).click()
  await page.getByRole('link', { name: 'Go Back' }).click()
  await open(page, 'Dumbbell')
  await expect(page.getByLabel('Comment')).toHaveValue('')
  await expect(page.getByText(text)).toHaveCount(0)
  post()
  await expect(page.getByText('Review submitted successfully')).toBeVisible()
  await expect(page.locator('p', { hasText: text })).toBeVisible()
})

test('order: answered after the buyer left, it is told and listed under My Orders', async ({ page, request }) => {
  // A short name: the order stays in the admin list, whose width on a phone is tested too
  const buyer = await join(request, `O${Date.now() % 10000}`)
  const told = []
  page.on('dialog', (dialog) => {
    told.push(dialog.message())
    return dialog.accept()
  })
  await signIn(page, buyer)
  await page.evaluate(() =>
    localStorage.setItem('shippingAddress', JSON.stringify({ address: 'a', city: 'b', postalCode: 'c', country: 'd' }))
  )
  const profile = async () => {
    await page.locator('#username').click()
    await page.locator('a[href="/profile"]').click()
    await expect(page.getByLabel('Name')).toHaveValue(buyer.name)
  }
  await page.goto(`/product/${named('Yoga')._id}`)
  await profile()
  await expect(page.locator('tbody tr')).toHaveCount(0)
  await page.goBack()
  await page.getByRole('button', { name: 'Add To Cart' }).click()
  await page.getByRole('button', { name: 'Proceed To Checkout' }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  const release = await hold(page, 'POST', '/api/orders')
  await page.getByRole('button', { name: 'Place Order' }).click()
  await page.locator('a.navbar-brand').click()
  await release()
  expect(told).toEqual(['Your order was placed. It is under My Orders in your profile.'])
  await profile()
  await expect(page.locator('tbody tr')).toHaveCount(1)
})

test('admin: Update pressed twice saves once and says a failure once', async ({ page }) => {
  await signIn(page, admin)
  const told = []
  page.on('dialog', (dialog) => {
    told.push(dialog.message())
    return dialog.accept()
  })
  for (const [list, path, id] of [
    ['productlist', 'products', named('Yoga')._id],
    ['userlist', 'users', bob._id],
  ]) {
    let sent = 0
    await page.goto(`/admin/${list}`)
    await page.locator('tr', { hasText: id }).locator('.btn:has(.fa-edit)').click()
    await expect(page.getByLabel('Name')).not.toHaveValue('')
    await page.route(`**/api/${path}/${id}`, async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback()
      sent += 1
      await new Promise((resolve) => setTimeout(resolve, 500))
      await route.fulfill({ status: 400, json: { message: 'Not possible' } })
    })
    await page.getByRole('button', { name: 'Update' }).dblclick()
    await expect(page.locator('.alert')).toHaveText(/Not possible/)
    await page.waitForTimeout(700)
    expect(sent).toBe(1)
    expect(told).toEqual([])
    await expect(page.getByRole('button', { name: 'Update' })).toBeEnabled()
  }
})

test('admin: a save that got no answer is not called lost, and goes by the name in the list', async ({ page }) => {
  await signIn(page, admin)
  const told = []
  page.on('dialog', (dialog) => {
    told.push(dialog.message())
    return dialog.accept()
  })
  for (const [list, path, id, name] of [
    ['productlist', 'products', named('Yoga')._id, named('Yoga').name],
    ['userlist', 'users', bob._id, 'Bob'],
  ]) {
    await page.goto(`/admin/${list}`)
    await page.locator('tr', { hasText: id }).locator('.btn:has(.fa-edit)').click()
    await expect(page.getByLabel('Name')).toHaveValue(name)
    await page.getByLabel('Name').fill('Renamed')
    let drop
    await page.route(`**/api/${path}/${id}`, async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback()
      await new Promise((resolve) => (drop = resolve))
      await route.abort()
    })
    await page.getByRole('button', { name: 'Update' }).click()
    await page.getByRole('link', { name: 'Go Back' }).click()
    await expect(page.locator('tbody')).toBeVisible()
    drop()
    await expect.poll(() => told.pop()).toBe(`${name} may not have been saved: Network Error`)
  }
})
