import mongoose from 'mongoose'

// Drops only the throw-away database this run created.
export default async function globalTeardown() {
  const name = process.env.STORM_E2E_DB
  if (!name || !name.startsWith('storm_e2e_')) return
  const conn = await mongoose.createConnection(process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: name }).asPromise()
  await conn.dropDatabase()
  await conn.close()
}
