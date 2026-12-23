import asyncHandler from 'express-async-handler'
import mongoose from 'mongoose'
import Order from '../models/orderModel.js'
import Product from '../models/productModel.js'
import calcPrices from '../utils/calcPrices.js'
import {
  getPayPalOrder,
  capturePayPalOrder,
  checkApprovedOrder,
  checkPayPalOrder,
  noMoneyHeld,
  isPayPalConfigured,
} from '../utils/paypal.js'

// @desc    Create new order
// @route   POST /api/orders
// @access  Private
const addOrderItems = asyncHandler(async (req, res) => {
  const { orderItems, shippingAddress, paymentMethod } = req.body

  if (!Array.isArray(orderItems) || orderItems.length === 0) {
    res.status(400)
    throw new Error('No order items')
  }

  // Name, image and price come from the database, never from the browser.
  const ids = orderItems.map((item) => item && item.product)
  // isValidObjectId in Mongoose 5 says yes to undefined, so check it is set too.
  if (!ids.every((id) => id && mongoose.isValidObjectId(id))) {
    res.status(400)
    throw new Error('Invalid product')
  }
  const products = await Product.find({ _id: { $in: ids } })

  // Same product on two lines counts together against stock.
  const totalQty = {}
  for (const item of orderItems) {
    totalQty[item.product] = (totalQty[item.product] || 0) + Number(item.qty)
  }

  const items = orderItems.map((item) => {
    const product = products.find((p) => p._id.toString() === String(item.product))
    if (!product) {
      res.status(400)
      throw new Error('Product not found')
    }
    const qty = Number(item.qty)
    if (
      !Number.isInteger(qty) ||
      qty < 1 ||
      totalQty[item.product] > product.countInStock
    ) {
      res.status(400)
      throw new Error(`Invalid quantity for ${product.name}`)
    }
    return {
      name: product.name,
      qty,
      image: product.image,
      price: product.price,
      product: product._id,
    }
  })

  const { taxPrice, shippingPrice, totalPrice } = calcPrices(items)
  // The buyer agreed to the total on the screen; a price that changed since then needs a new yes.
  if (req.body.totalPrice !== undefined && Number(req.body.totalPrice) !== totalPrice) {
    res.status(409)
    throw new Error('A price has changed. Please check the new total and order again')
  }

  const order = new Order({
    orderItems: items,
    user: req.user._id,
    shippingAddress,
    paymentMethod,
    taxPrice,
    shippingPrice,
    totalPrice,
  })

  // A bad address or payment method is refused before any stock is taken.
  await order.validate()

  // The check and the decrement are one update, so two buyers of the last item cannot both pass.
  // shortcut: undone by hand, a server crash in between keeps the stock taken; use a transaction once every database is a replica set.
  const taken = []
  let createdOrder
  try {
    // Always in the same order, so two carts with the same last items cannot each take one and both fail.
    for (const [id, qty] of Object.entries(totalQty).sort()) {
      const product = await Product.findOneAndUpdate(
        { _id: id, countInStock: { $gte: qty } },
        { $inc: { countInStock: -qty } }
      )
      if (!product) {
        res.status(400)
        throw new Error('Not enough items in stock')
      }
      taken.push([id, qty])
    }
    createdOrder = await order.save()
  } catch (error) {
    for (const [id, qty] of taken) {
      await Product.updateOne({ _id: id }, { $inc: { countInStock: qty } }).catch(
        (e) => console.error(`Stock not returned: ${id} x${qty}: ${e.message}`)
      )
    }
    throw error
  }

  res.status(201).json(createdOrder)
})

// @desc    Get order by ID
// @route   GET /api/orders/:id
// @access  Private (owner or admin)
const getOrderById = asyncHandler(async (req, res) => {
  const order = await Order.findById(req.params.id).populate(
    'user',
    'name email'
  )

  if (!order) {
    res.status(404)
    throw new Error('Order not found')
  }

  const isOwner = order.user && order.user._id.equals(req.user._id)
  if (!isOwner && !req.user.isAdmin) {
    // 404, not 403: do not reveal that someone else's order exists.
    res.status(404)
    throw new Error('Order not found')
  }

  res.json(order)
})

const answerAlreadyPaid = (res, order, paymentId) => {
  // The buyer asks again because the first answer got lost
  if (paymentId && paymentId === order.paymentResult.id) return res.json(order)
  // An approved second payment is never taken, but the first may be a payment whose answer got lost.
  // shortcut: that one is written to the log and refunded by hand; save it on the order if this becomes a real shop.
  if (isPayPalConfigured() && paymentId) {
    console.error('Second payment for paid order %s, check in PayPal if it needs a refund: %j', order._id, paymentId)
  }
  res.status(400)
  throw new Error('Order already paid')
}

