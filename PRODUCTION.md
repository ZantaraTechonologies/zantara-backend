# Zantara: controlled Truehost production release

These are operator instructions for an approved release. Production and staging must have different Unix users, PM2 daemons, releases, secrets, DNS names and Atlas clusters. Staging already occupies **8001**. Do not edit its files or restart its process. Do not repoint Render or change mail routing as part of this procedure.

## 1. Release gates

Record the two approved Git SHAs, artifact checksums, current live release if any, nginx configuration, DNS zone/TTLs, Atlas restore point, test evidence, operator and rollback owner in the change record. Confirm the customer migration/opening balance plan. Never copy staging users, wallets, checkouts, documents or API credentials into live. For an existing service, quiesce old writers and reconcile the final ledger before allowing writes on a different cluster. DNS alone cannot prevent simultaneous writers.

Use a patched Node 22 release satisfying `>=22.14.0 <23`, npm with the committed locks, Ubuntu 24.04, Nginx, PM2 and Certbot. On isolated build infrastructure in clean approved checkouts:

```sh
# backend
npm ci --ignore-scripts
npm test
MONGOD_BINARY=/usr/bin/mongod npm run test:replica
npm audit --omit=dev
git diff --check
# frontend (run in the web checkout)
npm ci --ignore-scripts
npm test
npm run typecheck
npm run lint
VITE_API_BASE_URL=https://api.zantara.com.ng npm run build
npm audit --omit=dev
git diff --check
```

Use only disposable test runners with no live secrets. The replica command creates a fresh loopback-only, temporary single-node replica set, verifies its PID before initialization, builds schema indexes there, runs the real transaction tests with mocked external boundaries, and removes that dbpath. It is separate from `npm test`. The backend runs JavaScript directly; it has no compilation, TypeScript or lint script. Only the web `dist/` is public. Verify its API origin and absence of secrets/source maps. Never put secrets in `VITE_*`.

## 2. Live identities, secrets and database

As root, provision only if missing. Use a service account without sudo or SSH login. Verify Node and PM2 are on its non-interactive PATH. Open HTTPS and HTTP for ACME, restrict SSH to operations, and keep 8000/8001 and MongoDB inaccessible publicly. Keep the clock synchronized.

```sh
sudo adduser --system --group --home /home/zantara-live --shell /usr/sbin/nologin zantara-live
sudo install -d -m 0755 /srv/zantara/live /srv/zantara/live/releases
sudo install -d -o root -g zantara-live -m 0750 /srv/zantara/live/shared
sudo install -d -o zantara-live -g zantara-live -m 0750 /srv/zantara/live/logs
```

