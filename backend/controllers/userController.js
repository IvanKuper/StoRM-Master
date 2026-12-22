import asyncHandler from 'express-async-handler'
import generateToken from '../utils/generateToken.js'
import User from '../models/userModel.js'

// Only plain strings reach the query, so {"$ne": null} cannot stand in for an email.
const credentials = (req, res) => {
  const { email, password } = req.body || {}
  if (typeof email !== 'string' || typeof password !== 'string') {
    res.status(400)
    throw new Error('Email and password are required')
  }
  return { email: email.trim(), password }
}

// Emails are stored in lower case, but older accounts may have capitals: exact spelling first, then any.
// shortcut: the second search reads all users; add an index with this collation when there are thousands.
const findByEmail = async (email) =>
  (await User.findOne({ email })) ||
  User.findOne({ email }).collation({ locale: 'en', strength: 2 })

const validEmail = (email, res) => {
  // The length comes first: the pattern is slow on a huge text.
  if (
    typeof email !== 'string' ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  ) {
    res.status(400)
    throw new Error('Enter a valid email address')
  }
  return email.trim().toLowerCase()
}

const validPassword = (password, res) => {
  if (typeof password !== 'string' || password.length < 8) {
    res.status(400)
    throw new Error('Password must be at least 8 characters')
  }
  return password
}

// @desc    Auth user & get token
// @route   POST /api/users/login
// @access  Public
const authUser = asyncHandler(async (req, res) => {
  const { email, password } = credentials(req, res)

  const user = await findByEmail(email)

  if (user && (await user.matchPassword(password))) {
    res.json({
      _id: user._id,
      name: user.name,
      email: user.email,
      isAdmin: user.isAdmin,
      token: generateToken(user._id),
    })
  } else {
    res.status(401)
    throw new Error('Invalid email or password')
  }
})

// @desc    Register a new user
// @route   POST /api/users
// @access  Public
const registerUser = asyncHandler(async (req, res) => {
  const { email, password } = credentials(req, res)
  const { name } = req.body
  if (typeof name !== 'string' || !name.trim()) {
    res.status(400)
    throw new Error('Name is required')
  }

  const newEmail = validEmail(email, res)
  validPassword(password, res)

  const userExists = await findByEmail(email)

  if (userExists) {
    res.status(400)
    throw new Error('User already exists')
  }

  const user = await User.create({
    name,
    email: newEmail,
    password,
  })

  if (user) {
    res.status(201).json({
      _id: user._id,
      name: user.name,
      email: user.email,
      isAdmin: user.isAdmin,
      token: generateToken(user._id),
    })
  } else {
    res.status(400)
    throw new Error('Invalid user data')
  }
})

// @desc    Get user profile
// @route   GET /api/users/profile
// @access  Private
const getUserProfile = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id)

  if (user) {
    res.json({
      _id: user._id,
      name: user.name,
      email: user.email,
      isAdmin: user.isAdmin,
    })
  } else {
    res.status(404)
    throw new Error('User not found')
  }
})

// @desc    Update user profile
// @route   PUT /api/users/profile
// @access  Private
const updateUserProfile = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id)

  if (user) {
    user.name = req.body.name || user.name
    // The forms always send the email; one that was not changed is left as it is.
    if (req.body.email && req.body.email !== user.email) {
      user.email = validEmail(req.body.email, res)
    }
    if (req.body.password) user.password = validPassword(req.body.password, res)

    const updatedUser = await user.save()

    res.json({
      _id: updatedUser._id,
      name: updatedUser.name,
      email: updatedUser.email,
      isAdmin: updatedUser.isAdmin,
      token: generateToken(updatedUser._id),
    })
  } else {
    res.status(404)
    throw new Error('User not found')
  }
})

// @desc    Get all users
// @route   GET /api/users
// @access  Private/Admin
const getUsers = asyncHandler(async (req, res) => {
  const users = await User.find({}).select('-password')
  res.json(users)
})

// @desc    Delete user
// @route   DELETE /api/users/:id
// @access  Private/Admin
const deleteUser = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id)

  if (user) {
    if (user._id.equals(req.user._id)) {
      res.status(400)
      throw new Error('You cannot delete your own account')
    }
    await user.deleteOne()
    res.json({ message: 'User removed' })
  } else {
    res.status(404)
    throw new Error('User not found')
  }
})

// @desc    Get user by ID
// @route   GET /api/users/:id
// @access  Private/Admin
const getUserById = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id).select('-password')

  if (user) {
    res.json(user)
  } else {
    res.status(404)
    throw new Error('User not found')
  }
})

// @desc    Update user
// @route   PUT /api/users/:id
// @access  Private/Admin
const updateUser = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id)

  if (user) {
    user.name = req.body.name || user.name
    // The forms always send the email; one that was not changed is left as it is.
    if (req.body.email && req.body.email !== user.email) {
      user.email = validEmail(req.body.email, res)
    }
    if (user._id.equals(req.user._id) && req.body.isAdmin !== true) {
      res.status(400)
      throw new Error('You cannot remove your own admin rights')
    }
    user.isAdmin = req.body.isAdmin

    const updatedUser = await user.save()

    res.json({
      _id: updatedUser._id,
      name: updatedUser.name,
      email: updatedUser.email,
      isAdmin: updatedUser.isAdmin,
    })
  } else {
    res.status(404)
    throw new Error('User not found')
  }
})

export {
  authUser,
  registerUser,
  getUserProfile,
  updateUserProfile,
  getUsers,
  deleteUser,
  getUserById,
  updateUser,
}
