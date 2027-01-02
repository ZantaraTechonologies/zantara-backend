// Import the Express framework to create the server
const express = require('express')
const mongoose = require('mongoose')
const cron = require('node-cron')
const morgan = require('morgan')
const { sanitizeUrl } = require('./utils/logSanitizer')
const {
  createGracefulShutdown,
  registerShutdownSignals
} = require('./utils/gracefulShutdown')
const cors = require('cors')
require('dotenv').config()
const { validateEncryptionConfiguration } = require('./utils/crypto')
const {
  validateDatabaseTargetConfiguration,
  databaseTargetConnectionOptions,
  assertConnectedDatabaseName,
  sanitizeDatabaseErrorMessage
} = require('./config/db')
const { assertOnboardingConfiguration } = require('./config/onboarding')
const { validateRuntimeConfiguration } = require('./config/runtime')
const { requireFinancialOperations } = require('./config/stagingFinance')
const { resolveCustomerFundingEnvironment } = require('./utils/paymentGatewayEligibility')
const securityHeaders = require('./middlewares/securityHeaders')

// Fail before binding the HTTP port if the permanent production key is unsafe.
validateEncryptionConfiguration()
assertOnboardingConfiguration()
const runtimeConfiguration = validateRuntimeConfiguration()

const app = express()

app.set('trust proxy', runtimeConfiguration.host === '127.0.0.1' ? 'loopback' : 1)

// Middlewares that don't touch the request body payload
const cookieParser = require('cookie-parser')
app.use(cookieParser())
app.use(securityHeaders)

const allowedOrigins = runtimeConfiguration.corsOrigins.length
  ? runtimeConfiguration.corsOrigins
  : ['http://localhost:5173']
app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key']
  })
)

// ---- WEBHOOK ROUTES (RAW BODY) — MUST BE BEFORE express.json() ----
// Unified payment gateway webhook endpoint. express.raw() conserves the exact
// raw HTTP body for signature verification; JSON parsing is deferred to
// paymentGatewayService.routeWebhook() after signature validation.
app.use('/api/webhooks', require('./routes/webhooks'))

// ---- PAYSTACK WEBHOOK (RAW BODY) — MUST BE BEFORE express.json() ----
const { webhook } = require('./controllers/paystackController')
const paystackRawBody = express.raw({ type: '*/*' })
// Keep every externally reachable compatibility URL on the same verified path.
app.post('/webhooks/paystack', requireFinancialOperations, paystackRawBody, webhook)
app.post('/api/paystack/webhook', requireFinancialOperations, paystackRawBody, webhook)
app.post('/api/wallet/paystack/webhook', requireFinancialOperations, paystackRawBody, webhook)

// ---- MONNIFY WEBHOOK ----
const { webhook: monnifyWebhook } = require('./controllers/monnifyController')
app.post(
  '/webhooks/monnify',
  requireFinancialOperations,
  express.raw({ type: 'application/json' }),
  monnifyWebhook
)
// --------------------------------------------------------------------
// --------------------------------------------------------------------

// Body parsers for the rest of your API
app.use(express.json()) // Parse JSON
app.use(express.urlencoded({ extended: true })) // Parse form data

// ---- FLUTTERWAVE WEBHOOK (JSON BODY) ----
const {
  webhook: flutterwaveWebhook
} = require('./controllers/flutterwaveController')
app.post('/webhooks/flutterwave', requireFinancialOperations, flutterwaveWebhook)
// --------------------------------------------------------------------

// Logging, caching headers, etc.
const isProduction = runtimeConfiguration.nodeEnv === 'production'
morgan.token('url', req => {
  const url = req.originalUrl || req.url || ''
  return sanitizeUrl(url.split('?')[0])
})
app.use(morgan(isProduction ? 'combined' : 'dev'))

// ---- MAINTENANCE MODE MIDDLEWARE ----
app.use((req, res, next) => {
  if (process.env.MAINTENANCE_MODE === 'true' && req.path !== '/') {
    return res.status(503).json({
      code: 'SYSTEM_MAINTENANCE',
      error: 'System Maintenance',
      message:
        'Zantara is currently undergoing a scheduled update. Please try again later.'
    })
  }
  next()
})

app.set('etag', false) // avoid 304s based on ETag
app.use((req, res, next) => {
  res.set(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, proxy-revalidate'
  )
  res.set('Pragma', 'no-cache')
  res.set('Expires', '0')
  next()
})

// Routes
const index = require('./routes/index')
const analyticsRoutes = require('./routes/analytics')
const authRoutes = require('./routes/auth')
const adminAuthRoutes = require('./routes/adminAuth')
const adminRoutes = require('./routes/admin') // Main admin Actions
const walletRoutes = require('./routes/wallet')
const paystackRoutes = require('./routes/paystack')
const monnifyRoutes = require('./routes/monnify')
const flutterwaveRoutes = require('./routes/flutterwave')
const transactionRoutes = require('./routes/transaction')
const servicesRoutes = require('./routes/services')
const kycRoutes = require('./routes/kyc')
const supportRoutes = require('./routes/support')
const notificationRoutes = require('./routes/notification')
const adminNotificationRoutes = require('./routes/adminNotification')
const bankAccountRoutes = require('./routes/bankAccount')
const businessRoutes = require('./routes/business')
const auditRoutes = require('./routes/audit')
const userEarningsRoutes = require('./routes/userEarnings')
const withdrawalRoutes = require('./routes/withdrawal')
const systemRoutes = require('./routes/system')
const investmentRoutes = require('./routes/investment')
const catalogV2Routes = require('./routes/v2/catalog')
const pricingV1Routes = require('./routes/v1/pricing')
const legalRoutes = require('./routes/legal')
const onboardingRoutes = require('./routes/onboarding')
const errorHandler = require('./middlewares/errorHandler')