The account needs traversal rights on `/srv/zantara`; grant minimally without changing staging ownership. Place **only** the live runtime values below in `/srv/zantara/live/shared/backend.env` (`root:zantara-live`, `0640`), via a secret manager. No secrets in the PM2 config, artifacts, commands or shell history. Quote dotenv values containing `#` or spaces. The real file must not contain placeholder strings.

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=8000
CLIENT_BASE_URL=https://zantara.com.ng
CORS_ORIGIN=https://zantara.com.ng
MONGO_URI=mongodb+srv://<encoded-user>:<encoded-password>@<production-cluster>.<atlas-id>.mongodb.net/zantara_production?retryWrites=true&w=majority
PRODUCTION_ATLAS_HOST=<production-cluster>.<atlas-id>.mongodb.net
MONGO_DB_NAME=zantara_production
EXPECTED_DB_NAME=zantara_production
PROVIDER_CREDENTIAL_ENCRYPTION_KEY=<permanent-32-byte-key-as-64-hex-or-44-base64>
JWT_SECRET=<independent-random-secret>
RESET_OTP_SECRET=<independent-random-secret>
EMAIL_OTP_SECRET=<independent-random-secret>
PHONE_OTP_SECRET=<independent-random-secret>
MAIL_USER=<approved-Gmail-or-Workspace-sender>
MAIL_PASS=<approved-application-password>
ADMIN_EMAIL=<operations-mailbox>
TERMII_API_KEY=<approved-live-Termii-key>
TERMII_SENDER_ID=<approved-sender>
CLOUDINARY_CLOUD_NAME=<live-cloud-name>
CLOUDINARY_API_KEY=<live-upload-key>
CLOUDINARY_API_SECRET=<live-upload-secret>
ONBOARDING_ENFORCEMENT_MODE=<approved-off-observe-or-new_users>
PUBLIC_SHAREHOLDING_KYC_HOLD=true
PAYMENT_GATEWAY_REQUIRE_LIVE=true
PAYMENT_GATEWAY_ENVIRONMENT=live
STAGING_FINANCIAL_OPERATIONS_ENABLED=false
ENABLE_DIVIDEND_CRON=false
ENABLE_TRANSACTION_RETRY_CRON=false
MAINTENANCE_MODE=false
```

- Pin the hostname using an independent Atlas inventory, not by copying an unverified URI. Startup checks the SRV host, database selectors and connected name. App credentials must have **no access** to test/staging. TLS validation must remain enabled. The staging flag has no effect in production. Maintenance mode is a broad HTTP control with exceptions for webhooks; it does not stop jobs. Use the edge and process controls below to isolate the canary.
- Use separate random values with at least 32 bytes of entropy for each signing/OTP secret (minimum length 32 characters). Keep AES-256-GCM `enc:v1` compatible. Escrow the exact key separately from backups with dual-controlled recovery. An existing database needs its original key, including for archived credentials and fulfillment. Do not rotate by replacing it in place. OTP secret changes invalidate challenges; JWT rotation signs everyone out. Keep a versioned, encrypted record of the configuration for rollback.
- Confirm Gmail SMTP STARTTLS on port 587, verified sending identity, sender limits and reset notifications enabled (`NOTIFICATION_SETTINGS.email.password_reset`). Recovery uses **verified customer email**: POST `/api/auth/forgot-password` with `email`, POST `/api/auth/verify-reset-otp` with `email,otp` as strings, PUT `/api/auth/reset-password` with `token,password` in JSON. Six digits, 10 minutes, 5 guesses, 60-second account cooldown; separate 10-minute single-use authorization, 12+ characters and at most 72 UTF-8 bytes, history check and session revocation. Request/verify/complete have IP budgets 5/10/10 per 15 minutes, per process. Keep legacy verified phone recovery and the legacy token-path completion route only for client compatibility; disable path/body capture in observability. Staff need separate controlled recovery. Unverified users require support with identity checks.
- Confirm approved Termii sender, private/authenticated KYC storage and restricted Cloudinary credentials. Choose onboarding enforcement with compliance; preserve existing enrollment and legal acceptance checks. Publish approved mandatory terms/privacy and applicable notices before registration. Preserve the public shareholding hold pending separate authorization.

### Atlas preflight

Use a separate production replica-set cluster with sufficient storage and connection limits, TLS, Atlas IP allowlist restricted to VPS egress and secured operations hosts. Use a dedicated database-scoped user: `find`, `insert`, `update`, `remove`, `listIndexes`, `listCollections` and necessary collection access; pre-create collections and indexes with a separate short-lived provisioning identity (`createCollection`, `createIndex`, index inspection; drop/rename only under separate migration approval). Database-scoped `readWrite` is a broader fallback if custom roles are unavailable. No admin or cross-database roles for runtime. Transactions require a replica set; use majority durability. Production disables Mongoose automatic creation/indexing.

On a clean release without an `.env`, obtain the authoritative schema inventory offline. The following only prints collection names and index specs; it does not connect:

```sh
node -e 'const fs=require("node:fs"),m=require("mongoose"); for(const f of fs.readdirSync("models").filter(f=>f.endsWith(".js")))require("./models/"+f);for(const model of Object.values(m.models))console.log(model.collection.name,JSON.stringify(model.schema.indexes()))'
```

Have the DBA compare against `listIndexes` and pre-provision **all** schema collections and indexes. On existing databases, inspect duplicates, missing keys, incompatible old indexes and collection collations first. Use separately reviewed, target-checked dry runs of the matching `scripts/migrate_*` tools where required; never run a blanket migration, `syncIndexes`, or seed a live cluster from environment defaults. The startup gate reads the core unique indexes, including partial/sparse definitions; it does not create or repair them.

| Collection/model | Required constraints and operational indexes |
|---|---|
| User, Wallet | Unique phone; unique sparse email; one wallet per user (`userId_1_unique`) |
| WalletLedger | Unique `settlementKey` for string values; wallet, user and reference indexes |
| Transaction | Unique `transactionId`; unique `refId` in `[ZNT-R-, ZNT-R.)`; unique string `providerRequestId`; unique `(userId,idempotencyKey)` when key is a string, named `userId_1_idempotencyKey_1_unique_partial` |
| TransactionStatus | Unique `refId`; unique `(confirmedProvider,confirmedProviderRef)` when both strings; index `(status,settlementLeaseExpiresAt)`, created time and owner |
| WebhookEvent | Unique `(provider,eventId)`; no obsolete global event-ID uniqueness; status and provider indexes |
| PaymentGateway, Provider | Unique gateway code and name, single default partial unique `isDefault:true`; unique provider name |
| Withdrawal, ShareExitRequest, InvestmentWithdrawal, WithdrawalRequest | Unique withdrawal `reference`, sparse unique `refId` on applicable requests |
| Kyc, Notification, SmsDelivery | One pending KYC per user; unique `(userId,eventKey)` for string notification keys and for all SMS batches; SMS stale scan index |
| Investment | Pre-create unsharded `dividendPayouts` with unique `_id` (Lagos YYYY-MM); keep share lock and exit quota collections and markers permanently |
| Other | Include legal publication and acceptance, pricing, identity, offer, hierarchy and settlement unique indexes from the inventory |

Provision the first privileged account through the existing `scripts/bootstrap_superadmin.js` only after independent target review. Its explicit URI path and separate `BOOTSTRAP_SUPERADMIN_CONFIRM`, `BOOTSTRAP_SUPERADMIN_NAME`, `BOOTSTRAP_SUPERADMIN_PHONE`, `BOOTSTRAP_SUPERADMIN_PASSWORD`, optional `BOOTSTRAP_SUPERADMIN_EMAIL` belong in an ephemeral operator environment only. Do not retain them in the service. Require an approved recovery path, strong password and restricted administrative access.

Have the authorized operator provision **database-managed** active LIVE Paystack before boot, using the permanent key and approved secure provisioning process. `pk_live_` and encrypted `sk_live_`, encrypted optional webhook secret, base `https://api.paystack.co`. No automatic gateway seeding. Review every active record: startup rejects test, unsupported or unreadable active credentials. Use Monnify `https://api.monnify.com`, approved `MK_PROD_` identity, contract and encrypted secrets. Confirm the actual live key format before enabling. Retain isolation until verified, version-bound checkout evidence within its 24-hour window and explicit approval; activation/default selection remain separate. Expiry after timely approval does not require recurring checkout. Reconcile ambiguous/expired references before another attempt. Never retarget archived merchants. Keep Flutterwave inactive unless approved, with matching v3 live keys and webhook hash. Validate VTPass and Universal vendors per product, including host/path, pricing, test/live account, float, KYC, authentication, availability and refund terms. No `PAYSTACK_*`, `MONNIFY_*`, `FLUTTERWAVE_*`, `VTPASS_*` or `VTU_API_URI` runtime fallback is required. Use only approved live credentials for the live process.

