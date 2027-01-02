# Zantara Fintech Backend

For live provisioning, required Atlas host pin and indexes, PM2, Nginx and rollback, use [the Truehost release guide](PRODUCTION.md). `npm run test:replica` starts a temporary local MongoDB replica set using `MONGOD_BINARY` (or `mongod` on PATH); it never accepts a database URI.

A **secure, high‑integrity VTU and digital payments backend** designed for wallet-based financial services.  
Zantara powers airtime purchases, data bundles, electricity payments, cable subscriptions, exam PIN sales, and wallet operations while maintaining **strict financial traceability and safety controls**.

---

## 🧭 Table of Contents

- [Zantara Fintech Backend](#zantara-fintech-backend)
  - [🧭 Table of Contents](#-table-of-contents)
- [1. Overview](#1-overview)
- [2. Core Safety Principles](#2-core-safety-principles)
    - [1. Ledger‑First Architecture](#1-ledgerfirst-architecture)
    - [2. No Direct Wallet Mutations](#2-no-direct-wallet-mutations)
    - [3. Transaction‑First Execution](#3-transactionfirst-execution)
    - [4. Idempotent Webhooks](#4-idempotent-webhooks)
    - [5. Transaction PIN Security](#5-transaction-pin-security)
- [3. Technology Stack](#3-technology-stack)
- [4. System Architecture](#4-system-architecture)
- [5. Project Structure](#5-project-structure)
- [6. Installation](#6-installation)
- [7. Environment Configuration](#7-environment-configuration)
- [8. Running the Application](#8-running-the-application)
- [9. Security Model](#9-security-model)
    - [JWT Authentication](#jwt-authentication)
    - [Role‑Based Authorization](#rolebased-authorization)
    - [Transaction PIN](#transaction-pin)
    - [KYC Enforcement](#kyc-enforcement)
    - [Rate Limiting](#rate-limiting)
- [10. Wallet \& Ledger System](#10-wallet--ledger-system)
- [11. Transaction Lifecycle](#11-transaction-lifecycle)
  - [12. API Reference (Exhaustive)](#12-api-reference-exhaustive)
    - [12.1 Authentication (`/api/auth`)](#121-authentication-apiauth)
      - [1. Register User](#1-register-user)
      - [2. User Login](#2-user-login)
      - [3. Forget Password](#3-forget-password)
      - [4. Reset Password](#4-reset-password)
      - [5. User Logout](#5-user-logout)
      - [6. PIN Management](#6-pin-management)
    - [12.2 Wallet \& Funding (`/api/wallet`)](#122-wallet--funding-apiwallet)
      - [1. Get Balance](#1-get-balance)
      - [2. Fund Wallet](#2-fund-wallet)
      - [3. Verify Funding (Manual Poll)](#3-verify-funding-manual-poll)
    - [12.3 Services Module (`/api/services`)](#123-services-module-apiservices)
      - [1. Fetch Plans](#1-fetch-plans)
      - [2. Purchase Airtime](#2-purchase-airtime)
      - [3. Purchase Data](#3-purchase-data)
      - [4. Electricity Payment](#4-electricity-payment)
      - [5. Meter Verification](#5-meter-verification)
      - [6. Cable TV](#6-cable-tv)
      - [7. Exam PINs](#7-exam-pins)
      - [8. Purchased PINs History](#8-purchased-pins-history)
      - [9. Check Transaction Status](#9-check-transaction-status)
    - [12.4 KYC Module (`/api/kyc`)](#124-kyc-module-apikyc)
      - [1. Submit KYC](#1-submit-kyc)
      - [2. My KYC Status](#2-my-kyc-status)
    - [12.5 Support Module (`/api/support`)](#125-support-module-apisupport)
      - [1. Create Ticket](#1-create-ticket)
      - [2. My Tickets](#2-my-tickets)
      - [3. Reply to Ticket](#3-reply-to-ticket)
    - [12.6 Withdrawal Module (`/api/withdrawal`)](#126-withdrawal-module-apiwithdrawal)
      - [1. Request Payout](#1-request-payout)
      - [2. My Withdrawals](#2-my-withdrawals)
    - [12.7 Transactions (`/api/transaction-logs`)](#127-transactions-apitransaction-logs)
      - [1. My History](#1-my-history)
      - [2. Single Detail](#2-single-detail)
    - [12.8 Notifications (`/api/notifications`)](#128-notifications-apinotifications)
      - [1. Get List](#1-get-list)
      - [2. Mark as Read](#2-mark-as-read)
    - [12.9 Admin Control (`/api/admin`)](#129-admin-control-apiadmin)
      - [1. User Management](#1-user-management)
      - [2. Role/Block Update](#2-roleblock-update)
      - [3. KYC Audit](#3-kyc-audit)
      - [4. Support Audit](#4-support-audit)
      - [5. Process Withdrawals](#5-process-withdrawals)
    - [12.10 Analytics (`/api/admin/stats`)](#1210-analytics-apiadminstats)
      - [1. Daily Reports](#1-daily-reports)
  - [13. Webhook Handling](#13-webhook-handling)
- [14. Admin \& Analytics](#14-admin--analytics)
- [15. Testing](#15-testing)
- [16. Deployment Notes](#16-deployment-notes)
- [17. Roadmap](#17-roadmap)
    
---

# 1. Overview

Zantara provides a **wallet‑driven fintech infrastructure** supporting digital value services such as:

- Airtime purchases
- Data bundle purchases
- Electricity token payments
- Cable TV subscriptions
- Exam PIN purchases
- Wallet funding
- Referral rewards
- KYC identity verification
- Support ticket management

Every financial action is recorded through a **transaction record and wallet ledger entry**, ensuring the system remains fully auditable.

---

# 2. Core Safety Principles

The backend enforces several critical safety rules:

### 1. Ledger‑First Architecture
Every financial movement is recorded in the **Wallet Ledger**.

### 2. No Direct Wallet Mutations
Wallet balances can only change through the **WalletService**.

### 3. Transaction‑First Execution
A transaction record is created before performing financial actions.

### 4. Idempotent Webhooks
Provider webhooks are tracked and processed once.

### 5. Transaction PIN Security
Sensitive operations require a hashed 4‑digit transaction PIN.

These rules protect against:

- double spending
- balance corruption
- replay attacks
- webhook duplication

---

# 3. Technology Stack

Typical stack used in the backend:

- Node.js
- Express.js
- MongoDB / Mongoose
- JWT Authentication
- Paystack Payment Gateway
- VTU Service Providers
- Cloud Storage (for KYC documents)
- Redis (optional caching / queues)

---

# 4. System Architecture

The backend follows a layered architecture.

Client Applications  
↓  
API Routes  
↓  
Controllers  
↓  
Business Services  
↓  
Data Models  
↓  
Database  
↓  
External Providers

Each layer has a dedicated responsibility, improving scalability and maintainability.

---

# 5. Project Structure

Example structure:

```
src/
  controllers/
  services/
  models/
  routes/
  middleware/
  adapters/
  jobs/
  utils/
  config/
```

Key responsibilities:

Controllers → request handling  
Services → business logic  
Models → database schemas  
Adapters → external provider integration  

---

# 6. Installation

Clone the repository:

```
git clone https://github.com/your-org/zantara-backend.git
cd zantara-backend
```

Use Node.js 22 (>=22.14.0, <23) and the committed lockfile:

```
npm ci
```

---

# 7. Environment Configuration

Use `.env.example` as a template. Inject secrets per environment or keep a private `.env` in the application working directory (service user only, mode `0600`). Never commit it. Replace all placeholders. The following examples show non-secret settings; both also need the shared configuration below.

**Staging behind Nginx, test payments:**

```dotenv
NODE_ENV=staging
HOST=127.0.0.1
PORT=8001
MONGO_DB_NAME=zantara_staging
EXPECTED_DB_NAME=zantara_staging
CLIENT_BASE_URL=https://staging.example.com
CORS_ORIGIN=https://staging.example.com,https://admin-staging.example.com
ONBOARDING_ENFORCEMENT_MODE=observe
PAYMENT_GATEWAY_REQUIRE_LIVE=false
PAYMENT_GATEWAY_ENVIRONMENT=test
STAGING_FINANCIAL_OPERATIONS_ENABLED=false
MAINTENANCE_MODE=false
ENABLE_DIVIDEND_CRON=false
ENABLE_TRANSACTION_RETRY_CRON=false
```

**Production behind Nginx, designated scheduler process after approval:**

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=8000
PRODUCTION_ATLAS_HOST=<production-cluster>.<atlas-id>.mongodb.net
MONGO_DB_NAME=zantara_production
EXPECTED_DB_NAME=zantara_production
CLIENT_BASE_URL=https://app.example.com
CORS_ORIGIN=https://app.example.com,https://admin.example.com
ONBOARDING_ENFORCEMENT_MODE=observe
PAYMENT_GATEWAY_REQUIRE_LIVE=true
PAYMENT_GATEWAY_ENVIRONMENT=live
ENABLE_DIVIDEND_CRON=true
ENABLE_TRANSACTION_RETRY_CRON=true
```

**Configuration rules**

- `NODE_ENV`: `development` (default), `test`, `staging` or `production`. `HOST` is optional: IPv4, unbracketed IPv6 or `localhost`. Omit it to retain Node's default all-interface binding on existing hosts. `PORT` is a decimal integer 1–65535 (default 7000). Do not leave either value blank.
- `ENABLE_DIVIDEND_CRON` and `ENABLE_TRANSACTION_RETRY_CRON` independently accept `true` or `false`. Both must be explicitly set in staging and production; each defaults to false in development and tests. Neither job runs on module import.
- Supply `MONGO_URI` for a transaction-capable Atlas cluster using a separate database user and target for each environment. Include the database in the URI path or set `MONGO_DB_NAME`; if both are present they must match. `EXPECTED_DB_NAME` is required and checked before and after connecting. A database named `test` cannot be used for live payments.
- Set `PROVIDER_CREDENTIAL_ENCRYPTION_KEY` to the **existing permanent** 32-byte AES-256-GCM key (64 hex or 44 base64 characters) for that database. Back it up securely. Changing it breaks encrypted credentials, payment snapshots and fulfillment data. Supply independent `JWT_SECRET`, `EMAIL_OTP_SECRET`, `PHONE_OTP_SECRET`, `RESET_OTP_SECRET` and applicable mail, SMS, Cloudinary and VTU integration settings from `.env.example`.
- Staging and production require an HTTPS `CLIENT_BASE_URL`, comma-separated exact HTTPS origins in `CORS_ORIGIN`, and `ONBOARDING_ENFORCEMENT_MODE` (`off`, `observe`, `new_users`). Keep the approved onboarding ceiling for the existing database and clients.
- `PAYMENT_GATEWAY_REQUIRE_LIVE` is mandatory on deployments. Staging derives `test` from `false` and `live` from `true`. Production requires `true`. Optional `PAYMENT_GATEWAY_ENVIRONMENT` (`test` or `live`) must agree. Both deployments require an active database Paystack record, encrypted secrets and matching `pk_test_`/`sk_test_` or `pk_live_`/`sk_live_` keys before listening.
- Configure Monnify and Flutterwave in the database, including webhook credentials and Monnify contract code. In test staging use `https://sandbox.monnify.com` with `MK_TEST_` credentials and Flutterwave v3 test keys (`FLWSECK_TEST-`, optional `FLWPUBK_TEST-`). Live Monnify uses `https://api.monnify.com`. Flutterwave uses `https://api.flutterwave.com/v3` in both modes. Review archived credentials too. Payment adapters do not fill missing fields from process secrets. Keep live credentials and production data out of staging; the payment switch does not sandbox VTU, mail or SMS.

---

### Restricted staging and operational access

`STAGING_FINANCIAL_OPERATIONS_ENABLED` accepts `true` or `false`. Omission means false; blank or invalid values fail startup. Only `NODE_ENV=staging` applies the restriction. In production this flag has no effect. Keep it false on shared staging. Setting it true enables real financial code paths, including VTU calls, and must be limited to an approved, isolated test environment with sandbox providers. It never overrides payment environment checks, role checks, onboarding, legal acceptance, PIN checks or the shareholding hold.

With the restriction active, both scheduler flags are still required and validated, but neither job starts. Scheduled retries, credential SMS recovery, automatic account provisioning and manual dividends are blocked. `MAINTENANCE_MODE=false` permits normal UI use; `true` adds the existing broad maintenance response and is not a financial safety control. Payment webhooks are mounted before that maintenance middleware and have their own financial guard. Keep `PAYMENT_GATEWAY_REQUIRE_LIVE=false` and `PAYMENT_GATEWAY_ENVIRONMENT=test` for staging. Paystack readiness still runs before listening.

- Financial handlers return **403** with `{"success":false,"code":"STAGING_FINANCIAL_OPERATIONS_DISABLED","message":"Financial operations are disabled in staging."}` after applicable access checks. Show a disabled action and stop polling; do not retry automatically. This includes GET payment verification, transaction status/requery, manual reconciliation, payment webhooks, hosted checkouts, merchant replacement, funding eligibility approval, withdrawals, transfers, adjustments, physical disbursements, investment operations and account provisioning. Blocked webhooks do not acknowledge delivery or record an event.
- Auth, onboarding, legal acceptance, support, KYC, the public active storefront, authenticated prices, customer history, balances, existing virtual accounts, notifications and administrative read views retain their access rules. Registration and OTP flows can still send communications. Use dedicated test recipients and staging delivery settings.
- Administrators retain analytics, user/transaction and catalogue reads, KYC review, support and broadcast management. SuperAdmin is required for service imports/sync/writes, hierarchy changes including pricing, offers and purges, business and notification settings writes, notification diagnostics/tests and withdrawal decisions. Provider/gateway changes, reconciliation writes, financial adjustments, commission changes, system status and audit logs retain SuperAdmin gates. A permitted configuration write can still change routing; it does not authorize a financial operation.
- Use `/api/admin/system/status` for passive database-backed state. `stale` means historical only, `unverified` means no current proof, `unconfigured` means missing setup and `restricted_in_staging` means disabled by policy. Explicit probes report `reachable`, `authenticated` (null for unknown), and `functional`. A reachability check performs HEAD at the origin without credentials. HTTP 401/403 never indicates successful authentication. The gateway test uses test balances or sandbox authentication in staging. It does not activate a gateway or create checkout evidence. Monnify approval still requires timely verified evidence; inconclusive or expired validation requires the existing reconciliation flow.
- A successful provider balance can be zero. `balanceStatus` is `fresh`, `stale` (previous measurement), or `unavailable` (null). Do not display a failed refresh as live or coerce null to zero. `*Configured` indicates presence and `*Valid` indicates local authenticated decryption, **not** upstream acceptance. Monnify API keys, unrecognized metadata, upstream transport data and detailed provider errors are withheld. Leave credential fields untouched on unrelated edits. Use explicit supported fields for metadata edits instead of re-submitting a redacted response.
- Before rollout, verify stored provider secrets are encrypted with the existing database key. Staging and production require public HTTPS destinations. All redirects and Universal cross-origin endpoint overrides are refused. Use the final canonical API URL. Native payment and VTPass hosts are pinned. Universal probes allow known balance/variation path shapes, GET/POST, safe literal parameters and server-side auth templates. `balanceBody`, `variationsBody`, `queryBody` and `verifyBody` remain operation-specific; GET does not append body values. Check custom paths, body fields and header names against the adapter before release. Do not use credentials in URLs.
- Paystack utilities obtain database configuration. Legacy Monnify and Flutterwave utilities reject configured payment runtimes; the empty-database Flutterwave fallback is limited to unconfigured local use. The seed tool and migration scripts are separate CLI tools, not startup steps. Do not run them to restore routing.

# 8. Running the Application

Start development server:

```
npm run dev
```

Start production server:

```
npm start
```

---

# 9. Security Model

The platform implements several security layers.

### JWT Authentication
Users authenticate via JWT tokens.

### Role‑Based Authorization
Admin endpoints require elevated roles.

### Transaction PIN
Sensitive wallet operations require a transaction PIN.

### KYC Enforcement
Service limits may depend on KYC verification level.

### Rate Limiting
API endpoints are protected against abuse.

---

# 10. Wallet & Ledger System

Every user has a **wallet** associated with their account.

Wallet fields:

- balance
- frozen balance
- user reference

However, **wallet balance is not the source of truth**.

The true financial record is the **Wallet Ledger**, which tracks:

- credits
- debits
- refunds
- freezes
- referral rewards

Example ledger entry:

```
{
  type: "debit",
  amount: 1000,
  source: "airtime_purchase",
  transactionId: "..."
}
```

---

# 11. Transaction Lifecycle

Every purchase follows a strict lifecycle.

1. Request validation
2. Transaction record creation
3. Wallet balance check
4. Wallet debit
5. Ledger entry creation
6. External provider request
7. Provider response handling
8. Transaction status update
9. Notification delivery

Possible statuses:

```
pending
processing
success
failed
refunded
reversed
```

If a provider fails, a **wallet refund is automatically issued**.

---

## 12. API Reference (Exhaustive)

### 12.1 Authentication (`/api/auth`)

#### 1. Register User
- **Purpose**: Registers a new user and auto-creates a wallet.
- **Method**: `POST` | **Path**: `/register`
- **Headers**: `Content-Type: application/json`
- **Request Body**: `{ "name": "...", "phone": "...", "password": "...", "email": "..." (optional) }`
- **Expected Response**: `{ "success": true, "token": "..." }`
- **Notes**: Immediately issues access token. Email is optional; Phone is the primary identifier.

#### 2. User Login
- **Purpose**: Authenticates user via phone or email.
- **Method**: `POST` | **Path**: `/login`
- **Request Body**: `{ "identifier": "...", "password": "..." }` (Identifier can be email or phone)
- **Expected Response**: `{ "success": true, "token": "..." }`

#### 3. Forget Password
- **Purpose**: Sends a reset link to the user's email.
- **Method**: `POST` | **Path**: `/forgot-password`
- **Request Body**: `{ "email": "john@example.com" }`
- **Expected Response**: `{ "message": "Reset link sent" }`

#### 4. Reset Password
- **Purpose**: Sets a new password using a token.
- **Method**: `PUT` | **Path**: `/reset-password/:token`
- **Request Body**: `{ "password": "..." }`
- **Expected Response**: `{ "message": "Password updated" }`

#### 5. User Logout
- **Purpose**: Destroys session/client-side token context.
- **Method**: `POST` | **Path**: `/logout`
- **Expected Response**: `{ "success": true, "message": "Logged out" }`

#### 6. PIN Management
- **Purpose**: Sets or changes the 4-digit safety PIN.
- **Method**: `POST` | **Path**: `/set-pin` | `/change-pin`
- **Request Body**: `{ "pin": "1234" }` or `{ "oldPin": "...", "newPin": "..." }`
- **Expected Response**: `{ "success": true, "message": "PIN updated" }`

#### 7. Mobile OTP Verification
- **Purpose**: Verifies user's phone number via 6-digit code.
- **Method**: `POST` | **Path**: `/send-otp` | `/verify-otp`
- **Headers**: `Authorization: Bearer <token>`
- **Request Body (/verify-otp)**: `{ "otp": "123456" }`
- **Expected Response**: `{ "success": true, "message": "Phone verified" }`

---

### 12.2 Wallet & Funding (`/api/wallet`)

#### 1. Get Balance
- **Purpose**: Retrieves available and frozen funds.
- **Method**: `GET` | **Path**: `/`
- **Headers**: `Authorization: Bearer <token>`
- **Expected Response**: `{ "balance": 5000, "frozen": 0 }`

#### 2. Fund Wallet
- **Purpose**: Initializes a Paystack checkout session.
- **Method**: `POST` | **Path**: `/fund`
- **Request Body**: `{ "amount": 1000, "channels": ["card"] }`
- **Expected Response**: `{ "authorization_url": "...", "reference": "ZNT-992-XPI" }`

#### 3. Verify Funding (Manual Poll)
- **Purpose**: Checks status of a funding reference.
- **Method**: `GET` | **Path**: `/verify?reference=ZNT-992-XPI`
- **Expected Response**: `{ "status": "success" }`

---

### 12.3 Services Module (`/api/services`)

#### 1. Fetch Plans
- **Purpose**: Get bundle codes for networks/cables.
- **Method**: `GET` | **Path**: `/plans/:network`
- **Expected Response**: `{ "data": [ { "variation_code": "..." } ] }`

#### 2. Purchase Airtime
- **Purpose**: Top up phone credit via service provider.
- **Method**: `POST` | **Path**: `/airtime`
- **Request Body**: `{ "network": "MTN", "phone": "...", "amount": 100, "pin": "1234" }`
- **Expected Response**: `{ "message": "Airtime sent successfully", "transactionId": "FT982341056" }`

#### 3. Purchase Data
- **Purpose**: Buy mobile data bundles.
- **Method**: `POST` | **Path**: `/data`
- **Request Body**: `{ "serviceID": "...", "billersCode": "...", "variation_code": "...", "phone": "...", "amount": 500, "pin": "..." }`
- **Expected Response**: `{ "message": "Data purchase successful" }`

#### 4. Electricity Payment
- **Purpose**: Pay utility bills and get token.
- **Method**: `POST` | **Path**: `/electricity`
- **Request Body**: `{ "serviceID": "...", "meter_number": "...", "meter_type": "prepaid", "amount": 2000, "pin": "..." }`
- **Expected Response**: `{ "message": "Electricity bill paid" }`

#### 5. Meter Verification
- **Purpose**: Validate customer details before payment.
- **Method**: `POST` | **Path**: `/electricity/verify/meter`
- **Request Body**: `{ "billersCode": "...", "serviceID": "...", "type": "prepaid" }`
- **Expected Response**: `{ "data": { "name": "..." } }`

#### 6. Cable TV
- **Purpose**: Recharge TV subscription (DSTV/GOTV).
- **Method**: `POST` | **Path**: `/cable`
- **Request Body**: `{ "serviceID": "...", "billersCode": "...", "variation_code": "...", "amount": 1000, "pin": "..." }`
- **Expected Response**: `{ "message": "Cable subscription successful" }`

#### 7. Exam PINs
- **Purpose**: Bulk purchase of Exam pins (WAEC/NECO).
- **Method**: `POST` | **Path**: `/purchase-pin`
- **Request Body**: `{ "variation_code": "...", "amount": 1500, "quantity": 1, "pin": "..." }`
- **Expected Response**: `{ "message": "PIN purchased", "data": { "pin": "..." } }`

#### 8. Purchased PINs History
- **Purpose**: Retrieve list of previously bought Exam/Utility PINs.
- **Method**: `GET` | **Path**: `/purchased-pins`
- **Expected Response**: `{ "data": { "pins": [...] } }`

#### 9. Check Transaction Status
- **Purpose**: Manually verify status of any purchase via ref ID.
- **Method**: `POST` | **Path**: `/transaction/status`
- **Request Body**: `{ "refId": "ZNT-992-XPI" }`
- **Expected Response**: `{ "success": true, "status": "success", "transactionId": "FT982341056" }`

---

### 12.4 KYC Module (`/api/kyc`)

#### 1. Submit KYC
- **Purpose**: Upload ID for tiered account upgrades.
- **Method**: `POST` | **Path**: `/submit`
- **Headers**: `multipart/form-data`
- **Expected Response**: `{ "message": "KYC pending" }`
- **Notes**: Documents uploaded to internal storage or cloud.

#### 2. My KYC Status
- **Purpose**: Check verification progress.
- **Method**: `GET` | **Path**: `/my-status`
- **Expected Response**: `{ "success": true, "data": { "status": "pending" } }`

---

### 12.5 Support Module (`/api/support`)

#### 1. Create Ticket
- **Purpose**: Open a new support case.
- **Method**: `POST` | **Path**: `/create`
- **Request Body**: `{ "subject": "...", "message": "...", "priority": "high" }`
- **Expected Response**: `{ "success": true, "message": "Ticket created" }`

#### 2. My Tickets
- **Purpose**: View personal support history.
- **Method**: `GET` | **Path**: `/my-tickets`
- **Expected Response**: `{ "data": [...] }`

#### 3. Reply to Ticket
- **Purpose**: Post a response to an active thread.
- **Method**: `POST` | **Path**: `/reply/:id`
- **Request Body**: `{ "message": "..." }`
- **Expected Response**: `{ "message": "Reply sent" }`

---

### 12.6 Withdrawal Module (`/api/withdrawal`)

#### 1. Request Payout
- **Purpose**: Initiate fund withdrawal to bank.
- **Method**: `POST` | **Path**: `/`
- **Request Body**: `{ "amount": 5000 }`
- **Expected Response**: `{ "message": "Request submitted" }`
- **Notes**: Freezes the amount in the user's wallet immediately.

#### 2. My Withdrawals
- **Purpose**: History of personal payout requests.
- **Method**: `GET` | **Path**: `/me`
- **Expected Response**: `[ { "amount": 5000, "status": "pending" } ]`

---

### 12.7 Transactions (`/api/transaction-logs`)

#### 1. My History
- **Purpose**: Personal purchase and ledger history.
- **Method**: `GET` | **Path**: `/`
- **Expected Response**: `[ { "type": "airtime", "amount": 100 } ]`

#### 2. Single Detail
- **Purpose**: Full status and payload for one transaction.
- **Method**: `GET` | **Path**: `/:id`
- **Expected Response**: `{ "success": true, "data": { "refId": "..." } }`

---

### 12.8 Notifications (`/api/notifications`)

#### 1. Get List
- **Purpose**: Fetch all user alerts and system messages.
- **Method**: `GET` | **Path**: `/`
- **Expected Response**: `{ "data": [...] }`

#### 2. Mark as Read
- **Method**: `POST` | **Path**: `/read/:id`
- **Expected Response**: `{ "success": true }`

---

### 12.9 Admin Control (`/api/admin`)

#### 1. User Management
- **Purpose**: View all platform users.
- **Method**: `GET` | **Path**: `/api/admin/users`
- **Expected Response**: `{ "success": true, "data": [...] }`

#### 2. Role/Block Update
- **Purpose**: Update user permissions or ban account.
- **Method**: `PUT` | **Path**: `/api/admin/users/:id`
- **Request Body**: `{ "role": "admin", "status": "blocked" }`
- **Expected Response**: `{ "success": true }`

#### 3. KYC Audit
- **Purpose**: Review all pending submissions.
- **Method**: `GET` | **Path**: `/api/kyc/all`
- **Expected Response**: `{ "data": [...] }`

#### 4. Support Audit
- **Purpose**: View all platform tickets.
- **Method**: `GET` | **Path**: `/api/support/all`
- **Expected Response**: `{ "data": [...] }`

#### 5. Process Withdrawals
- **Purpose**: SuperAdmin approval/rejection and settlement (financial operation).
- **Method**: `POST` | **Path**: `/api/withdrawal/:id/process`
- **Request Body**: `{ "action": "approve", "adminNote": "..." }`
- **Expected Response**: `{ "message": "Withdrawal processed" }`

---

### 12.10 Analytics (`/api/admin/stats`)

#### 1. Daily Reports
Verified `admin` or `superAdmin` access is required.
- **GET** `/transactions/daily`: Transaction volume trends.
- **GET** `/transactions/daily-revenue`: Financial success stats.
- **GET** `/services/top-used`: Product popularity.
- **GET** `/users/registrations/daily`: Registration trends.

---

## 13. Webhook Handling
Zantara integrates secure webhooks for auto-funding:
- **Paystack**: `/webhooks/paystack`
- **Monnify**: `/webhooks/monnify`
- **Flutterwave**: `/webhooks/flutterwave`

*Security Note*: All webhooks enforce IP whitelisting or HMAC signature verification.

---

# 14. Admin & Analytics

Admin features include:

- transaction monitoring
- user management
- KYC approval/rejection
- wallet adjustments
- system configuration

Analytics endpoints provide:

- daily transaction statistics
- top used services
- user growth metrics

---

# 15. Testing

Run automated tests:

```bash
npm test
```

The default suite is serial and blocks non-loopback network access. It does not
run the explicitly opted-in real-database KYC invariant test or any scripts
under `scripts/`.

Testing should cover:

- authentication
- wallet funding
- transaction flow
- provider integrations
- webhook handling

---

# 16. Deployment Notes

### Ubuntu 24.04, Nginx and PM2

- Use an unprivileged service user, a patched Node 22 release and `npm ci --omit=dev`. Run `npm audit --omit=dev` and the guarded suite before releases. Mongoose 9 uses the MongoDB 7 driver. Check Atlas version compatibility, allowlist only the VPS egress address, keep TLS enabled and verify backups.
- Terminate HTTPS at Nginx. Proxy to `http://127.0.0.1:8000` with `Host $host`, `X-Forwarded-Proto $scheme` and **overwrite** `X-Forwarded-For` with `$remote_addr` for a single edge proxy. Express trusts one hop. Block public access to the Node port, preserve raw webhook bodies and signature headers, and keep secrets out of proxy logs.
- Start `server.js` under PM2 with the correct working directory and environment. Prefer one fork initially; use separate ports for separate forks on the same host. Allow more than 35 seconds for graceful shutdown, refresh PM2's environment when changing flags, and verify the loopback listener and `/api` health response. Disable both jobs on additional API-only processes. Use one scheduler process per database to minimize duplicate scanning.

### Payouts and recovery

- At **00:00 Africa/Lagos** the dividend job checks the configured payout day. Both scheduled and superAdmin manual runs (`POST /api/investment/admin/payout/trigger`) use the previous Lagos calendar month, inclusive of its first midnight and exclusive of the next. Disabling the job leaves the authorized manual route available. A missed day requires manual review.
- Each payout inserts a permanent `dividendPayouts` document with unique `_id` `YYYY-MM` in the same MongoDB transaction as the balance changes and ledger inserts. No backfill or custom index is required. Allow collection creation or pre-create this unsharded collection with the standard `_id` index. Retain markers in backups. Stop old payout writers before cutover; reconcile the last `details.month` label and profit boundaries if the previous host used another locale or timezone.
- Recovery runs every five minutes for expired settlement leases, stale credential SMS and eligible virtual accounts. It never resubmits VTU purchases. The recovery switch also controls the short failed credential-SMS retry timer in that process. Check existing unique SMS `(userId, eventKey)` and financial indexes before enabling. Claims protect concurrent writes; an external provider may still process a request before a crash prevents local acknowledgment. Reconcile ambiguous results before manual intervention.

---

# 17. Roadmap

Potential improvements:

- advanced reconciliation dashboard
- fraud detection rules
- real‑time provider monitoring
- microservice decomposition
- improved retry queues

---

---
© 2026 Zantara Fintech Systems. All rights reserved.
