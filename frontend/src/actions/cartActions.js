import axios from 'axios'
import {
  CART_ADD_ITEM,
  CART_REMOVE_ITEM,
  CART_SAVE_SHIPPING_ADDRESS,
  CART_SAVE_PAYMENT_METHOD,
} from '../constants/cartConstants'

const putInCart = (data, qty) => (dispatch, getState) => {
  dispatch({
    type: CART_ADD_ITEM,
    payload: {
      product: data._id,
      name: data.name,
      image: data.image,
      price: data.price,
      countInStock: data.countInStock,
      // Never more than there is; a sold-out item stays at 1, and ordering it names the item.
      qty: Math.min(qty, data.countInStock) || 1,
    },
  })

  localStorage.setItem('cartItems', JSON.stringify(getState().cart.cartItems))
}

// The last choice for each product: a slow answer to an earlier one, or to an item removed since, is dropped.
const lastChoice = {}

export const addToCart = (id, qty) => async (dispatch) => {
  const choice = (lastChoice[id] = {})
  const { data } = await axios.get(`/api/products/${id}`)
  if (lastChoice[id] === choice) dispatch(putInCart(data, qty))
}

// The cart is kept in the browser, so its prices and stock can be days old.
export const refreshCart = () => (dispatch, getState) =>
  Promise.all(
    getState().cart.cartItems.map(async ({ product }) => {
      try {
        const { data } = await axios.get(`/api/products/${product}`)
        // Unless it was removed while the answer was on its way
        const item = getState().cart.cartItems.find((x) => x.product === product)
        if (item) dispatch(putInCart(data, item.qty))
      } catch (error) {
        // The old line stays; the server checks price and stock again when ordering.
        console.error(error)
      }
    })
  )

export const removeFromCart = (id) => (dispatch, getState) => {
  delete lastChoice[id]
  dispatch({
    type: CART_REMOVE_ITEM,
    payload: id,
  })

  localStorage.setItem('cartItems', JSON.stringify(getState().cart.cartItems))
}

export const saveShippingAddress = (data) => (dispatch) => {
  dispatch({
    type: CART_SAVE_SHIPPING_ADDRESS,
    payload: data,
  })

  localStorage.setItem('shippingAddress', JSON.stringify(data))
}

export const savePaymentMethod = (data) => (dispatch) => {
  dispatch({
    type: CART_SAVE_PAYMENT_METHOD,
    payload: data,
  })

  localStorage.setItem('paymentMethod', JSON.stringify(data))
}
