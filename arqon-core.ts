import { GoogleGenAI } from "@google/genai";

// ============================================================================
// Constants & Shared Types (Runtime-Neutral: Node.js + Cloudflare Workers)
// ============================================================================

export const API_NAME = "ARQON CHAT API";
export const API_PROVIDER = "ARQON";
export const API_VERSION = "1.0.0";
export const API_BASE_PATH = "/api/v1";
export const GEMINI_MODEL = "gemini-3.5-flash-lite";

export const ARQON_SYSTEM_INSTRUCTION =
  "You are ARQON, a helpful, accurate, and concise AI assistant.";

export interface ArqonEnv {
  GEMINI_API_KEY?: string;
  ARQON_API_KEY?: string;
  ARQON_AUTH_REQUIRED?: string;
  PORT?: string;
  NODE_ENV?: string;
  REQUEST_SIZE_LIMIT?: string;
  MAX_MESSAGE_LENGTH?: string;
  RATE_LIMIT_WINDOW_MS?: string;
  RATE_LIMIT_MAX_REQUESTS?: string;
  GEMINI_TIMEOUT_MS?: string;
  CORS_ORIGINS?: string;
}

export interface ArqonConfig {
  port: number;
  nodeEnv: string;
  requestSizeLimit: string;
  requestSizeBytes: number;
  maxMessageLength: number;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
  geminiTimeoutMs: number;
  authRequired: boolean;
  corsOrigins: string[];
}

export interface ApiErrorShape {
  success: false;
  error: {
    code: string;
    message: string;
    requestId?: string;
  };
}

export class HttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function parsePositiveInt(
  value: string | undefined,
  fallback: number
): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseByteLimit(
  value: string | undefined,
  fallbackBytes = 32 * 1024
): number {
  if (!value) {
    return fallbackBytes;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb)?$/i.exec(value.trim());
  if (!match) {
    return fallbackBytes;
  }
  const num = Number.parseFloat(match[1]);
  const unit = (match[2] || "b").toLowerCase();
  const multiplier =
    unit === "mb" ? 1024 * 1024 : unit === "kb" ? 1024 : 1;
  const bytes = Math.floor(num * multiplier);
  return Number.isFinite(bytes) && bytes > 0 ? bytes : fallbackBytes;
}

export function resolveArqonConfig(env: ArqonEnv): ArqonConfig {
  const requestSizeLimit = env.REQUEST_SIZE_LIMIT?.trim() || "32kb";
  return {
    port: parsePositiveInt(env.PORT, 3000),
    nodeEnv: env.NODE_ENV?.trim() || "development",
    requestSizeLimit,
    requestSizeBytes: parseByteLimit(requestSizeLimit, 32 * 1024),
    maxMessageLength: parsePositiveInt(env.MAX_MESSAGE_LENGTH, 16000),
    rateLimitWindowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, 60000),
    rateLimitMaxRequests: parsePositiveInt(env.RATE_LIMIT_MAX_REQUESTS, 60),
    geminiTimeoutMs: parsePositiveInt(env.GEMINI_TIMEOUT_MS, 30000),
    authRequired:
      (env.ARQON_AUTH_REQUIRED || "").trim().toLowerCase() === "true",
    corsOrigins: (env.CORS_ORIGINS || "")
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
  };
}

// ============================================================================
// Web-Standard Crypto, Auth & Error Sanitization
// ============================================================================

const textEncoder = new TextEncoder();

export async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(value)
  );
  return new Uint8Array(digest);
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = await sha256Bytes(value);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function constantTimeMatch(
  provided: string,
  expected: string
): Promise<boolean> {
  const [providedHash, expectedHash] = await Promise.all([
    sha256Bytes(provided),
    sha256Bytes(expected),
  ]);
  if (providedHash.length !== expectedHash.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < providedHash.length; i += 1) {
    diff |= providedHash[i] ^ expectedHash[i];
  }
  return diff === 0;
}

export function resolveRequestId(incomingHeader?: string | null): string {
  if (incomingHeader && /^[a-zA-Z0-9_-]{1,64}$/.test(incomingHeader)) {
    return incomingHeader;
  }
  return globalThis.crypto.randomUUID();
}

export function sanitizeErrorMessage(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : String(raw);
  return text
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, "[REDACTED_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]");
}