Enable continuous Atlas backups/PITR before writes. Agree RPO/RTO, retention, encryption, off-account protection and access alerts. Take a pre-release snapshot. Restore to a separate isolated cluster, confirm key recovery, indexes, ledger totals, outstanding settlements, frozen funds and payout markers with outbound delivery disabled. Record actual restore time and reconciliation sign-off. Never replay external payments from a restored queue blindly.

## 3. Release layout and PM2

Copy the approved backend artifact (including lockfile, excluding `.env*`, `.git`, `node_modules`, scratch and uploaded data) and matching prebuilt web `dist/` into the two directories below. Use a unique release ID, and retain the previous pair. Commands assume an authorized operator on the VPS, an installed system Node/PM2 and a root shell for provisioning.

```sh
BASE=/srv/zantara/live
REL='REPLACE_WITH_APPROVED_RELEASE_ID'
install -d -m 0755 "$BASE/releases/$REL" "$BASE/releases/$REL/web"
install -d -o zantara-live -g zantara-live -m 0750 "$BASE/releases/$REL/backend"
# Transfer reviewed artifacts here and verify checksums. web/index.html must exist.
sudo -u zantara-live -H npm --prefix "$BASE/releases/$REL/backend" ci --omit=dev --ignore-scripts
readlink -f "$BASE/current"  # record the previous target if present
ln -s "$BASE/releases/$REL" "$BASE/next-$REL"
mv -Tf "$BASE/next-$REL" "$BASE/current"
```