// @desc    Update order to paid
// @route   PUT /api/orders/:id/pay
// @access  Private (owner)
// One request at a time for each order: the next one starts when it is known whether the money was taken.
// shortcut: kept in memory, enough for one server; lock in the database when there are more.
const paying = new Map()
const updateOrderToPaid = asyncHandler(async (req, res) => {
  const key = req.params.id.toLowerCase()
  const turn = (paying.get(key) || Promise.resolve()).then(() => settlePayment(req, res))
  const done = turn.catch(() => {})
  paying.set(key, done)
  try {
    await turn
  } finally {
    if (paying.get(key) === done) paying.delete(key)
  }
})

const settlePayment = async (req, res) => {
  const order = await Order.findById(req.params.id)

  if (!order || !order.user.equals(req.user._id)) {
    res.status(404)
    throw new Error('Order not found')
  }
  if (order.isPaid) return answerAlreadyPaid(res, order, req.body?.id)

  let paymentResult
  if (!isPayPalConfigured()) {
    // Demo store: no money moves, the owner just confirms the demo payment.
    if (!(req.body && req.body.demo === true)) {
      res.status(400)
      throw new Error('Invalid payment')
    }
    paymentResult = {
      id: `DEMO-${order._id}`,
      status: 'DEMO',
      update_time: new Date().toISOString(),
    }
  } else {
    const paypalOrderId = req.body && req.body.id
    if (typeof paypalOrderId !== 'string' || !/^[A-Z0-9]+$/i.test(paypalOrderId)) {
      res.status(400)
      throw new Error('Invalid payment id')
    }
    // One PayPal payment can pay only one order.
    if (await Order.exists({ 'paymentResult.id': paypalOrderId })) {
      res.status(400)
      throw new Error('Payment already used')
    }

    let paypalOrder, refused
    try {
      paypalOrder = await getPayPalOrder(paypalOrderId)
      // The money is taken here and not by the browser: only now is it sure that the order still needs it.
      if (paypalOrder.status === 'APPROVED') {
        refused = checkApprovedOrder(paypalOrder, order)
        if (!refused) paypalOrder = await capturePayPalOrder(paypalOrder)
      }
    } catch (error) {
      console.error('Payment %s for order %s:', paypalOrderId, order._id, error)
      res.status(502)
      throw new Error('Could not verify the payment with PayPal')
    }
    // 402 tells the buyer's page that it may offer to pay again
    if (noMoneyHeld(paypalOrder)) {
      res.status(402)
      throw new Error(refused || 'The payment did not go through. You can try to pay again')
    }
    const problem = checkPayPalOrder(paypalOrder, order)
    if (problem) {
      res.status(400)
      throw new Error(problem)
    }
    paymentResult = {
      id: paypalOrder.id,
      status: paypalOrder.status,
      update_time: paypalOrder.update_time,
      email_address: paypalOrder.payer && paypalOrder.payer.email_address,
    }
  }

  // Conditional update so two parallel requests cannot both mark it paid;
  // the unique index on paymentResult.id stops one payment paying two orders.
  let updatedOrder
  try {
    updatedOrder = await Order.findOneAndUpdate(
    { _id: order._id, isPaid: false },
    {
      isPaid: true,
      paidAt: Date.now(),
      paymentResult,
    },
    { returnDocument: 'after' }
    )
  } catch (error) {
    if (error.code === 11000) {
      res.status(400)
      throw new Error('Payment already used')
    }
    throw error
  }
  if (!updatedOrder) {
    return answerAlreadyPaid(res, await Order.findById(order._id), paymentResult.id)
  }

  res.json(updatedOrder)
}

// @desc    Update order to delivered
// @route   PUT /api/orders/:id/deliver
// @access  Private/Admin
const updateOrderToDelivered = asyncHandler(async (req, res) => {
  const order = await Order.findById(req.params.id)

  if (order) {
    if (!order.isPaid) {
      res.status(400)
      throw new Error('Order is not paid yet')
    }
    order.isDelivered = true
    order.deliveredAt = Date.now()

    const updatedOrder = await order.save()

    res.json(updatedOrder)
  } else {
    res.status(404)
    throw new Error('Order not found')
  }
})

// What the order tables show; the items and address stay in the database.
const LIST_FIELDS = 'user createdAt totalPrice isPaid paidAt isDelivered deliveredAt'

// @desc    Get logged in user orders
// @route   GET /api/orders/myorders
// @access  Private
const getMyOrders = asyncHandler(async (req, res) => {
  const orders = await Order.find({ user: req.user._id })
    .select(LIST_FIELDS)
    .sort({ createdAt: -1 })
  res.json(orders)
})

// @desc    Get all orders
// @route   GET /api/orders
// @access  Private/Admin
const getOrders = asyncHandler(async (req, res) => {
  const orders = await Order.find({})
    .select(LIST_FIELDS)
    .sort({ createdAt: -1 })
    .populate('user', 'id name')
  res.json(orders)
})

export {
  addOrderItems,
  getOrderById,
  updateOrderToPaid,
  updateOrderToDelivered,
  getMyOrders,
  getOrders,
}