app.use('/api', index)
app.use('/api/auth', authRoutes)
app.get('/api/admin/auth/me', adminAuthRoutes) // maintain backward compat if needed, or point to new generic
app.use('/api/admin', adminRoutes)
app.use('/api/admin/auth', adminAuthRoutes)
app.use('/api/wallet', walletRoutes)
app.use('/api/bank-accounts', bankAccountRoutes)
app.use('/api/admin/stats', analyticsRoutes)
app.use('/api/paystack', paystackRoutes)
app.use('/api/monnify', monnifyRoutes)
app.use('/api/flutterwave', flutterwaveRoutes)
app.use('/api/transaction-logs', transactionRoutes)
app.use('/api/services', servicesRoutes)
app.use('/api/kyc', kycRoutes)
app.use('/api/support', supportRoutes)
app.use('/api/admin/support', supportRoutes)
app.use('/api/notifications', notificationRoutes)
app.use('/api/admin/notifications', adminNotificationRoutes)
app.use('/api/admin/payment-gateways', require('./routes/adminPaymentGateway'))
app.use('/api/admin/business', businessRoutes)
app.use('/api/settings', require('./routes/settings'))
app.use('/api/admin/audit-logs', auditRoutes)
app.use('/api/withdrawal', withdrawalRoutes)
app.use('/api/admin/withdrawals', withdrawalRoutes)
app.use('/api/user/earnings', userEarningsRoutes)
app.use('/api/admin/system', systemRoutes)
app.use('/api/investment', investmentRoutes)
app.use('/api/v2/catalog', catalogV2Routes)
app.use('/api/v1/pricing', pricingV1Routes)
app.use('/api/legal', legalRoutes)
app.use('/api/onboarding', onboardingRoutes)

// Global error handler (keep last)
app.use(errorHandler)

// Health
app.get('/', (req, res) => {
  res.send('API is live')
})

// Boot
const { host, port } = runtimeConfiguration
const MONGOURI = process.env.MONGO_URI
let server = null

const gracefulShutdown = createGracefulShutdown({
  getServer: () => server,
  cron,
  mongoose
})
registerShutdownSignals({ shutdown: gracefulShutdown.shutdown })

const expectedDatabaseName = validateDatabaseTargetConfiguration({
  mongoUri: MONGOURI,
  databaseName: process.env.MONGO_DB_NAME,
  expectedDatabaseName: process.env.EXPECTED_DB_NAME,
  nodeEnv: runtimeConfiguration.nodeEnv
})
require('./config/production').assertProductionConfiguration(runtimeConfiguration, expectedDatabaseName)
const databaseConnectionOptions = databaseTargetConnectionOptions({
  mongoUri: MONGOURI,
  databaseName: process.env.MONGO_DB_NAME
})
if (isProduction) Object.assign(databaseConnectionOptions, { autoIndex: false, autoCreate: false })

mongoose
  .connect(MONGOURI, databaseConnectionOptions)
  .then(async () => {
    if (gracefulShutdown.isShuttingDown()) return

    assertConnectedDatabaseName(
      mongoose.connection.name,
      expectedDatabaseName
    )
    resolveCustomerFundingEnvironment()
    if (isProduction) await require('./config/production').assertFinancialIndexes()

    await require('./services/onboardingConfig.service').initialize()

    if (
      runtimeConfiguration.nodeEnv === 'production' ||
      runtimeConfiguration.nodeEnv === 'staging'
    ) {
      const gateways = require('./services/paymentGateway.service')
      await gateways.assertDatabaseManagedPaystackReady()
      if (isProduction) await gateways.assertActiveProductionGateways()
    }

    if (gracefulShutdown.isShuttingDown()) return
    server = app.listen({ port, host }, err => {
      if (gracefulShutdown.isShuttingDown()) return
      if (err) {
        console.error('HTTP listen failed:', err.code)
        process.exit(1)
        return
      }
      console.log(`API is Live on port ${port}`)
      if (runtimeConfiguration.enableDividendCron) {
        require('./utils/dividendCron').startDividendCron()
      }
      // Short credential-SMS retry timers are also background recovery.
      const notifications = require('./services/notification.service')
      notifications.credentialSmsRetriesEnabled = runtimeConfiguration.enableTransactionRetryCron
      if (runtimeConfiguration.enableTransactionRetryCron) {
        require('./cron/transactionRetryCron').startTransactionRetryCron()
      }
    })
  })
  .catch(err => {
    if (gracefulShutdown.isShuttingDown()) return

    console.error('CRITICAL: Database connection failed!')
    console.error('Reason:', sanitizeDatabaseErrorMessage(err, MONGOURI))
    process.exit(1) // Force exit so nodemon can try again or the user sees the hard crash
  })
