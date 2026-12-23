import { test, expect } from '@playwright/test'

// One unique shopper per run, so a re-run never trips over an earlier sign-up.
const stamp = Date.now()
const shopper = { name: 'E2E Shopper', email: `e2e-${stamp}@example.com`, password: 'Test#pass1' }
const address = { address: '1 Test Street', city: 'Testville', postal: '12345', country: 'Testland' }

let errors
test.beforeEach(async ({ page }) => {
  errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  // Only the local server is needed: fonts, icon CDNs and the PayPal SDK are blocked.
  await page.route((url) => !['127.0.0.1', 'localhost'].includes(url.hostname), (route) => route.abort())
})

const openFirstProduct = async (page) => {
  await page.goto('/')
  await page.locator('.card a[href^="/product/"]').first().click()
  await expect(page.getByRole('button', { name: 'Add To Cart' })).toBeVisible()
}

async function register(page, user = shopper) {
  await page.goto('/register')
  await page.getByPlaceholder('Enter name').fill(user.name)
  await page.getByPlaceholder('Enter email').fill(user.email)
  await page.getByPlaceholder('Enter password').fill(user.password)
  await page.getByPlaceholder('Confirm password').fill(user.password)
  await page.getByRole('button', { name: 'Register' }).click()
}

test.describe.configure({ mode: 'serial' })

test('home page lists the sample products with prices and a search box', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveTitle(/StoRM/i)
  await expect(page.getByRole('heading', { name: 'Latest Products' })).toBeVisible()
  expect(await page.locator('.card a[href^="/product/"]').count()).toBeGreaterThan(3)
  await expect(page.getByText('Match Soccer Ball').first()).toBeVisible()
  await expect(page.getByPlaceholder('Search Products...')).toBeVisible()
  expect(errors).toEqual([])
})

test('searching narrows the list; a search with no match says so', async ({ page }) => {
  await page.goto('/')
  await page.getByPlaceholder('Search Products...').fill('basketball')
  await page.getByRole('button', { name: 'Search' }).click()
  await expect(page).toHaveURL(/search\?q=basketball/)
  await expect(page.getByText('Indoor/Outdoor Basketball').first()).toBeVisible()
  await expect(page.getByText('Match Soccer Ball')).toHaveCount(0)

  await page.getByPlaceholder('Search Products...').fill('zzzzqqqq')
  await page.getByRole('button', { name: 'Search' }).click()
  await expect(page.locator('.card a[href^="/product/"]')).toHaveCount(0)
})

test('product page shows price, stock and quantity; Add To Cart opens the cart', async ({ page }) => {
  await openFirstProduct(page)
  await expect(page.getByText('In Stock')).toBeVisible()
  await expect(page.getByText(/^Price:/).first()).toBeVisible()
  await page.getByRole('button', { name: 'Add To Cart' }).click()
  await expect(page).toHaveURL(/\/cart/)
  await expect(page.getByRole('heading', { name: 'Shopping Cart' })).toBeVisible()
  await expect(page.getByText(/Subtotal \(1\)/)).toBeVisible()
})