export function extractApiKeyFromHeaders(
  authorizationHeader?: string | null,
  xApiKeyHeader?: string | null
): string | null {
  if (authorizationHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  if (xApiKeyHeader && xApiKeyHeader.trim().length > 0) {
    return xApiKeyHeader.trim();
  }
  return null;
}

export async function verifyArqonAuth(
  env: ArqonEnv,
  config: ArqonConfig,
  authorizationHeader?: string | null,
  xApiKeyHeader?: string | null
): Promise<void> {
  const configuredApiKey = env.ARQON_API_KEY?.trim() || "";

  if (!configuredApiKey) {
    if (config.authRequired) {
      throw new HttpError(
        503,
        "AUTH_NOT_CONFIGURED",
        "API authentication is required but not configured on the server."
      );
    }
    return;
  }

  const providedKey = extractApiKeyFromHeaders(
    authorizationHeader,
    xApiKeyHeader
  );
  if (!providedKey) {
    throw new HttpError(
      401,
      "UNAUTHORIZED",
      "Missing API key. Supply Authorization: Bearer <key> or X-API-Key header."
    );
  }

  const matches = await constantTimeMatch(providedKey, configuredApiKey);
  if (!matches) {
    throw new HttpError(403, "FORBIDDEN", "Invalid API key.");
  }
}

// ============================================================================
// Validation, Rate Limiting & Security Headers
// ============================================================================

export function validateChatBody(
  body: unknown,
  maxMessageLength: number
): { message: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(
      400,
      "INVALID_REQUEST_BODY",
      "Request body must be a valid JSON object."
    );
  }

  const record = body as Record<string, unknown>;
  const unexpectedKeys = Object.keys(record).filter((k) => k !== "message");
  if (unexpectedKeys.length > 0) {
    throw new HttpError(
      400,
      "VALIDATION_ERROR",
      `Unsupported field(s): ${unexpectedKeys.join(", ")}. Only "message" is accepted.`
    );
  }

  if (typeof record.message !== "string") {
    throw new HttpError(
      400,
      "VALIDATION_ERROR",
      'Field "message" is required and must be a string.'
    );
  }

  if (record.message.includes("\0")) {
    throw new HttpError(
      400,
      "VALIDATION_ERROR",
      'Field "message" contains invalid null characters.'
    );
  }

  const trimmed = record.message.trim();
  if (trimmed.length === 0) {
    throw new HttpError(
      400,
      "VALIDATION_ERROR",
      'Field "message" must not be empty.'
    );
  }

  if (trimmed.length > maxMessageLength) {
    throw new HttpError(
      400,
      "VALIDATION_ERROR",
      `Field "message" exceeds maximum allowed length of ${maxMessageLength} characters.`
    );
  }

  return { message: trimmed };
}

export interface RateLimitBucket {
  count: number;
  resetAt: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

export class InMemoryRateLimiter {
  private readonly store = new Map<string, RateLimitBucket>();

  public check(
    clientKey: string,
    windowMs: number,
    maxRequests: number
  ): RateLimitDecision {
    const now = Date.now();

    if (this.store.size > 5000) {
      for (const [entryKey, bucket] of this.store.entries()) {
        if (bucket.resetAt <= now) {
          this.store.delete(entryKey);
        }
      }
    }

    let bucket = this.store.get(clientKey);
    if (!bucket || bucket.resetAt <= now) {
      bucket = {
        count: 0,
        resetAt: now + windowMs,
      };
      this.store.set(clientKey, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, maxRequests - bucket.count);
    const resetSeconds = Math.max(0, Math.ceil((bucket.resetAt - now) / 1000));

    return {
      allowed: bucket.count <= maxRequests,
      limit: maxRequests,
      remaining,
      resetSeconds,
    };
  }
}

export function buildSecurityHeaders(
  pathname: string,
  nodeEnv: string,
  requestId: string,
  originHeader: string | null | undefined,
  corsOrigins: string[]
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Request-Id": requestId,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-DNS-Prefetch-Control": "off",
    "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
  };

  if (pathname.startsWith("/api/")) {
    headers["Cache-Control"] = "no-store";
  }

  if (nodeEnv === "production") {
    headers["Strict-Transport-Security"] =
      "max-age=31536000; includeSubDomains";
  }

  if (originHeader && corsOrigins.includes(originHeader)) {
    headers["Access-Control-Allow-Origin"] = originHeader;
    headers["Vary"] = "Origin";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] =
      "Content-Type, Authorization, X-API-Key, X-Request-Id";
    headers["Access-Control-Max-Age"] = "600";
  }

