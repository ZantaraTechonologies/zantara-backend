'use strict'

const mongoose = require('mongoose')
const { isEncrypted } = require('./crypto')

const MONNIFY_BASE_URLS = Object.freeze({
  test: 'https://sandbox.monnify.com',
  live: 'https://api.monnify.com'
})

function plainMetadata (gateway) {
  const metadata = gateway?.metadata
  return metadata instanceof Map ? Object.fromEntries(metadata) : metadata || {}
}

function configurationVersion (gateway) {
  return Number(
    gateway?.configurationVersion ??
    gateway?.virtualAccountMutationVersion ??
    0
  )
}

function isCanonicalMonnify (gateway) {
  return String(gateway?.code || '').toLowerCase() === 'monnify' &&
    String(gateway?.adapterType || '').toLowerCase() === 'monnify'
}

function hasExactMonnifyEligibility (gateway) {
  if (!isCanonicalMonnify(gateway)) return true
  if (
    !['test', 'live'].includes(gateway?.environment) ||
    gateway?.baseUrl !== MONNIFY_BASE_URLS[gateway.environment]
  ) return false
  const metadata = plainMetadata(gateway)
  const eligibility = metadata.customerFundingEligibility
  const checkout = metadata.checkoutValidation
  if (!eligibility || typeof eligibility !== 'object') return false
  if (!checkout || typeof checkout !== 'object') return false
  // Checkout expiry gates approval, not the lifetime of an approved merchant.
  // When timestamps exist, the approval must have occurred inside that window.
  if (checkout.expiresAt != null) {
    const expires = new Date(checkout.expiresAt).getTime()
    const verified = new Date(eligibility.verifiedAt || checkout.verifiedAt || '').getTime()
    if (!Number.isFinite(verified) || !Number.isFinite(expires) || verified >= expires) return false
  }
  if (eligibility.expiresAt != null && !(new Date(eligibility.expiresAt).getTime() > Date.now())) return false
  const gatewayId = String(gateway._id || gateway.gatewayId || '')
  const version = configurationVersion(gateway)
  const providerTransactionId = String(eligibility.providerTransactionId || '')
  const reference = String(eligibility.reference || '')
  return eligibility.status === 'eligible' &&
    String(eligibility.gatewayId || '') === gatewayId &&
    eligibility.environment === gateway.environment &&
    Number(eligibility.configurationVersion) === version &&
    reference.length > 0 &&
    Number.isSafeInteger(eligibility.amountKobo) &&
    eligibility.amountKobo > 0 &&
    eligibility.currency === 'NGN' &&
    eligibility.provider === 'monnify' &&
    providerTransactionId.length > 0 &&
    checkout.status === 'verified' &&
    checkout.reference === reference &&
    String(checkout.gatewayId || '') === gatewayId &&
    checkout.environment === gateway.environment &&
    Number(checkout.configurationVersion) === version &&
    checkout.amountKobo === eligibility.amountKobo &&
    checkout.currency === eligibility.currency &&
    checkout.provider === eligibility.provider &&
    String(checkout.providerTransactionId || '') === providerTransactionId
}