test('cart: changing the quantity updates the subtotal, the trash button empties it', async ({ page }) => {
  await openFirstProduct(page)
  await page.getByRole('button', { name: 'Add To Cart' }).click()
  const subtotal = () => page.getByRole('heading', { name: /Subtotal/ })
  await expect(subtotal()).toContainText('(1)')
  await page.locator('select').selectOption('3')
  await expect(subtotal()).toContainText('(3)')
  await page.locator('button:has(.fa-trash)').click()
  await expect(page.getByText('Your cart is empty')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Proceed To Checkout' })).toBeDisabled()
})

test('sign-up checks the password twice, then signs the shopper in', async ({ page }) => {
  await page.goto('/register')
  await page.getByPlaceholder('Enter name').fill(shopper.name)
  await page.getByPlaceholder('Enter email').fill(shopper.email)
  await page.getByPlaceholder('Enter password').fill(shopper.password)
  await page.getByPlaceholder('Confirm password').fill('something-else')
  await page.getByRole('button', { name: 'Register' }).click()
  await expect(page.getByText('Passwords do not match')).toBeVisible()

  await register(page)
  await expect(page.getByRole('link', { name: shopper.name }).or(page.getByText(shopper.name, { exact: true }))).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Latest Products' })).toBeVisible()
})

test('registering the same email twice is refused', async ({ page }) => {
  await register(page)
  await expect(page.locator('.alert-danger')).toBeVisible()
})

test('login: a wrong password is refused, the right one signs in, logout signs out', async ({ page }) => {
  await page.goto('/login')
  await page.getByPlaceholder('Enter email').fill(shopper.email)
  await page.getByPlaceholder('Enter password').fill('wrong-password')
  await page.getByRole('button', { name: 'Sign In' }).click()
  await expect(page.locator('.alert-danger')).toBeVisible()

  await page.getByPlaceholder('Enter password').fill(shopper.password)
  await page.getByRole('button', { name: 'Sign In' }).click()
  await expect(page.getByText(shopper.name, { exact: true })).toBeVisible()

  await page.getByText(shopper.name, { exact: true }).click()
  await page.getByRole('link', { name: 'Logout' }).or(page.getByText('Logout', { exact: true })).first().click()
  await expect(page.getByText('Sign In').first()).toBeVisible()
})

test('checkout: cart, sign in, shipping, payment, place order, pay with the demo payment', async ({ page }) => {
  await openFirstProduct(page)
  await page.getByRole('button', { name: 'Add To Cart' }).click()
  await page.getByRole('button', { name: 'Proceed To Checkout' }).click()

  // Not signed in yet: checkout sends the shopper to the login page first.
  await expect(page).toHaveURL(/login/)
  await page.getByPlaceholder('Enter email').fill(shopper.email)
  await page.getByPlaceholder('Enter password').fill(shopper.password)
  await page.getByRole('button', { name: 'Sign In' }).click()

  await expect(page.getByRole('heading', { name: 'Shipping' })).toBeVisible()
  await page.getByPlaceholder('Enter address').fill(address.address)
  await page.getByPlaceholder('Enter city').fill(address.city)
  await page.getByPlaceholder('Enter postal code').fill(address.postal)
  await page.getByPlaceholder('Enter country').fill(address.country)
  await page.getByRole('button', { name: 'Continue' }).click()

  await expect(page.getByRole('heading', { name: 'Payment Method' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()

  await expect(page.getByRole('heading', { name: 'Order Summary' })).toBeVisible()
  await expect(page.getByText(address.address, { exact: false })).toBeVisible()
  const summaryTotal = await page.locator('.list-group-item', { hasText: /^Total/ }).innerText()
  await page.getByRole('button', { name: 'Place Order' }).click()

  await expect(page).toHaveURL(/\/order\//)
  await expect(page.getByText('Not Paid')).toBeVisible()
  await expect(page.getByText('Demo store: no real money is charged.')).toBeVisible()
  const orderTotal = await page.locator('.list-group-item', { hasText: /^Total/ }).innerText()
  expect(orderTotal.replace(/\s/g, '')).toBe(summaryTotal.replace(/\s/g, ''))

  await page.getByRole('button', { name: 'Pay now (demo)' }).click()
  await expect(page.getByText(/Paid on \d{4}-\d{2}-\d{2}/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Pay now (demo)' })).toHaveCount(0)
  expect(errors).toEqual([])
})

test('the profile page lists the finished order', async ({ page }) => {
  await page.goto('/login')
  await page.getByPlaceholder('Enter email').fill(shopper.email)
  await page.getByPlaceholder('Enter password').fill(shopper.password)
  await page.getByRole('button', { name: 'Sign In' }).click()
  await expect(page.getByText(shopper.name, { exact: true })).toBeVisible() // signed in
  await page.goto('/profile')
  await expect(page.getByRole('heading', { name: 'My Orders' })).toBeVisible()
  await expect(page.locator('table tbody tr')).toHaveCount(1)
})

test('admin pages are closed to a visitor and to a normal shopper', async ({ page, request }) => {
  expect((await request.get('/api/users')).status()).toBe(401)
  await page.goto('/admin/userlist')
  await expect(page.getByRole('heading', { name: 'Users' })).toHaveCount(0)
  const login = await request.post('/api/users/login', { data: { email: shopper.email, password: shopper.password } })
  const { token } = await login.json()
  expect((await request.get('/api/users', { headers: { Authorization: `Bearer ${token}` } })).status()).toBe(401)
})

test('an unknown address goes back to the home page', async ({ page }) => {
  await page.goto('/this/page/does/not/exist')
  await expect(page.getByRole('heading', { name: 'Latest Products' })).toBeVisible()
})

test.describe('phone width', () => {
  test.use({ viewport: { width: 375, height: 812 } })

  test('menu hides behind the toggle button and the page does not scroll sideways', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Latest Products' })).toBeVisible()
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(wide).toBeLessThanOrEqual(1)
    await expect(page.getByRole('link', { name: /Cart/ })).toBeHidden()
    await page.locator('.navbar-toggler').click()
    await expect(page.getByRole('link', { name: /Cart/ })).toBeVisible()
  })
})