Place this file at `/srv/zantara/live/ecosystem.config.js` outside the release. Keep PM2's own home private. `--env-file` is read by Node, not supplied in PM2's saved environment. Start with a clean service environment because inherited environment variables override the file. Do not place another `.env` inside the release.

```js
module.exports = { apps: [{
  name: 'zantara-live', cwd: '/srv/zantara/live/current/backend', script: 'server.js',
  node_args: '--env-file=/srv/zantara/live/shared/backend.env',
  exec_mode: 'fork', instances: 1, autorestart: true, restart_delay: 5000,
  max_restarts: 5, min_uptime: '30s', kill_timeout: 45000, time: true,
  out_file: '/srv/zantara/live/logs/api.log', error_file: '/srv/zantara/live/logs/error.log',
  env: { NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '8000' }
}] };
```

Start only after database preflight and with public live ingress closed. For replacement releases, first drain traffic and stop/delete only this app under its own user, then switch the symlink and start fresh. Never use `pm2 restart all`.

```sh
sudo -u zantara-live -H pm2 start /srv/zantara/live/ecosystem.config.js --only zantara-live
sudo -u zantara-live -H pm2 status
ss -ltnp | grep -E ':(8000|8001) '
curl -fsS http://127.0.0.1:8000/api
curl -fsS http://127.0.0.1:8000/api/settings/public
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8000/api/admin/stats/transactions/daily
```

Expect loopback 8000, unchanged staging 8001, API readiness, restricted flag false, and 401 respectively. Confirm startup gates and a staff passive snapshot. A health response alone does not prove database writes or provider acceptance. Configure boot startup once with `pm2 startup systemd -u zantara-live --hp /home/zantara-live` using the installed PM2 path, then `sudo -u zantara-live -H pm2 save` only for the accepted release. Test restart with the live ingress restricted.

## 4. DNS, TLS and Nginx

Export the current zone. Check existing MX targets, apex-hosted mail, CNAMEs, SPF `a`/`mx` mechanisms, DKIM, DMARC, autodiscover, DNSSEC and CAA. If mail points at the apex, resolve mail hosting and SPF before moving the apex. Do not replace nameservers or overwrite MX/TXT/mail records. Lower only web/API TTLs ahead of the approved window. Prepare A records for `zantara.com.ng` and `api.zantara.com.ng` to the VPS. Publish AAAA only after testing IPv6 listeners and firewall; remove conflicting web-only records during approved cutover. Keep staging DNS unchanged.

Obtain a Let's Encrypt SAN certificate before opening traffic, preferably DNS-01 with a restricted, automated DNS plugin for the actual DNS provider and separate credentials. For HTTP-01, first point web records at the VPS and serve only `/.well-known/acme-challenge/` from `/var/www/letsencrypt` on port 80 with all other live paths closed. Then run:

