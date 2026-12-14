# ARQON CHAT API

Production-ready REST API backend built with **Node.js**, **TypeScript**, **Express.js**, and the official **Google GenAI SDK** (`@google/genai`) connected to **Gemini Flash Lite** (`gemini-3.5-flash-lite`).

- **API Name:** `ARQON CHAT API`
- **Provider:** `ARQON`
- **Version:** `1.0.0`
- **Base Path:** `/api/v1`

---

## Project Structure

```text
.
├── arqon-core.ts    # Runtime-neutral ARQON core (auth, validation, rate limit, security headers, Gemini SDK)
├── server.ts        # Node.js + Express.js REST API server (local dev & Google Cloud Run)
├── worker.ts        # Cloudflare Workers Fetch entrypoint sharing arqon-core
├── wrangler.jsonc   # Cloudflare Workers configuration (main: worker.ts, no static assets)
├── test.ts          # Local automated test script for Express & Worker handlers
├── package.json     # Dependencies and npm scripts (dev, build, start, cf:dev, cf:build, cf:deploy, lint, test)
├── .env.example     # Environment variable template (no real secrets)
├── Dockerfile       # Multi-stage production container for Google Cloud Run
├── .dockerignore    # Container build exclusions
└── README.md        # Installation, configuration, deployment, and testing guide
```

---

## 1. Installation

Requires **Node.js >= 22**.

```bash
npm install
```

---

## 2. Configure Secrets & Environment Variables

Copy `.env.example` to `.env` for local development (never commit `.env`):

```bash
cp .env.example .env
```

Set your environment variables:

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | Yes | — | Server-side Google Gemini API key. Never expose to clients. |
| `ARQON_API_KEY` | Optional | — | When set, protects `POST /api/v1/chat` via `Authorization: Bearer <key>` or `X-API-Key`. |
| `ARQON_AUTH_REQUIRED` | Optional | `false` | When `true`, `POST /api/v1/chat` fails closed (`503`) if `ARQON_API_KEY` is unset. |
| `PORT` | Optional | `3000` | Listening port (`8080` in `Dockerfile` / injected automatically by Cloud Run). |
| `NODE_ENV` | Optional | `development` | Set to `production` in deployed environments. |
| `REQUEST_SIZE_LIMIT` | Optional | `32kb` | Maximum JSON request payload size. |
| `MAX_MESSAGE_LENGTH` | Optional | `16000` | Maximum character length for `message` in `/api/v1/chat`. |
| `RATE_LIMIT_WINDOW_MS` | Optional | `60000` | Rate limit window in milliseconds for `/api/v1/chat`. |
| `RATE_LIMIT_MAX_REQUESTS` | Optional | `60` | Max requests per IP per window on `/api/v1/chat`. |
| `GEMINI_TIMEOUT_MS` | Optional | `30000` | Upstream Gemini request timeout in milliseconds. |
| `CORS_ORIGINS` | Optional | `""` | Comma-separated origin allowlist for browser clients (empty = disabled). |

---

## 3. Run Locally

### Development Mode (with `tsx`)

```bash
npm run dev
```

### Production Build & Run

```bash
npm run build
npm run start:prod
```

Or run directly with Node 22 native TypeScript execution:

```bash
npm start
```

### Type Check

```bash
npm run lint
```

### Automated Local Test Script

Run the local end-to-end test suite (tests `GET /`, `GET /api/v1/health`, `POST /api/v1/chat`, API key auth, input validation, payload size limits, and 404 handling on an isolated localhost port—no paid services or billing required):

```bash
npm test
```

---

## 4. Deploy to Cloudflare Workers

The repository includes `worker.ts` (Web Fetch entrypoint sharing `arqon-core.ts`) and `wrangler.jsonc` configured specifically as an API Worker without static-asset bundling.

### Step 1: Build & Validate the Worker Bundle

```bash
npm run cf:build
```

*(Runs `wrangler deploy --dry-run --outdir dist-worker`.)*

### Step 2: Configure Required Cloudflare Secrets

Never put secrets inside `wrangler.jsonc`. Set them server-side with Wrangler:

```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put ARQON_API_KEY
```

*(Optionally set `ARQON_AUTH_REQUIRED` to `"true"` in `wrangler.jsonc` `vars` or via `wrangler secret put` to fail closed if `ARQON_API_KEY` is removed.)*

### Step 3: Test Locally in the Cloudflare Workers Runtime

Create a gitignored `.dev.vars` file for local `wrangler dev` testing:

```env
GEMINI_API_KEY=your_gemini_api_key
ARQON_API_KEY=your_local_arqon_api_key
```

Start the local Worker:

```bash
npm run cf:dev
```

Wrangler serves the Worker locally at `http://127.0.0.1:8787`.

### Step 4: Deploy to Cloudflare Workers

