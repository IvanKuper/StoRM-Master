import { test, expect } from '@playwright/test'

// Search, phone layout and names for screen readers.
test.beforeEach(({ page }) =>
  page.route((url) => !['127.0.0.1', 'localhost'].includes(url.hostname), (route) => route.abort())
)
const cards = (page) => page.locator('.card a[href^="/product/"] .card-title')
const search = async (page, text) => {
  await page.getByPlaceholder('Search Products...').fill(text)
  await page.getByRole('button', { name: 'Search' }).click()
}

test('search finds names with / and does not break on %, & or #', async ({ page }) => {
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto('/')
  await expect(cards(page).first()).toBeVisible()
  await search(page, 'Indoor/Outdoor')
  await expect(cards(page)).toHaveText(['Indoor/Outdoor Basketball'])
  await page.reload()
  await expect(cards(page)).toHaveText(['Indoor/Outdoor Basketball'])
  for (const text of ['100%', 'Balls & more', 'C#']) {
    await search(page, text)
    await expect(page.getByText(`No products match "${text}"`)).toBeVisible()
  }
  expect(errors).toEqual([])
})

test('search results come in pages, also for text with brackets', async ({ page }) => {
  const names = Array.from({ length: 12 }, (_, i) => `Cap (blue) ${i + 1}`)
  await page.route('**/api/products?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    const at = (Number(query.get('pageNumber')) - 1) * 10
    expect(query.get('keyword')).toBe('(blue)')
    return route.fulfill({
      json: {
        products: names.slice(at, at + 10).map((name) => ({ _id: name, name, price: 5, image: '/images/Logo.png', reviews: [] })),
        page: at / 10 + 1,
        pages: 2,
      },
    })
  })
  await page.goto(`/search?q=${encodeURIComponent('(blue)')}`)
  await expect(cards(page)).toHaveCount(10)
  await expect(page.locator('.page-item.active')).toHaveText(/^1/)
  await page.locator('.pagination').getByText('2').click()
  await expect(cards(page)).toHaveText(['Cap (blue) 11', 'Cap (blue) 12'])
  await expect(page.locator('.page-item.active')).toHaveText(/^2/)
})

test('an old search address still works', async ({ page }) => {
  await page.goto('/search/basketball')
  await expect(cards(page)).toHaveText(['Indoor/Outdoor Basketball'])
})

test('buttons that show only an icon, and number lists, have names', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('textbox', { name: 'Search products' })).toBeVisible()
  await cards(page).filter({ hasText: 'Yoga' }).click()
  await page.getByRole('combobox', { name: 'Quantity' }).selectOption('2')
  await page.getByRole('button', { name: 'Add To Cart' }).click()
  await expect(page.getByRole('combobox', { name: 'Quantity of Cotton Yoga Mat' })).toHaveValue('2')
  await page.getByRole('button', { name: 'Remove Cotton Yoga Mat' }).click()
  await expect(page.getByText('Your cart is empty')).toBeVisible()
})

test('built files are kept by the browser, the page itself is checked every time', async ({ request }) => {
  const home = await request.get('/')
  expect(home.headers()['cache-control']).toBe('public, max-age=0')
  const script = (await home.text()).match(/\/assets\/[^"]+\.js/)[0]
  expect((await request.get(script)).headers()['cache-control']).toContain('immutable')
})

test.describe('phone width', () => {
  test.use({ viewport: { width: 375, height: 812 } })

  test('order page fits, cart rows are short and the carousel title is readable', async ({ page, request }) => {
    const join = await request.post('/api/users', {
      data: { name: 'Phone', email: `phone-${Date.now()}@example.com`, password: 'Test#pass1' },
      headers: { 'X-Forwarded-For': '10.9.9.9' },
    })
    const user = await join.json()
    const { products } = await (await request.get('/api/products')).json()
    const mat = products.find((p) => p.name.includes('Yoga'))
    const order = await request.post('/api/orders', {
      headers: { Authorization: `Bearer ${user.token}` },
      data: {
        orderItems: [{ product: mat._id, qty: 1 }],
        shippingAddress: { address: 'a', city: 'b', postalCode: 'c', country: 'd' },
        paymentMethod: 'PayPal',
      },
    })
    await page.goto('/')
    const size = await page.locator('.carousel-caption h2').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
    expect(size).toBeGreaterThanOrEqual(14)

    await page.evaluate((u) => localStorage.setItem('userInfo', JSON.stringify(u)), user)
    await page.goto(`/order/${(await order.json())._id}`)
    await expect(page.getByRole('heading', { name: 'Order Summary' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)

    await page.goto(`/cart/${mat._id}?qty=1`)
    const row = page.locator('main .list-group-item').first()
    await expect(row).toContainText('Cotton Yoga Mat')
    await expect.poll(async () => (await row.boundingBox()).height).toBeLessThan(220)
  })

  test('fields have letters of 16 pixels, so an iPhone does not zoom in on a tap', async ({ page }) => {
    const { products } = await (await page.request.get('/api/products')).json()
    for (const [path, fields] of [['/register', 5], ['/login', 3], [`/product/${products[0]._id}`, 2]]) {
      await page.goto(path)
      await expect(page.locator('.form-control')).toHaveCount(fields)
      const sizes = await page.locator('.form-control').evaluateAll((all) => all.map((el) => parseFloat(getComputedStyle(el).fontSize)))
      expect(Math.min(...sizes), path).toBeGreaterThanOrEqual(16)
    }
  })
})
