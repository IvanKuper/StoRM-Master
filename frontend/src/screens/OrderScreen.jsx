import React, { useState, useEffect } from 'react'
import axios from 'axios'
import { PayPalButton } from 'react-paypal-button-v2'
import { Link } from 'react-router-dom'
import { Row, Col, ListGroup, Image, Card, Button } from 'react-bootstrap'
import { useDispatch, useSelector } from 'react-redux'
import Message from '../components/Message'
import Loader from '../components/Loader'
import {
  getOrderDetails,
  payOrder,
  deliverOrder,
} from '../actions/orderActions'
import {
  ORDER_PAY_RESET,
  ORDER_DELIVER_RESET,
} from '../constants/orderConstants'

const OrderScreen = ({ match, history }) => {
  const orderId = match.params.id

  const [sdkReady, setSdkReady] = useState(false)
  const [demoPay, setDemoPay] = useState(false)
  const [payUnavailable, setPayUnavailable] = useState(false)
  // A PayPal payment the shop still has to check: the money may be taken
  // (kept in the browser, so that a reload does not offer to pay again)
  const paymentKey = `payment-${orderId}`
  const [payment, setPayment] = useState(() =>
    JSON.parse(localStorage.getItem(paymentKey))
  )

  const dispatch = useDispatch()

  const orderDetails = useSelector((state) => state.orderDetails)
  const { order, loading, error } = orderDetails

  const orderPay = useSelector((state) => state.orderPay)
  const {
    loading: loadingPay,
    success: successPay,
    error: errorPay,
  } = orderPay

  const orderDeliver = useSelector((state) => state.orderDeliver)
  const {
    loading: loadingDeliver,
    success: successDeliver,
    error: errorDeliver,
  } = orderDeliver

  const userLogin = useSelector((state) => state.userLogin)
  const { userInfo } = userLogin

  if (!loading && order) {
    //   Calculate prices
    const addDecimals = (num) => {
      return (Math.round(num * 100) / 100).toFixed(2)
    }

    order.itemsPrice = addDecimals(
      order.orderItems.reduce((acc, item) => acc + item.price * item.qty, 0)
    )
  }

  useEffect(() => {
    if (!userInfo) {
      history.push(`/login?redirect=order/${orderId}`)
      return
    }

    const addPayPalScript = async () => {
      const { data: clientId } = await axios.get('/api/config/paypal')
      // No PayPal keys on the server: this is a demo store
      if (!clientId) {
        setDemoPay(true)
        return
      }
      const script = document.createElement('script')
      script.type = 'text/javascript'
      script.src = `https://www.paypal.com/sdk/js?client-id=${clientId}`
      script.async = true
      script.onload = () => {
        setSdkReady(true)
      }
      document.body.appendChild(script)
    }

    if (!order || successPay || successDeliver || order._id !== orderId) {
      dispatch({ type: ORDER_PAY_RESET })
      dispatch({ type: ORDER_DELIVER_RESET })
      dispatch(getOrderDetails(orderId))
    } else if (order.isPaid) {
      localStorage.removeItem(paymentKey)
    } else {
      if (!window.paypal) {
        addPayPalScript().catch(() => setPayUnavailable(true))
      } else {
        setSdkReady(true)
      }
    }
  }, [dispatch, orderId, successPay, successDeliver, order])

  // custom_id ties the payment to this order; the server checks it.
  const createPayPalOrder = (data, actions) =>
    actions.order.create({
      purchase_units: [
        {
          custom_id: order._id,
          amount: { currency_code: 'USD', value: order.totalPrice.toFixed(2) },
        },
      ],
    })

  const checkPayment = async (id) => {
    // 402: the server asked PayPal and no money was taken
    const noMoneyTaken = (await dispatch(payOrder(orderId, { id }))) === 402
    if (noMoneyTaken) localStorage.removeItem(paymentKey)
    setPayment(noMoneyTaken ? null : { id })
  }

  // The buyer approved; the server takes the money. The id is saved first, so a lost answer
  // or a closed tab does not lead to a second payment.
  const approveHandler = ({ orderID }) => {
    // Another tab may wait for a check of its own payment: that one first, this one is then not taken
    const { id } = JSON.parse(localStorage.getItem(paymentKey)) || { id: orderID }
    localStorage.setItem(paymentKey, JSON.stringify({ id }))
    return checkPayment(id)
  }

  const deliverHandler = () => {
    dispatch(deliverOrder(order))
  }

  return loading ? (
    <Loader />
  ) : error ? (
    <Message variant='danger'>{error}</Message>
  ) : (
    <>
      <h1>Order {order._id}</h1>
      <Row>
        <Col md={8}>
          <ListGroup variant='flush'>
            <ListGroup.Item>
              <h2>Shipping</h2>
              <p>
                <strong>Name: </strong>{' '}
                {order.user ? order.user.name : 'Deleted user'}
              </p>
              {order.user && (
                <p>
                  <strong>Email: </strong>{' '}
                  <a href={`mailto:${order.user.email}`}>{order.user.email}</a>
                </p>
              )}
              <p>
                <strong>Address: </strong>
                {order.shippingAddress.address}, {order.shippingAddress.city}{' '}
                {order.shippingAddress.postalCode},{' '}
                {order.shippingAddress.country}
              </p>
              {order.isDelivered ? (
                <Message variant='success'>
                  Delivered on {order.deliveredAt.substring(0, 10)}
                </Message>
              ) : (
                <Message variant='danger'>Not Delivered</Message>
              )}
            </ListGroup.Item>

            <ListGroup.Item>
              <h2>Payment Method</h2>
              <p>
                <strong>Method: </strong>
                {order.paymentMethod}
              </p>
              {order.isPaid ? (
                <Message variant='success'>Paid on {order.paidAt.substring(0, 10)}</Message>
              ) : (
                <Message variant='danger'>Not Paid</Message>
              )}
            </ListGroup.Item>

            <ListGroup.Item>
              <h2>Order Items</h2>
              {order.orderItems.length === 0 ? (
                <Message>Order is empty</Message>
              ) : (
                <ListGroup variant='flush'>
                  {order.orderItems.map((item, index) => (
                    <ListGroup.Item key={index}>
                      <Row>
                        <Col xs={3} md={1}>
                          <Image
                            src={item.image}
                            alt={item.name}
                            fluid
                            rounded
                          />
                        </Col>
                        <Col>
                          <Link to={`/product/${item.product}`}>
                            {item.name}
                          </Link>
                        </Col>
                        <Col md={4}>
                          {item.qty} x ${item.price} = $
                          {(item.qty * item.price).toFixed(2)}
                        </Col>
                      </Row>
                    </ListGroup.Item>
                  ))}
                </ListGroup>
              )}
            </ListGroup.Item>
          </ListGroup>
        </Col>
        <Col md={4}>
          <Card>
            <ListGroup variant='flush'>
              <ListGroup.Item>
                <h2>Order Summary</h2>
              </ListGroup.Item>
              <ListGroup.Item>
                <Row>
                  <Col>Items</Col>
                  <Col>${order.itemsPrice}</Col>
                </Row>
              </ListGroup.Item>
              <ListGroup.Item>
                <Row>
                  <Col>Shipping</Col>
                  <Col>${Number(order.shippingPrice).toFixed(2)}</Col>
                </Row>
              </ListGroup.Item>
              <ListGroup.Item>
                <Row>
                  <Col>Tax</Col>
                  <Col>${Number(order.taxPrice).toFixed(2)}</Col>
                </Row>
              </ListGroup.Item>
              <ListGroup.Item>
                <Row>
                  <Col>Total</Col>
                  <Col>${Number(order.totalPrice).toFixed(2)}</Col>
                </Row>
              </ListGroup.Item>
              {!order.isPaid && userInfo && order.user?._id === userInfo._id && (
                <ListGroup.Item>
                  {loadingPay && <Loader />}
                  {errorPay && <Message variant='danger'>{errorPay}</Message>}
                  {demoPay ? (
                    <>
                      <p className='small'>
                        Demo store: no real money is charged.
                      </p>
                      <Button
                        type='button'
                        className='btn btn-block'
                        disabled={loadingPay}
                        onClick={() =>
                          dispatch(payOrder(orderId, { demo: true }))
                        }
                      >
                        Pay now (demo)
                      </Button>
                    </>
                  ) : payment ? (
                    <>
                      <p className='small'>
                        PayPal may already have your payment. Please do not
                        pay again.
                      </p>
                      <Button
                        type='button'
                        className='btn btn-block'
                        disabled={loadingPay}
                        onClick={() => checkPayment(payment.id)}
                      >
                        Check the payment again
                      </Button>
                    </>
                  ) : payUnavailable ? (
                    <Message variant='danger'>
                      Payment is not available right now. Your order is saved,
                      please try again later.
                    </Message>
                  ) : !sdkReady ? (
                    <Loader />
                  ) : (
                    // Hidden, not removed: PayPal's window still belongs to it
                    <div className={loadingPay ? 'd-none' : undefined}>
                      <PayPalButton
                        createOrder={createPayPalOrder}
                        onApprove={approveHandler}
                      />
                    </div>
                  )}
                </ListGroup.Item>
              )}
              {loadingDeliver && <Loader />}
              {errorDeliver && (
                <Message variant='danger'>{errorDeliver}</Message>
              )}
              {userInfo &&
                userInfo.isAdmin &&
                order.isPaid &&
                !order.isDelivered && (
                  <ListGroup.Item>
                    <Button
                      type='button'
                      className='btn btn-block'
                      onClick={deliverHandler}
                    >
                      Mark As Delivered
                    </Button>
                  </ListGroup.Item>
                )}
            </ListGroup>
          </Card>
        </Col>
      </Row>
    </>
  )
}

// A new screen for each order, so one order's payment never shows on another
const OrderScreenById = (props) => <OrderScreen key={props.match.params.id} {...props} />

export default OrderScreenById
