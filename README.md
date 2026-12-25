# CoBuddy Companion Backend — Enterprise NestJS Service

[![NestJS Version](https://img.shields.io/badge/NestJS-11.0.0-E0234E?style=flat-square&logo=nestjs)](https://nestjs.com/)
[![Prisma ORM](https://img.shields.io/badge/Prisma-7.9.1-2D3748?style=flat-square&logo=prisma)](https://www.prisma.io/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?style=flat-square&logo=postgresql)](https://www.postgresql.org/)
[![Redis](https://img.shields.io/badge/Redis-7-DC382D?style=flat-square&logo=redis)](https://redis.io/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)
[![License](https://img.shields.io/badge/License-Proprietary-blue.svg?style=flat-square)](LICENSE)

The **Companion Backend** is the core server application powering the **CoBuddy Companion Platform** (Mobile & Web). Built with **NestJS**, **Prisma ORM**, **PostgreSQL**, and **Redis**, this service orchestrates companion onboarding applications, availability scheduling, booking request approvals and counter-offers, session check-ins, financial earnings ledgers, atomic payout withdrawals, and emergency safety workflows.


### Current Android beta releases (Dec 25, 2026)

[Customer v1.0.79](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.79) · [Customer ARM64 APK](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/download/v1.0.79/CoBuddy-Customer_v1.0.79-arm64-v8a.apk) · [Companion v1.0.141](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.141) · [Companion ARM64 APK](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/download/v1.0.141/CoBuddy-Companion_v1.0.141-arm64-v8a.apk)

**Backend deployments:** [Customer c79e6b1](https://github.com/CoBuddyHQ/CobuddyCustomerBackend/actions/runs/51832626131) (live KYC review evidence + private media proxy + BYTEA backup + masked doc persistence + resubmission + customer-side 30m overlap guard), [Companion 6875bab](https://github.com/CoBuddyHQ/CoBuddyCompanionBackend/actions/runs/51832634071) (live review evidence + private media proxy + fresh live GPS distance fallback + `PUT /scheduled` opt-in + offline scheduled discovery + 24h/1h/15m reminder cron + quiet active-session alerts) and [Admin 2cb28b1](https://github.com/CoBuddyHQ/CoBuddy-Admin/actions/runs/51758894854) succeeded.

**QA status (Dec 26, 2026):** Customer signed release [51830597392](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/actions/runs/51830597392) (`8cb4711`, two-tab Book Now / Schedule Later switcher, 3/5/10 km radius pills, expand & scheduled CTAs, rounded distance privacy note, includes `v1.0.78` booking rules) and Companion signed release [51832648912](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/actions/runs/51832648912) (`86a90ff`, independent Schedule Later opt-in toggle + consented foreground live GPS heartbeat, includes `v1.0.140` Book Now / Scheduled rules copy) succeeded. Companion [PR #39](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/pull/39) is included in signed release [51780568372](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/actions/runs/51780568372); main TypeScript and 249/249 unit tests passed. Test-only [PR #40](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/pull/40) passed 251/251 tests, including the rendered category screen with mocked save/reload and retry. [Fresh API 35 x86_64 emulator smoke](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/actions/runs/51783592729) verified checksum, installation and launch without immediate app crash. Physical ARM64 phone, actual account login/category save/relogin and end-to-end KYC/payment remain unverified.

---

## Table of Contents

- [1. System Architecture & Cross-Service Topology](#1-system-architecture--cross-service-topology)
- [2. Core Features & Business Domains](#2-core-features--business-domains)
- [3. Deep Technical System Design](#3-deep-technical-system-design)
  - [3.1 Booking Request & Counter-Offer State Machine](#31-booking-request--counter-offer-state-machine)
  - [3.2 Companion Onboarding & Admin Application Sync](#32-companion-onboarding--admin-application-sync)
  - [3.3 Financial Earnings & Atomic Payout Ledger](#33-financial-earnings--atomic-payout-ledger)
  - [3.4 Real-time Communication & Emergency Safety](#34-real-time-communication--emergency-safety)
- [4. Directory & Module Structure](#4-directory--module-structure)
- [5. Complete API Reference](#5-complete-api-reference)
- [6. Database Schema & Prisma Models](#6-database-schema--prisma-models)
- [7. Environment Configuration](#7-environment-configuration)
- [8. Local Development & Docker Setup](#8-local-development--docker-setup)
- [9. Testing & Code Quality](#9-testing--code-quality)

---

## 1. System Architecture & Cross-Service Topology

The Companion Backend acts as the supply-side engine of the CoBuddy ecosystem, coordinating with Customer and Admin services via secured S2S APIs:

```mermaid
flowchart TD
    subgraph Clients["Companion Clients"]
        CM["Companion Mobile App<br/>(React Native)"]
    end

    subgraph CompanionService["Companion Backend (Port 4001 / 4401)"]
        GW["NestJS API Gateway & Guards"]
        AuthM["Auth & Token Rotation"]
        AppM["Companion Application Module"]
        ReqM["Booking Request Manager"]
        SessM["Session Orchestrator"]
        EarnM["Earnings & Atomic Payouts"]
        SafeM["Safety & SOS Dispatcher"]
        PrismaC["Prisma ORM 7.x"]
    end

    subgraph Storage["Companion Data Layer"]
        CDB[("PostgreSQL 16<br/>cobuddy_companion")]
        CRedis[("Redis 7<br/>Session Cache & Queues")]
    end

    subgraph CustomerService["Customer Service (Port 4002 / 4402)"]
        CustAPI["Customer Backend S2S Endpoints"]
    end

    subgraph AdminService["Admin Operations (Port 4000 / 4400)"]
        AdminAPI["Admin Application & Verification Sync"]
    end

    CM -->|REST API / HTTPS| GW
    GW --> AuthM
    GW --> AppM
    GW --> ReqM
    GW --> SessM
    GW --> EarnM
    GW --> SafeM

    AuthM & AppM & ReqM & SessM & EarnM & SafeM --> PrismaC
    PrismaC --> CDB
    GW --> CRedis

    ReqM -->|S2S Status Sync /internal/bookings/sync-status| CustAPI
    AppM -->|S2S Application Sync /internal/companion-applications/sync| AdminAPI
    EarnM -->|S2S Payout Audit Record| AdminAPI
    SafeM -->|S2S Emergency Alert Sync| AdminAPI
```

---

## 2. Core Features & Business Domains

* **Authentication & Role-Based Access**: Passwordless phone OTP login with QA bypass, JWT access token generation (15m expiration) and cryptographic refresh token rotation.
* **Onboarding & Vetting**: Multi-tier companion onboarding workflow (KYC documents, identity verification, background declaration, video introduction, and Admin interview scheduling).
* **Profile & Portfolio Management**: Public companion profile configuration including hourly rates, activity pacing, communication styles, city and area coverage, bio, and gallery photos.
* **Request & Counter-Offer Engine**: Real-time receipt of customer booking requests with full client profiles, proposed venues, activities, and timings. Supports instant accept, decline, or counter-offering modified venues/durations.
* **Live In-Person Session Execution**: OTP-based start verification, active meeting duration timers, companion check-out, and immediate session sign-off.
* **Earnings & Double-Entry Payout Ledger**: Net earnings computation (85% companion cut, 15% platform fee), daily/weekly breakdown, wallet balance tracking, and atomic withdrawal requests with serializable transaction isolation.
* **Safety & Panic Escalation**: Dedicated emergency SOS triggering with GPS coordinates, trusted contact logging, and immediate Admin incident escalation.

---

## 3. Deep Technical System Design

### 3.1 Booking Request & Counter-Offer State Machine

```mermaid
stateDiagram-v2
    [*] --> RECEIVED: Customer places booking request
    RECEIVED --> ACCEPTED: Companion clicks Accept
    RECEIVED --> DECLINED: Companion clicks Decline
    RECEIVED --> COUNTER_OFFERED: Companion proposes new time/venue
    RECEIVED --> EXPIRED: Timeout without response

    COUNTER_OFFERED --> ACCEPTED: Customer accepts counter-offer
    COUNTER_OFFERED --> DECLINED: Customer declines counter-offer

    ACCEPTED --> IN_PROGRESS: Both meet and verify Check-in OTP
    IN_PROGRESS --> COMPLETED: Companion clicks Finish Session
    IN_PROGRESS --> EMERGENCY_SOS: SOS triggered during meeting

    COMPLETED --> EARNINGS_CREDITED: 85% net earnings credited to wallet
    EARNINGS_CREDITED --> [*]
    DECLINED --> [*]
    EXPIRED --> [*]
```

### 3.2 Companion Onboarding & Admin Application Sync

1. **Submission**: Companion submits identity papers, proof of address, bio, spoken languages, and social links via `/api/v1/application/submit`.
2. **S2S Mirroring**: Companion Backend triggers an internal S2S POST request to `Admin Backend:4000/api/internal/companion-applications/sync`.
3. **Admin Review**: Operational staff review portfolio, conduct interview, and record decision in Admin Panel (`/companions/applications`).
4. **Status Webhook**: Admin Backend notifies Companion Backend at `POST /api/v1/internal/application-status` with `APPROVED` or `REJECTED`.
5. **Activation**: Upon approval, the companion's profile is activated in search discovery and eligible for booking requests.

### 3.3 Financial Earnings & Atomic Payout Ledger

To prevent race conditions, double-withdrawals, and negative balances, the payout withdrawal routine in `earnings.service.ts` uses strict `Prisma.TransactionIsolationLevel.Serializable`:

```mermaid
sequenceDiagram
    autonumber
    actor Companion as Companion Client
    participant Service as EarningsService
    participant DB as PostgreSQL (Prisma $transaction)

    Companion->>Service: POST /earnings/payouts/request (Amount)
    Service->>DB: Begin Serializable Transaction
    Service->>DB: SELECT wallet FOR UPDATE (Check active balance)
    alt Balance < Amount requested
        DB-->>Service: Insufficient Funds
        Service-->>Companion: 400 Bad Request
    else Balance >= Amount requested
        Service->>DB: INSERT INTO PayoutRequest (status: COMPLETED)
        Service->>DB: UPDATE Wallet SET balance = balance - Amount
        Service->>DB: INSERT INTO TransactionRecord (debit, UTR)
        Service->>DB: Commit Transaction
        Service-->>Companion: 200 OK (Payout Processed, UTR Generated)
    end
```

---

## 4. Directory & Module Structure

```text
cobuddy-companion-backend/
├── prisma/
│   ├── schema.prisma              # Relational models, enums & foreign keys
│   └── seed.ts                    # Test companion seeds
├── src/
│   ├── common/
│   │   ├── decorators/            # @CurrentCompanion(), @Public()
│   │   ├── filters/               # Global HttpExceptionFilter
│   │   ├── guards/                # JwtAuthGuard, InternalServiceGuard
│   │   └── utils/                 # Password hashing & file validators
│   ├── config/
│   │   └── env.config.ts          # Zod-validated environment configuration
│   ├── modules/
│   │   ├── application/           # Onboarding, verification, admin sync
│   │   ├── auth/                  # Phone OTP & JWT token rotation
│   │   ├── chat/                  # Socket.IO gateway & message records
│   │   ├── customer-client/       # S2S client communicating with Customer backend
│   │   ├── earnings/              # Net earnings calculation & atomic payouts
│   │   ├── profile/               # Companion profile details, rates, bio
│   │   ├── requests/              # Inbound booking requests & counter-offers
│   │   ├── safety/                # Trusted contacts & emergency SOS
│   │   ├── sessions/              # In-person meeting timer & check-in OTP
│   │   └── system/                # Master data & system health
│   ├── prisma/                    # PrismaService lifecycle manager
│   ├── app.module.ts              # Root NestJS module
│   └── main.ts                    # Bootstrap entry point
├── uploads/                       # Local directory for KYC and profile photos
├── test/                          # Unit and contract tests
├── Dockerfile                     # Multi-stage production container build
├── package.json                   # Dependencies and scripts
└── tsconfig.json                  # TypeScript compiler settings
```

---

## 5. Complete API Reference

All routes are prefixed with `/api/v1`.

### 5.1 Authentication (`/auth`)
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/auth/request-otp` | Public | Dispatches 6-digit verification code |
| `POST` | `/auth/verify-otp` | Public | Validates OTP and returns JWT tokens |
| `POST` | `/auth/refresh` | Public | Exchanges refresh token for new access token |
| `POST` | `/auth/logout` | Authenticated | Revokes current session refresh token |

### 5.2 Application & KYC (`/application`)
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/application/submit` | Authenticated | Submits companion onboarding dossier |
| `GET` | `/application/status` | Authenticated | Fetches current review/interview status |
| `POST` | `/application/resubmit` | Authenticated | Resubmits updated KYC documents |

### 5.3 Requests & Bookings (`/requests`)
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/requests` | Authenticated | Lists inbound customer booking requests |
| `GET` | `/requests/:id` | Authenticated | Detailed view of a single request |
| `POST` | `/requests/:id/accept` | Authenticated | Accepts booking; notifies Customer backend |
| `POST` | `/requests/:id/decline`| Authenticated | Declines booking request |
| `POST` | `/requests/:id/counter`| Authenticated | Proposes counter-offer with revised parameters |

### 5.4 Live Sessions (`/sessions`)
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/sessions/:id/check-in` | Authenticated | Verifies meeting start OTP |
| `POST` | `/sessions/:id/complete` | Authenticated | Concludes session and releases earnings |
| `POST` | `/sessions/:id/incident` | Authenticated | Files live session incident report |

### 5.5 Earnings & Payouts (`/earnings`)
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/earnings/summary` | Authenticated | Aggregates daily, weekly, and total earnings |
| `GET` | `/earnings/payouts` | Authenticated | Lists historical withdrawal records |
| `POST` | `/earnings/payouts/request` | Authenticated | Requests atomic bank payout from wallet |

### 5.6 Internal S2S Endpoints (`/internal`)
*Protected by `X-Internal-Service-Key`.*
| Method | Endpoint | Source | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/internal/bookings/dispatch` | Customer | Receives new booking request from Customer |
| `POST` | `/internal/bookings/:id/payment-confirmed` | Customer | Notifies booking payment captured |
| `POST` | `/internal/application-status` | Admin | Receives Admin application approval/rejection |
| `POST` | `/internal/companions/:id/suspend` | Admin | Enforces companion account suspension |

---

## 6. Database Schema & Prisma Models

The database contains 24 relational tables managed via Prisma migrations:

* **`Companion`**: Primary companion account record (phone, name, bio, rates, `verificationStatus`, `accountStatus`).
* **`CompanionApplication`**: Onboarding submissions, ID documents, interview scores, rejection notes.
* **`CompanionBookingRequest`**: Inbound booking requests, counter-offer snapshots, state flags.
* **`CompanionSession`**: Active meeting sessions, check-in pins, completion timestamps.
* **`CompanionWallet` & `CompanionPayout`**: Double-entry ledger for session earnings and atomic bank withdrawals.
* **`CompanionReview`**: Customer reviews received with star ratings.
* **`CompanionSos`**: Emergency panic records with GPS telemetry.

---

## 7. Environment Configuration

Copy `.env.example` to `.env`:

```env
# Application
NODE_ENV=development
PORT=4001
API_PREFIX=/api/v1

# Database & Cache
DATABASE_URL=postgresql://companion_audit:local-audit-placeholder-not-a-secret-20261018@localhost:45431/cobuddy_companion_audit?schema=public
REDIS_HOST=localhost
REDIS_PORT=46371

# Security & Tokens
JWT_ACCESS_SECRET=local-companion-jwt-access-secret-32-chars
JWT_REFRESH_SECRET=local-companion-jwt-refresh-secret-32-chars
JWT_ACCESS_EXPIRATION=15m
JWT_REFRESH_EXPIRATION=7d

# S2S Cross-Service Secrets
INTERNAL_SERVICE_SECRET=local-audit-placeholder-not-a-secret-20261018
ADMIN_API_URL=http://localhost:4400
CUSTOMER_API_URL=http://localhost:4402
```

---

## 8. Local Development & Docker Setup

### Prerequisites
* Node.js 20.x or 22.x
* PostgreSQL 16
* Redis 7
* Docker & Docker Compose

### Local Native Run
```bash
# 1. Install dependencies
npm install

# 2. Run Prisma migrations
npx prisma migrate dev

# 3. Start development server
npm run start:dev
```
The server will start on `http://localhost:4001`. Swagger OpenAPI documentation is available at `http://localhost:4001/api/docs`.

### Docker Compose Run
```bash
docker compose up -d cobuddy-audit-performance-companion-backend-1
```

---

## 9. Testing & Code Quality

```bash
# Run unit tests
npm test

# Run tests with coverage
npm run test:cov

# Run linter
npm run lint
```
* **Current Status**: Latest PR `#20` merged & deployed to Azure (`99cf799`). `npm run build` exits `0`, `tsc --noEmit` exits `0`, and `session-pass-security.spec.ts` passes (`21 / 21` tests including S2S payment reconciliation).

---

## 10. Current Azure Deployment & Recent Fixes (December 2026)

* **Azure App Service**: `https://cobuddy-companion-api-avinash-huhdawdkgjhedsgy.indiasouthcentral-01.azurewebsites.net`
* **Hosted OTP Security Behavior**: `docker-entrypoint.sh` unconditionally enforces `NODE_ENV=production` and `OTP_TEST_BYPASS_ENABLED=false` (and unsets `OTP_TEST_ALLOWED_PHONES`) when `WEBSITE_SITE_NAME` is set. Configure valid MSG91 credentials on Azure for live SMS/widget OTP; otherwise `/api/v1/auth/companion/otp/send` returns `503 SERVICE_UNAVAILABLE`.
* **Authoritative Payment Reconciliation**: Before throwing `"Booking payment must be confirmed before starting this session."`, `SessionsService.assertBookingPaymentConfirmed` queries Customer Backend `GET /api/v1/internal/bookings/:id/payment-status` (authenticated with `X-Internal-Service-Key`). Paid/completed bookings reconcile locally to `'paid'` so Check-In proceeds cleanly; truly unpaid bookings remain blocked.
* **Performance Insights Query**: `GET /api/v1/companion/dashboard/performance` now forwards `?period=week|month` to `DashboardService.getPerformanceInsights`. *(Note: `views`, `delta`, `avgResponseTime`, and `profileClickThrough` are still derived heuristically rather than from dedicated analytics tables.)*

---

## 11. December 17, 2026 Update — DigiLocker, Upload Performance & FCM Push

* **Cashfree Secure ID / DigiLocker V2 KYC**: Added provider-backed DigiLocker initiation/status routes (`AADHAAR`, `PAN`, `DRIVING_LICENSE`), face-verification and 9-photo gallery limits without repeating Aadhaar KYC, and additive index migration `20261217190000_uploaded_files_companion_idx` (`CREATE INDEX IF NOT EXISTS "uploaded_files_companionId_idx"`).
* **Upload Validation & Streaming Fixes**:
  * Header validation reads only the first 16 bytes, normalizes Android `image/jpg`/`.jfif`/extensionless uploads, and rejects spoofed content.
  * `streamPrivateFile` and `streamPublicMedia` query metadata first (avoiding unnecessary `BYTEA` reads), add `ETag`/`304` caching, use async filesystem calls, and configure `pg.Pool` (`DB_POOL_MAX`, default `25`).
* **FCM Push Dispatch**: Wired `FcmService` into `NotificationsGateway.emitNotification()` with high-priority Android/APNs payloads across 7 notification channels, safe `data` stringification, and automatic stale token pruning. Set `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` on Azure to enable live closed-app delivery.
* **Verification**: `npm run build` exit `0`, Jest **36/36 suites (195/195 tests) PASS**.

---

## 12. December 20, 2026 Update — DB-Backed Media Storage, Sandbox KYC & Bank Progress (`c47c919`)

* **PostgreSQL `BYTEA` Media Storage (`333e0b9`)**: Incomplete Cloudinary credentials (blank `CLOUDINARY_API_SECRET`) now log a warning and fall back to persistent `uploaded_files.data` (`BYTEA`) storage matching Customer Backend (explicit placeholder strings remain rejected in production). Private KYC uploads (`kyc_identity`, `kyc_selfie`, `kyc_address`) also persist to owner-scoped PostgreSQL `BYTEA` storage (`private/...`, `Cache-Control: private, no-store`).
* **Sandbox KYC Isolation & Admin Sync**: Sandbox/demo government-ID checks never set `identitySubmittedAt` or approve live KYC; `submitGovernmentId` and `submitKyc` await Admin syncs and return sync status; `internal.service.ts` handles duplicate verification decisions idempotently.
* **Bank Onboarding Progression (`c47c919`)**: `progress-engine.service.ts` marks the `'bank'` onboarding step submitted once `maskedBankAccount` and `bankIfsc` exist, keeping `kyc.bankVerified` strictly `false` until real penny-drop or manual verification completes (`kyc-bank-security.spec.ts` unchanged).
* **Verification**: `uploads/` + `kyc/` + `internal.service.spec.ts` Jest **7/7 suites (45/45 PASS)**; Azure deploys `50614861999` (`333e0b9`) & `50616369875` (`c47c919`) succeeded.
* **Paired Apps**: [KoBuddy Companion v1.0.92](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.92) · [KoBuddy Customer v1.0.42](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.42) · [Org README](https://github.com/CoBuddyHQ/.github).

---

## 13. December 21, 2026 Update — Cashfree Bank Sync V2, Validation Audit & Security Specs

* **`CashfreeSecureIdService.verifyBankAccountSync()`**: Added `POST /bank-account/sync` support with strict input validation (`bank_account`, `ifsc`), sanitized HTTP error mapping (`ip_validation_failed` → `503`), and zero secret/account-number logging. Wired `KycService.verifyBank()` / `VerifyBankDto` with non-sensitive metadata persistence under `declarationConsents.bankVerification` and strict sandbox isolation (`sandbox.cashfree.com` never sets `bankVerified = true`).
* **Validation Audit & Consent Merge Fix (`src/common/utils/field-validation.util.ts`)**: Merged `saveDeclaration` into `declarationConsents` instead of overwriting `digilocker`/`govtIdSandbox`/`bankVerification`; added strict ISO DOB + 18+, PAN/GST state-code & PAN-in-GST match, Cashfree 6–40 alphanum bank account & IFSC, fixed UPI regex + 2-char mask, PIN code check, weak-PIN rejection on `setPin`, bcrypt `changePin`, SHA-256 push-token `deviceId`, `addressProofUploaded`/`bankVerified` progress fields, and `resubmitKyc` persistence + Admin sync.
* **Verification**: `tsc --noEmit` exit `0`, Jest **39/39 suites (215/215 tests) PASS**, `scripts/check-azure-ready.test.cjs` **4/4 PASS**. Live Cashfree sandbox BAV V2 re-test remains externally **BLOCKED** pending matching test credentials and dynamic IP whitelist approval. Pushing to `main` triggers [azure-container-webapp.yml](.github/workflows/azure-container-webapp.yml).
* **Dec 21 Sync Note**: Azure API deployed (`50673512985`, `/health` `200`, DB + Redis connected, `/otp/widget/verify` active); paired Companion app now forwards MSG91 `invisibleVerified` tokens to `/otp/widget/verify`.

---

## 14. December 21, 2026 (Batch 2) — Payout Double-Spend Fix, Reversal, DigiLocker Sync & Gallery Sort

* **Payout Safety (`earnings.service.ts`, `payments.service.ts`)**: Restricted `autoClearEligibleEarnings` to credit rows (`type: { not: 'payout_transfer' }`); added per-companion `pg_advisory_xact_lock` and immediate `status: 'approved'` balance reservation in `requestPayout`; mapped RazorpayX statuses safely to Prisma `PayoutStatus` enum; added idempotent `payout_transfer` reversal on `payout.failed`/`payout.reversed`.
* **KYC & Gallery Fixes (`kyc.service.ts`, `profile.service.ts`)**: Persisted missing `maskedBankAccount`/`bankIfsc`/`bankHolderName` on direct `verifyBank`; stopped sending empty `idDocumentUrl` string to Admin for DigiLocker cases; removed `take: 5` cap and added `orderBy: { sortOrder: 'asc' }` on public companion gallery queries.
* **Verification**: `tsc --noEmit` exit `0`; `kyc/` + `payments/` + `earnings/` + `profile/` Jest **8/8 suites (50/50 PASS)**. Azure deploy: `50679547859` (**success**). Published apps: [Companion v1.0.99](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.99) (run `50729446166` **success**) · [Customer v1.0.44](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.44).


---

## 15. December 21, 2026 (Batch 3) — Call Signal Dedup, Single-Emit & Expiry

* **Single-Emit & Pending Call Expiry (`notifications.gateway.ts`, `internal.service.ts`, `call-ice.util.ts`)**: Removed duplicate per-socket `call_signal`/`incoming_call` emit loop and redundant `sessionGateway` relay emit; added `expiresAt` (`+45s`) on `call_initiate`; and cleared pending calls on `call_missed`, `call_cancel`, and `call_expired`.
* **Verification**: `tsc --noEmit` exit `0`; `sessions/` + `internal/` + `notifications/` Jest **9/9 suites (49/49 tests) PASS**. Azure deploy: `50742977870` (**success**). Published APKs: [Companion v1.0.103](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.103) (run `50743017463` **success**, ARM64 `47.32 MB` / x86_64 `51.67 MB` / Universal `135.24 MB`) · [Customer v1.0.49](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.49) (run `50742995620` **success**, ARM64 `44.71 MB` / x86_64 `49.22 MB` / Universal `130.81 MB`).
* **External Infra Pending**: `TURN_URLS`/`TURN_USERNAME`/`TURN_CREDENTIAL` (cellular NAT traversal) and `google-services.json` (killed-app FCM call wake-up).

---

## 16. December 21, 2026 (Batch 4) — Session Revocation, Chat Receipts/Edit/Unsend, Video Signals & Perf

* **Schema (`prisma/migrations/20261221123000_sessions_and_perf_indexes`)**: Added `Companion.tokenVersion`, `RefreshToken.{sid,deviceName,revokedAt,lastActiveAt}`, and hot composite indexes (applied via `docker-entrypoint.sh` `prisma migrate deploy` on Azure container startup).
* **Multi-Device Session Logout (`auth.service.ts`, `jwt.strategy.ts`, `ws-jwt.guard.ts`, `account.service.ts`, `notifications.gateway.ts`)**: Bound JWTs to `sid`+`tv` (`JWT_EXPIRES_IN` default shortened `30d` → `15m`), added `POST /auth/companion/logout-all`, `GET /companion/account/sessions`, `DELETE /companion/account/sessions/:id` (`'others'`), Redis `session_revoked` pub/sub disconnect, and Redis-adapter room `companion_${companionId}` emits.
* **Chat Receipts, Edit, Unsend & Media (`sessions.service.ts`, `internal.service.ts`, `dashboard.service.ts`)**: Added `CHAT_DELIVERED`, `CHAT_READ`, `CHAT_EDIT`, `CHAT_DELETE`, `POST /internal/chat/event`, `callType` video signaling, `profileStatus: { in: ['approved', 'published'] }` lookup fix, Prisma `aggregate({ _sum })` earnings dashboard queries, 60s `announcementsCache`, and `365d immutable` static upload caching.
* **Verification**: `tsc --noEmit` exit `0`; full Jest **39/39 suites (215/215 tests) PASS**. Azure deploy: `50751186666` (**success**, `2270c46`, `/health/ready` `200` DB+Redis connected). Published APKs: [Companion v1.0.104](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.104) (run `50750786933` **success**, ARM64 `47.36 MB` / x86_64 `51.71 MB` / Universal `135.29 MB`) · [Customer v1.0.50](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.50) (run `50750774625` **success**, ARM64 `44.74 MB` / x86_64 `49.25 MB` / Universal `130.84 MB`).

---

## 17. December 21, 2026 (Batch 4.1) — Video Call Signaling Removed (Voice-Only)

* **Audio-Only Signaling (`sessions.controller.ts`, `sessions.service.ts`, `internal.service.ts`)**: Removed `call_video_toggle`, `call_upgrade_request`, `call_upgrade_accept`, `call_upgrade_decline`, and `callType`.
* **Deploy & APKs**: Azure deploy `50755142639` (**success**, `2cb820c`, `/health/ready` `200`). Published: [Companion v1.0.105](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.105) (run `50755164094`, ARM64 `47.35 MB` / x86_64 `51.70 MB` / Universal `135.27 MB`) · [Customer v1.0.51](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.51) (run `50755154072`, ARM64 `44.73 MB` / x86_64 `49.23 MB` / Universal `130.83 MB`).

---

## 18. December 24, 2026 (Batch 5) — Cashfree UPI VPA Verify, RazorpayX Payout Isolation & Audit Fixes

* **Deployed**: Commits `a9eaf0c` + `a47527e` (`axios@1.23.0`, `mysql2@3.27.0` audit overrides), Azure deploy `51620858805` (**success**). Published APKs: [Companion v1.0.106](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.106) (run `51619672184`, ARM64 `47.36 MB` / x86_64 `51.70 MB` / Universal `135.28 MB`) · [Customer v1.0.52](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.52) (run `51619659265`, ARM64 `44.72 MB` / x86_64 `49.23 MB` / Universal `130.83 MB`).
* **Cashfree Secure ID UPI VPA Verify (`cashfree-secure-id.service.ts`, `kyc.controller.ts`, `kyc.service.ts`)**: Added `POST /companion/kyc/upi/verify` calling `/upi/penny-drop` with explicit consent, masking raw VPA/linked bank numbers, and strict sandbox isolation (`sandboxVerified` never promotes live `upiVerified`).
* **Isolated RazorpayX Payouts (`src/config/payments.ts`, `payments.service.ts`, `earnings.service.ts`)**: Strict `PAYOUT_MODE` (`test` | `live` | `disabled`) reading `RAZORPAYX_*` separately from PG keys, `RAZORPAYX_UPI_PAYOUTS_ENABLED` eligibility gate, `X-Payout-Idempotency`, `RAZORPAYX_WEBHOOK_SECRET` verification, `GET /companion/earnings/payout/config`, and `POST /companion/earnings/payout/:payoutId/approve-test` (forbidden in production/live).
* **Verification**: Payment/KYC Jest **3/3 suites (25/25 tests) PASS**, CI build + `npm audit --omit=dev --audit-level=high` **PASS**.

---

## 19. December 25, 2026 (Batch 6 Deployed) — Maps Privacy/Routing, Liveness, Extension Sync & KYC Summary

* **Deployed**: Merge `558fb6c`, Azure deploy `51645418643` (**success**, `/health` HTTP `200`). Published APKs: [Companion v1.0.107](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.107) (run `51645487797`, ARM64 `47.42 MB` / x86_64 `51.76 MB` / Universal `135.34 MB`) · [Customer v1.0.53](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.53) (run `51645620786`, ARM64 `45.29 MB` / x86_64 `49.80 MB` / Universal `131.40 MB`).

### Maps Proxy, Privacy Fix & Throttled Live Location

* **Discovery Privacy Fix (`internal.service.ts`)**: Removed exact `serviceCenter.{latitude,longitude}` leak from public/discovery payloads (`serviceCenter: null`, returning only `serviceAreaLabel` + `distanceKm`).
* **Maps Proxy (`src/modules/maps/`)**: Added `/api/v1/companion/maps/*` mirror (Places New, Geocoding v4, Routes v2, caching, daily demo quota guard, prod demo block).
* **Live GPS Security & Sync (`session.gateway.ts`, `sessions.service.ts`, `safety.service.ts`)**: Enforced accuracy (`0–5000m`), consent revocation stop, monotonic timestamps, **2s per-session throttle**, best-effort S2S relay to Customer booking room (zero Google calls per GPS tick), and Admin S2S sync on `resolveSOS()`.
* **Verification**: Jest **4/4 suites (12/12 tests) PASS**, `nest build` **exit 0**. Released to `main` (Batch 6).


---

## 20. December 25, 2026 (Batch 7 Deployed) — Cashfree Face Liveness Adapter & Strict Sandbox Isolation

* **Deployed**: Commit `bdff811`, Azure deploy `51656980860` (**success**, `/health` HTTP `200`). Published APKs: [Companion v1.0.115](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.115) (run `51660167360`, ARM64 `58.00 MB` / x86_64 `63.27 MB` / Universal `165.64 MB`) · [Customer v1.0.54](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.54) (run `51656994577`, ARM64 `56.39 MB` / x86_64 `61.82 MB` / Universal `162.29 MB`).
* **Cashfree Face Liveness (`face-verification.service.ts`, `liveness-session.service.ts`, `face-verification.spec.ts`)**: Added `POST /face-liveness` fallback behind existing `CASHFREE_SECURE_ID_*` credentials when `FACE_MATCH_SERVICE_URL` is unset, safe HTTPS/local image loader with `basename()` traversal guards, spoof/multiple-face/no-face rejection (`retry_required`), and strict sandbox isolation (`isSandbox: true` stays `manual_review`, never approves production KYC).

---

## 21. December 24, 2026 (Released) — Server-Bound Active Liveness Nonce, Consent & Verified-ID Age Check

* **Liveness Sessions (`src/modules/kyc/liveness-session.service.ts`, `kyc.controller.ts`, `kyc.service.ts`, `dto/kyc.dto.ts`)**: Added `POST /companion/kyc/liveness/session` and `POST /companion/kyc/liveness/verify` binding each single front-camera selfie attempt to explicit consent, CSPRNG single-use nonce, 5-min expiry, authenticated companion ID, randomized challenge sequence, `FaceVerificationService`, strict sandbox isolation (`sandboxResultOnly`), and 18+ age eligibility strictly from verified ID/profile DOB.
* **Verification**: Jest **7/7 KYC suites (46/46 tests) PASS**; `nest build` exit `0`; secret scan **0 hits**. Released to `main` (Batch 6).

### Authoritative Session Extension Lifecycle & Cross-App Timer Sync

- **Root Cause Fixed (Released Dec 25, 2026)**: Removed direct unverified `extendSession` bypasses and immediate local timer increments on both mobile apps. Fixed Customer `sessionClock.ts` double-counting `extensionMinutes` when `endsAt` is present.
- **Approval + Payment-Gated Flow**: Customer requests quote (`POST /sessions/:id/extensions/quote`) → creates `PENDING` extension (`POST /sessions/:id/extensions`, timer unchanged) → Companion receives real-time `session:extension_requested` modal/notification with **Accept / Decline** + expiry countdown → Customer pays via verified **Razorpay Checkout** (`EXT:<extId>`) or isolated **CoBuddy Credits** bucket → Only upon verified settlement does one authoritative server `endsAt` timestamp update and broadcast (`session:updated` + `serverTime`) to Customer, Companion, and Admin (`EXTENDED` with updated `endTime`, `durationMins`, and amounts).
- **Clock-Skew Sync & Recovery**: Both apps compute remaining time from `endsAt` + `serverTime` offset, recover open requests on `AppState` resume/reconnect/polling, and auto-expire open requests when a session ends or cancels.

### Global 3-Mode Theme & Companion Identity Status

- **Appearance (Light / Dark / System Default)**: Both Customer and Companion apps now persist a 3-mode theme preference (`light`, `dark`, `system`) across restarts and account sessions, reacting immediately to OS theme changes via `Appearance.addChangeListener`. Replaced hardcoded dark-only colors in `GitHubUpdatePrompt`, `LiveBookingMapCard` (plus dark/light CartoDB tiles), and Companion `ActiveSessionScreen`. Added optional `CoBuddySystemUi` Android system-bar sync (takes effect on rebuilt APKs).
- **Companion Identity & KYC Status Screen**: `Profile > More > Identity Verification (KYC)` now opens a read-only `IdentityVerificationStatusScreen` backed by `kycSummary` in `GET /companion/kyc/status` — showing separate statuses for Aadhaar/Govt ID, Selfie/Liveness, PAN, Bank payout, and UPI payout, masked details only, sandbox/demo badge, rejection reason + resubmit, remaining steps, and retry on network errors (never auto-restarts KYC when verified).


---

## 22. December 25, 2026 (Batches 8–12) — Bank Security, 30-Min Presence, Session Guards & Private Selfie Liveness

* **Releases**: [Companion v1.0.119](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.119) (`c31a327`, run `51734191096` **success**, ARM64 `58.02 MB` / x86_64 `63.29 MB` / Universal `165.65 MB`) · [Customer v1.0.57](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.57) (`bbdc1be`, run `51734181268` **success**, ARM64 `56.39 MB` / x86_64 `61.82 MB` / Universal `162.29 MB`).
* **Azure Deploys**: Companion BE `82d574f` (`51736797018`, **success**), Customer BE `4fa559b` (`51734873387`, **success**), Admin `8ef4522` (`51734161851` deploy + `51734161808` Verify **success**).
* **Changes**: 30-minute race-free Companion presence + `expireStalePresences` cron + Admin/Customer presence sync (`id: companionId`), strict positive bank name-match allowlist + SHA-256 account binding + bank reset on edit + mandatory Admin approval gate before live payouts, typed availability/draft/emergency DTOs, extension expiry cron, check-in 30-min window & cancel guard, consent-required live location with per-role ping tracking, fail-closed prod JWT secret checks, and `FaceVerificationService` PostgreSQL `BYTEA` loading for private `/api/v1/companion/uploads/files/<uuid>` selfies.


---

## 23. December 25, 2026 (Batches 13–14) — Cross-Repo Sync (v1.0.58 / v1.0.120)

* **Paired Releases**: [Companion v1.0.120](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.120) (`a3c087a`, run `51738993969` **success**, CI `51738993889` **success**, ARM64 `58.02 MB` / x86_64 `63.29 MB` / Universal `165.65 MB`) · [Customer v1.0.58](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.58) (`f644f1b`, run `51738982281` **success**, ARM64 `56.41 MB` / x86_64 `61.83 MB` / Universal `162.31 MB`).
* **Changes**: 4-tier capability-based front-camera fallback (CameraX 3-stream → 2-stream → Single YUV `ImageAnalysis` + live mirrored `ImageView` → Direct Camera2 single `ImageReader`), splash light/dark status bar `styles.xml`, welcome/login footer contrast fixes, `401` Sign In redirect.


---

## 24. December 25, 2026 (Batch 15) — Keyed HMAC Bank Binding & v1.0.59 / v1.0.121

* **Deployed**: `47ad05f` (run `51742494564` **success**, `/health` HTTP `200`). Upgraded bank binding hash from plain SHA-256 to keyed HMAC-SHA256 (`BANK_BINDING_SECRET`/`JWT_SECRET`, fail-closed in prod), validated saved destination (`last4` + `IFSC`), added atomic `updateMany` CAS guard, and enforced binding + `boundFundAccountId` match at payout time.
* **Paired Releases**: [Companion v1.0.121](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.121) (`9f09a63`, run `51742608401` **success**, ARM64 `58.02 MB` / x86_64 `63.29 MB` / Universal `165.65 MB`) · [Customer v1.0.59](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.59) (`f2a940d`, run `51742599237` **success**, ARM64 `56.41 MB` / x86_64 `61.83 MB` / Universal `162.31 MB`).

---

## 25. December 25, 2026 (Batch 16) — Profile Change Review Workflow & v1.0.64 / v1.0.124

* **Deployed**: `121d7bc` (run `51755412514` **success**, live `/health` `200`, `GET /api/v1/companion/profile/change-requests` & `POST /api/v1/internal/profile-change-requests/test/decision` verified `401`). Added `ProfileChangeRequest` (`profile_change_requests`), `POST/GET /companion/profile/change-requests`, and `POST /internal/profile-change-requests/:id/decision`.
* **Paired Releases**: [Companion v1.0.124](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.124) (`51755439835`, ARM64 `58.02 MB` / x86_64 `63.29 MB` / Universal `165.66 MB`) · [Customer v1.0.64](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.64) (`51755430993`, ARM64 `56.43 MB` / x86_64 `61.85 MB` / Universal `162.33 MB`).

---

## 26. December 25, 2026 (Batch 17) — Free Razorpay IFSC Lookup, Fail-Closed Bank Verification & MSG91 Env Fix

* **Updated (`2b13a2b`, deploy `51763215719`)**: Added `IfscLookupService` (`https://ifsc.razorpay.com/{IFSC}`, 24h capped cache) + `GET /api/v1/companion/kyc/ifsc/:ifsc` and integrated into `saveBank()` (existence-only — never sets `bankVerified=true`). Removed fake `local_sandbox` `sandbox_verified` paths from `saveBank()` and `verifyBank()` so unconfigured Cashfree fails closed. Aligned MSG91 sender env names (`MSG91_AUTH_KEY`/`MSG91_AUTHKEY` & `MSG91_OTP_TEMPLATE_ID`/`MSG91_TEMPLATE_ID`).
* **Tests**: `47/47` suites (`261/261` tests) **PASS**, `tsc=0`, `nest build=0`.
* **Paired Releases**: [Companion v1.0.125](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.125) (`51760615699`, ARM64 `58.03 MB` / x86_64 `63.29 MB` / Universal `165.66 MB`) · [Customer v1.0.65](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.65) (`51760605682`, ARM64 `56.59 MB` / x86_64 `62.01 MB` / Universal `162.49 MB`).

---

## 27. December 25, 2026 (Batch 18) — Hardened Isolated QA Guards & Cashfree Sandbox Real-Data Block

* **Updated (`99c1a93` deploy `51766199703` success, `42dbf95`)**: Hardened `qa-fixture.util.ts` (zero live `companionKYC` / `bankVerified` writes, zero shared Azure exposure). Added explicit dummy-account & dummy-VPA allowlists in `CashfreeSecureIdService` so real bank details/VPAs are blocked before any outbound call in sandbox mode.
* **Tests**: `49/49` suites (`270/270` tests **PASS**), `tsc=0`, `nest build=0`. Local Cashfree Sandbox dummy BAV `HTTP 200 VALID` (IP `152.58.25.22`); Azure Companion still lacks `CASHFREE_SECURE_ID_BASE_URL`/`CLIENT_ID`/`CLIENT_SECRET` & has 31 possible outbound IPs vs Cashfree max 25.
* **Paired Releases**: [Companion v1.0.127](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.127) (ARM64 `58.03 MB` / x86_64 `63.30 MB` / Universal `165.66 MB`) · [Customer v1.0.67](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.67) (ARM64 `56.59 MB` / x86_64 `62.01 MB` / Universal `162.49 MB`).