```sh
certbot certonly --webroot -w /var/www/letsencrypt --cert-name zantara-live -d zantara.com.ng -d api.zantara.com.ng
certbot renew --dry-run --cert-name zantara-live
```

Install the following in **a separate** `/etc/nginx/sites-available/zantara-live` included in the `http` context. Use existing certificate paths if different. Replace `192.0.2.1` with the operator IP in both TLS servers for a closed canary. Permit verified webhook traffic only in the approved acceptance window. Never put an auth challenge in front of signed webhooks once live. Do not log tokens, request paths containing secrets, bodies, authorization headers, cookies or query strings. Keep error logs restricted and scrub upstream telemetry.

```nginx
log_format zantara_live '$time_iso8601 $host $request_method $status $request_time $upstream_response_time';
server {
    listen 80;
    server_name zantara.com.ng api.zantara.com.ng;
    access_log /var/log/nginx/zantara-live-access.log zantara_live;
    location ^~ /.well-known/acme-challenge/ { root /var/www/letsencrypt; }
    location / { return 308 https://$host$request_uri; }
}
server {
    listen 443 ssl;
    server_name zantara.com.ng;
    ssl_certificate /etc/letsencrypt/live/zantara-live/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/zantara-live/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    # Replace this documentation address with the operator IP before the canary.
    allow 192.0.2.1;
    deny all;
    access_log /var/log/nginx/zantara-live-access.log zantara_live;
    root /srv/zantara/live/current/web;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy no-referrer always;
    location ~ /\. { deny all; }
    location /assets/ { try_files $uri =404; expires 1y; }
    location = /index.html { expires -1; }
    location / { try_files $uri $uri/ /index.html; }
}
server {
    listen 443 ssl;
    server_name api.zantara.com.ng;
    ssl_certificate /etc/letsencrypt/live/zantara-live/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/zantara-live/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    allow 192.0.2.1;
    deny all;
    access_log /var/log/nginx/zantara-live-access.log zantara_live;
    client_max_body_size 12m;
    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 5s;
        proxy_send_timeout 60s;
        proxy_read_timeout 60s;
        proxy_next_upstream off;
    }
}
```

Ensure `www-data` can traverse the release path and read only web content. The trust model is one Nginx edge on loopback. An upstream CDN requires separate real-IP configuration. Keep multipart limits consistent with the application. Enable once, after reviewing duplicate server names:

```sh
ln -s /etc/nginx/sites-available/zantara-live /etc/nginx/sites-enabled/zantara-live
nginx -t && systemctl reload nginx
curl --resolve zantara.com.ng:443:<vps-ip> -fsSI https://zantara.com.ng/
curl --resolve api.zantara.com.ng:443:<vps-ip> -fsS https://api.zantara.com.ng/api
```

Configure **one** canonical webhook per enabled gateway: `https://api.zantara.com.ng/api/webhooks/payment/paystack`, `/monnify` or `/flutterwave` replacing the final component. Callback origin is the website, path `/<adapter>/return`. Preserve raw request bytes, signature headers and status codes. Verify actual TLS names, CORS for the exact live website, redirects, staging availability, session and role boundaries before removing IP restrictions. Check DNS from independent resolvers after approved cutover and restore web TTLs after stability.

## 5. Financial acceptance and continuous operation

Record operator, approved cap, unique reference, before/after wallet and ledger, expected fee, provider evidence and reconciliation outcome. Use owner-authorized controlled accounts only. Never send real funds to force a failure or deliberately retry an ambiguous purchase.