  return headers;
}

// ============================================================================
// Route Payload Builders
// ============================================================================

export function buildRootPayload() {
  return {
    name: API_NAME,
    version: API_VERSION,
    status: "online",
  };
}

export function buildHealthPayload(env: ArqonEnv, uptimeSeconds: number) {
  const geminiConfigured = Boolean(env.GEMINI_API_KEY?.trim());
  const authEnabled = Boolean(env.ARQON_API_KEY?.trim());

  return {
    status: geminiConfigured ? "healthy" : "degraded",
    service: API_NAME,
    version: API_VERSION,
    timestamp: new Date().toISOString(),
    uptimeSeconds: Number(uptimeSeconds.toFixed(2)),
    checks: {
      geminiConfigured,
      authEnabled,
    },
  };
}

// ============================================================================
// Gemini SDK Client (Server-Side Only, Runtime-Neutral)
// ============================================================================

let cachedAiClient: GoogleGenAI | null = null;
let cachedKeyDigest: string | null = null;

async function getGeminiClient(env: ArqonEnv): Promise<GoogleGenAI | null> {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return null;
  }

  const keyDigest = await sha256Hex(apiKey);
  if (!cachedAiClient || cachedKeyDigest !== keyDigest) {
    cachedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
    cachedKeyDigest = keyDigest;
  }

  return cachedAiClient;
}

function isRetryableGeminiError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const errObj = error as {
    status?: number;
    code?: string | number;
    message?: string;
  };
  const status = typeof errObj.status === "number" ? errObj.status : undefined;
  if (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return true;
  }
  const msg = (errObj.message || "").toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("temporarily unavailable") ||
    msg.includes("resource_exhausted")
  );
}

function mapGeminiError(error: unknown): HttpError {
  if (error instanceof HttpError) {
    return error;
  }

  const errObj =
    error && typeof error === "object"
      ? (error as { status?: number; message?: string })
      : {};
  const status = typeof errObj.status === "number" ? errObj.status : undefined;
  const msg = (errObj.message || "").toUpperCase();

  console.error(
    `[${API_PROVIDER}] Gemini upstream error (status=${status ?? "unknown"}):`,
    sanitizeErrorMessage(error)
  );

  if (
    status === 401 ||
    status === 403 ||
    msg.includes("API_KEY_INVALID") ||
    msg.includes("PERMISSION_DENIED")
  ) {
    return new HttpError(
      502,
      "UPSTREAM_AUTH_ERROR",
      "AI provider authentication failed. Verify server GEMINI_API_KEY configuration."
    );
  }

  if (status === 429 || msg.includes("RESOURCE_EXHAUSTED")) {
    return new HttpError(
      429,
      "UPSTREAM_RATE_LIMIT",
      "AI provider rate limit or quota exceeded. Please try again shortly."
    );
  }

  if (status === 400) {
    return new HttpError(
      400,
      "INVALID_AI_REQUEST",
      "The request could not be processed by the AI provider."
    );
  }

  return new HttpError(
    502,
    "UPSTREAM_ERROR",
    "Failed to generate a response from the AI provider."
  );
}

async function generateWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new HttpError(
          504,
          "UPSTREAM_TIMEOUT",
          "AI provider request timed out. Please try again."
        )
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function generateArqonReply(
  message: string,
  env: ArqonEnv,
  config: ArqonConfig
): Promise<string> {
  const ai = await getGeminiClient(env);
  if (!ai) {
    throw new HttpError(
      503,
      "SERVICE_UNAVAILABLE",
      "AI service is not configured on the server."
    );
  }

  const maxAttempts = 3;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await generateWithTimeout(
        ai.models.generateContent({
          model: GEMINI_MODEL,
          contents: message,
          config: {
            systemInstruction: ARQON_SYSTEM_INSTRUCTION,
          },
        }),
        config.geminiTimeoutMs
      );

      const reply = response.text?.trim();
      if (!reply) {
        throw new HttpError(
          502,
          "UPSTREAM_EMPTY_RESPONSE",
          "The AI provider returned an empty response."
        );
      }

      return reply;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts && isRetryableGeminiError(error)) {
        const backoffMs = 350 * Math.pow(2, attempt - 1);
        await sleep(backoffMs);
        continue;
      }
      break;
    }
  }

  throw mapGeminiError(lastError);
}