```bash
npm run cf:deploy
```

*(Or `npx wrangler deploy`. In Cloudflare Workers Builds Git integration, set **Build command** to `npm run cf:build` or leave empty, and **Deploy command** to `npx wrangler deploy`—do not configure a Vite build or static assets directory.)*

---

## 5. Deploy to Google Cloud Run

The repository includes a production multi-stage `Dockerfile` and respects the `PORT` environment variable and `SIGTERM` graceful shutdown.

### Step 1: Store Secrets in Google Cloud Secret Manager

```bash
printf '%s' "YOUR_GEMINI_API_KEY" | gcloud secrets create GEMINI_API_KEY --data-file=-
printf '%s' "YOUR_ARQON_API_KEY" | gcloud secrets create ARQON_API_KEY --data-file=-
```

### Step 2: Deploy from Source to Cloud Run

```bash
gcloud run deploy arqon-chat-api \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --set-env-vars "NODE_ENV=production,ARQON_AUTH_REQUIRED=true" \
  --set-secrets "GEMINI_API_KEY=GEMINI_API_KEY:latest,ARQON_API_KEY=ARQON_API_KEY:latest"
```

> Replace `us-central1` with your preferred region. If you want `POST /api/v1/chat` open without `ARQON_API_KEY`, omit `ARQON_AUTH_REQUIRED=true` and the `ARQON_API_KEY` secret.

---

## 6. API Endpoints & JSON Testing Examples

Run `npm run dev` in one terminal, then test against your local server (no public deployment required for local testing):

```bash
BASE_URL="http://localhost:3000"
```

### Endpoint 1: `GET /` — API Root

```bash
curl -sS "$BASE_URL/"
```

**Expected `200 OK` Response:**

```json
{
  "name": "ARQON CHAT API",
  "version": "1.0.0",
  "status": "online"
}
```

---

### Endpoint 2: `GET /api/v1/health` — Health Check

```bash
curl -sS "$BASE_URL/api/v1/health"
```

**Expected `200 OK` Response:**

```json
{
  "status": "healthy",
  "service": "ARQON CHAT API",
  "version": "1.0.0",
  "timestamp": "2026-12-13T12:00:00.000Z",
  "uptimeSeconds": 14.82,
  "checks": {
    "geminiConfigured": true,
    "authEnabled": false
  }
}
```

---

### Endpoint 3: `POST /api/v1/chat` — Chat with ARQON (Gemini Flash)

#### Request without `ARQON_API_KEY` (when auth is disabled)

```bash
curl -sS -X POST "$BASE_URL/api/v1/chat" \
  -H "Content-Type: application/json" \
  -d '{
    "message": "Hello ARQON"
  }'
```

#### Request with `ARQON_API_KEY` (when auth is enabled)

Using `Authorization: Bearer`:

```bash
curl -sS -X POST "$BASE_URL/api/v1/chat" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_ARQON_API_KEY" \
  -d '{
    "message": "Hello ARQON"
  }'
```

Or using `X-API-Key`:

```bash
curl -sS -X POST "$BASE_URL/api/v1/chat" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_ARQON_API_KEY" \
  -d '{
    "message": "Summarize REST API best practices in two sentences."
  }'
```

**Expected `200 OK` Response:**

```json
{
  "success": true,
  "provider": "ARQON",
  "reply": "Hello! How can I help you today?"
}
```

---

### Negative & Security Test Examples

#### 1. Missing or Empty `message` (`400 Bad Request`)

```bash
curl -i -sS -X POST "$BASE_URL/api/v1/chat" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_ARQON_API_KEY" \
  -d '{
    "message": "   "
  }'
```

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Field \"message\" must not be empty.",
    "requestId": "..."
  }
}
```

#### 2. Unexpected Fields (`400 Bad Request`)

```bash
curl -i -sS -X POST "$BASE_URL/api/v1/chat" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_ARQON_API_KEY" \
  -d '{
    "message": "Hello",
    "extra": "not-allowed"
  }'
```

#### 3. Missing API Key when `ARQON_API_KEY` is configured (`401 Unauthorized`)

```bash
curl -i -sS -X POST "$BASE_URL/api/v1/chat" \
  -H "Content-Type: application/json" \
  -d '{
    "message": "Hello ARQON"
  }'
```

#### 4. Invalid API Key (`403 Forbidden`)

```bash
curl -i -sS -X POST "$BASE_URL/api/v1/chat" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer wrong-key" \
  -d '{
    "message": "Hello ARQON"
  }'
```

#### 5. Oversized Payload (`413 Payload Too Large`)

```bash
python3 -c 'import json; print(json.dumps({"message": "a" * 40000}))' | \
  curl -i -sS -X POST "$BASE_URL/api/v1/chat" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer YOUR_ARQON_API_KEY" \
    --data-binary @-
```