1. Validate account login/logout, delivery to a controlled verified mailbox, OTP expiry/replay and old-session rejection. Confirm role denials, approved legal documents, KYC and private uploads. Check toast announcements, light/dark theme and admin status. Confirm test credentials cannot load and VTPass/Universal balances preserve actual zero and stale flags.
2. For each individually approved live merchant, test authentication and confirm webhook signing, return URL and settlement bank. For Monnify follow the existing supervised non-creditable checkout and approval sequence. Keep unapproved merchants, offers, virtual accounts and investments disabled. Verify balance and merchant identity before activation.
3. Run one minimum approved funding amount, verify server-side amount/owner/currency/reference, wait for signed webhook and check exactly one ledger credit. Confirm repeat verification returns the existing outcome. Inspect rejected and duplicate deliveries in the provider dashboard. Use sandbox/local evidence for malformed and adversarial cases.
4. Test one approved, low-value SKU per enabled category including airtime/data, TV and electricity where approved. Confirm price, cost, provider reference, one debit, delivery, correct commission and private token access. Review pending state with provider status enquiry only. Confirm a genuine definitive failure has at most one matching refund. Never manually credit a pending transaction based on a client screenshot.
5. Check transfer debit + fee, recipient credit and ledger conservation. Verify withdrawal freeze and manual SuperAdmin handling against external bank evidence; approval records local settlement and does not itself prove bank payout. Prove rejections restore frozen funds. Have a second operator reconcile any adjustment. Do not retry a POST after an uncertain response without inspecting the original ledger.
6. Keep `PUBLIC_SHAREHOLDING_KYC_HOLD=true` and dividends off unless legally authorized. Separately validate share caps, issuance evidence, Lagos prior-month profit, last legacy payout, permanent period marker and balances before authorizing a distribution. Do not use a production dividend merely as a test.
7. Review pending payments, historical snapshots, SMS and virtual-account consent/backlog before enabling either scheduler. Use one designated process per database. Enable retry first only with explicit operational approval; observe at least two five-minute cycles. No automatic VTU resubmission. Enable dividends separately only after finance approval of the midnight `Africa/Lagos` schedule. Restart the individual process after env changes and recheck health.
8. Before general access, reconcile trial totals to provider and bank statements, document residual pending items, sign off restore testing and rollback owners. Stop on any duplicate, mismatch, unexpected live gateway, unexplained balance, permission failure or untraceable payment.

Monitor 5xx/429, TLS expiry, PM2 crash loops, CPU/RAM/disk, Atlas connections/lag/backups, webhook verification failures, long-running leases, reconciliation count/age, interrupted VTU dispatch, refund and withdrawal mismatches, balance freshness, float and OTP delivery. Configure restricted logrotate for `/srv/zantara/live/logs/*.log` and the dedicated Nginx logs (daily, bounded size and retention; reopen appropriately). Never export PM2 environment dumps, raw webhooks or recovery data. Keep immutable financial audit records separate from operational logs and agree alert thresholds/on-call escalation before access.

## 6. Rollback

Restrict live ingress first; pause vendor initiation, return a retryable non-2xx response for unprocessed webhooks and record in-flight references. Disable both scheduler flags in the live env, drain and stop only `zantara-live`. Reconcile provider callbacks and amounts before letting a previous build write. Preserve current logs, marker records, key versions and a snapshot. Use the previously recorded, compatible release pair and corresponding live config:

```sh
BASE=/srv/zantara/live
PREVIOUS='REPLACE_WITH_APPROVED_PREVIOUS_ID'
sudo -u zantara-live -H pm2 stop zantara-live
sudo -u zantara-live -H pm2 delete zantara-live
ln -s "$BASE/releases/$PREVIOUS" "$BASE/rollback-$PREVIOUS"
mv -Tf "$BASE/rollback-$PREVIOUS" "$BASE/current"
sudo -u zantara-live -H pm2 start "$BASE/ecosystem.config.js" --only zantara-live
curl -fsS http://127.0.0.1:8000/api
nginx -t && systemctl reload nginx
```

Repeat canary checks, verify write ownership, then restore ingress, re-enable only approved workers and `pm2 save` as the live user. Restore the former Nginx file if changed. On first launch without a known-good release, keep ingress closed and use maintenance communications. Revert only affected web DNS records if authorized and the original origin can safely serve the same financial state. Do not route production to staging. Do not rewind the database for a code rollback. If data recovery is required, restore to a separate cluster, reconcile all external activity since the restore point, verify keys/indexes and obtain explicit approval before switching the pin and URI.