function resolveCustomerFundingEnvironment () {
  const configured = String(process.env.PAYMENT_GATEWAY_ENVIRONMENT || '')
    .trim()
    .toLowerCase()
  if (configured && configured !== 'test' && configured !== 'live') {
    const error = new Error("PAYMENT_GATEWAY_ENVIRONMENT must be 'test' or 'live'")
    error.code = 'PAYMENT_GATEWAY_RUNTIME_ENVIRONMENT_INVALID'
    throw error
  }

  const nodeEnvironment = String(process.env.NODE_ENV || 'development')
    .trim()
    .toLowerCase()
  const requireLiveValue = String(process.env.PAYMENT_GATEWAY_REQUIRE_LIVE || '')
    .trim()
    .toLowerCase()
  const databaseName = String(mongoose.connection?.name || '').trim().toLowerCase()
  const databaseEnvironment = databaseName === 'test' ? 'test' : null
  let deploymentEnvironment = null

  if (configured && ['true', 'false'].includes(requireLiveValue)) {
    const requiredEnvironment = requireLiveValue === 'true' ? 'live' : 'test'
    if (configured !== requiredEnvironment) {
      const error = new Error(
        `PAYMENT_GATEWAY_ENVIRONMENT '${configured}' conflicts with PAYMENT_GATEWAY_REQUIRE_LIVE`
      )
      error.code = 'PAYMENT_GATEWAY_RUNTIME_ENVIRONMENT_MISMATCH'
      throw error
    }
  }

  if (nodeEnvironment === 'production') {
    deploymentEnvironment = 'live'
  } else if (nodeEnvironment === 'staging') {
    if (!['true', 'false'].includes(requireLiveValue)) {
      const error = new Error(
        'PAYMENT_GATEWAY_REQUIRE_LIVE must resolve the staging payment environment'
      )
      error.code = 'PAYMENT_GATEWAY_RUNTIME_ENVIRONMENT_INVALID'
      throw error
    }
    deploymentEnvironment = requireLiveValue === 'true' ? 'live' : 'test'
  }

  const expected = deploymentEnvironment || databaseEnvironment
  if (configured && expected && configured !== expected) {
    const error = new Error(
      `PAYMENT_GATEWAY_ENVIRONMENT '${configured}' conflicts with resolved '${expected}' environment`
    )
    error.code = 'PAYMENT_GATEWAY_RUNTIME_ENVIRONMENT_MISMATCH'
    throw error
  }
  if (
    deploymentEnvironment &&
    databaseEnvironment &&
    deploymentEnvironment !== databaseEnvironment
  ) {
    const error = new Error(
      `Deployment environment '${deploymentEnvironment}' conflicts with connected database environment '${databaseEnvironment}'`
    )
    error.code = 'PAYMENT_GATEWAY_RUNTIME_ENVIRONMENT_MISMATCH'
    throw error
  }

  if (configured) return configured
  if (deploymentEnvironment) return deploymentEnvironment
  if (databaseEnvironment) return databaseEnvironment
  return null
}

function isCustomerFundingEligible (gateway) {
  if (!gateway || gateway.status !== 'active') return false
  const metadata = plainMetadata(gateway)
  if (metadata.administrativeSandboxOnly === true) return false

  const runtimeEnvironment = resolveCustomerFundingEnvironment()
  if (runtimeEnvironment && gateway.environment !== runtimeEnvironment) return false
  if (!isCanonicalMonnify(gateway)) return true
  return hasExactMonnifyEligibility(gateway)
}

// Check hydrated credentials at the adapter boundary too: verification can use
// archived snapshots even when the current gateway is inactive or rotated.
function assertGatewayCredentials (gateway, { allowSandbox = false } = {}) {
  const runtime = resolveCustomerFundingEnvironment()
  if (!runtime) return
  const { environment, publicKey, secretKey } = gateway
  const adapter = String(gateway.adapterType || gateway.code || '').toLowerCase()
  const base = String(gateway.baseUrl || '').replace(/\/$/, '')
  const reject = () => {
    const error = new Error('Payment gateway credentials or endpoint conflict with the payment environment')
    error.code = 'PAYMENT_GATEWAY_RUNTIME_ENVIRONMENT_MISMATCH'
    throw error
  }
  const production = String(process.env.NODE_ENV).trim().toLowerCase() === 'production'
  if (environment !== runtime && !(allowSandbox && !production && environment === 'test')) reject()
  if (typeof secretKey !== 'string' || !secretKey.trim() ||
      isEncrypted(secretKey) || isEncrypted(gateway.webhookSecret)) reject()
  if (adapter === 'paystack') {
    if (base && !['https://api.paystack.co', 'https://api.paystack.com'].includes(base)) reject()
    if (!secretKey.startsWith(`sk_${environment}_`) ||
        !publicKey?.startsWith(`pk_${environment}_`)) reject()
  } else if (adapter === 'monnify') {
    if (base !== MONNIFY_BASE_URLS[environment] || !publicKey ||
        (environment === 'test' && !/^MK_TEST(?:_|$)/i.test(publicKey)) ||
        (environment === 'live' && /^MK_TEST/i.test(publicKey)) ||
        (production && !/^MK_PROD_.+/.test(publicKey))) reject()
  } else if (adapter === 'flutterwave') {
    if (base && base !== 'https://api.flutterwave.com/v3') reject()
    const test = environment === 'test'
    if (production && (!/^FLWSECK-/.test(secretKey) || (publicKey && !/^FLWPUBK-/.test(publicKey)))) reject()
    if (/^FLWSECK_TEST[-_]/i.test(secretKey) !== test ||
        (publicKey && /^FLWPUBK_TEST[-_]/i.test(publicKey) !== test)) reject()
  }
}

module.exports = {
  assertGatewayCredentials,
  MONNIFY_BASE_URLS,
  plainMetadata,
  configurationVersion,
  isCanonicalMonnify,
  hasExactMonnifyEligibility,
  isCustomerFundingEligible,
  resolveCustomerFundingEnvironment
}
