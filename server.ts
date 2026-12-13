import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { GoogleGenAI } from "@google/genai";

// ============================================================================
// Constants & Configuration
// ============================================================================

const API_NAME = "ARQON CHAT API";
const API_PROVIDER = "ARQON";
const API_VERSION = "1.0.0";
const API_BASE_PATH = "/api/v1";
const GEMINI_MODEL = "gemini-3.5-flash-lite";

const ARQON_SYSTEM_INSTRUCTION =
  "You are ARQON, a helpful, accurate, and concise AI assistant.";

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const config = {
  port: parsePositiveInt(process.env.PORT, 3000),
  nodeEnv: process.env.NODE_ENV || "development",
  requestSizeLimit: process.env.REQUEST_SIZE_LIMIT?.trim() || "32kb",
  maxMessageLength: parsePositiveInt(process.env.MAX_MESSAGE_LENGTH, 16000),
  rateLimitWindowMs: parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
  rateLimitMaxRequests: parsePositiveInt(
    process.env.RATE_LIMIT_MAX_REQUESTS,
    60
  ),
  geminiTimeoutMs: parsePositiveInt(process.env.GEMINI_TIMEOUT_MS, 30000),
  authRequired:
    (process.env.ARQON_AUTH_REQUIRED || "").trim().toLowerCase() === "true",
  corsOrigins: (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0),
};

// ============================================================================
// Error Utilities & Safe Logging
// ============================================================================

interface ApiErrorShape {
  success: false;
  error: {
    code: string;
    message: string;
    requestId?: string;
  };
}

class HttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function getRequestId(req: Request, res: Response): string {
  const existing = res.getHeader("X-Request-Id");
  if (typeof existing === "string" && existing.length > 0) {
    return existing;
  }
  const incoming = req.header("x-request-id");
  if (incoming && /^[a-zA-Z0-9_-]{1,64}$/.test(incoming)) {
    return incoming;
  }
  return crypto.randomUUID();
}

function sendError(
  req: Request,
  res: Response,
  statusCode: number,
  code: string,
  message: string
): void {
  const payload: ApiErrorShape = {
    success: false,
    error: {
      code,
      message,
      requestId: getRequestId(req, res),
    },
  };
  res.status(statusCode).json(payload);
}

function sanitizeErrorMessage(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : String(raw);
  // Redact common API key or bearer token patterns before logging
  return text
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, "[REDACTED_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]");
}

// ============================================================================
// Gemini SDK Client (Server-Side Only)
// ============================================================================

let cachedAiClient: GoogleGenAI | null = null;
let cachedKeyDigest: string | null = null;

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return null;
  }

  const keyDigest = sha256(apiKey).toString("hex");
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
  const errObj = error as { status?: number; code?: string | number; message?: string };
  const status = typeof errObj.status === "number" ? errObj.status : undefined;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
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
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function generateArqonReply(message: string): Promise<string> {
  const ai = getGeminiClient();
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

// ============================================================================
// Security, Auth, CORS, Rate Limiting & Validation Middleware
// ============================================================================

function requestIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const requestId = getRequestId(req, res);
  res.setHeader("X-Request-Id", requestId);
  next();
}

function securityHeadersMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader(
    "Permissions-Policy",
    "geolocation=(), microphone=(), camera=()"
  );

  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }

  if (config.nodeEnv === "production") {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }

  next();
}

function corsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const origin = req.header("origin");
  if (origin && config.corsOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-API-Key, X-Request-Id"
    );
    res.setHeader("Access-Control-Max-Age", "600");
  }

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  next();
}

function constantTimeMatch(provided: string, expected: string): boolean {
  const providedHash = sha256(provided);
  const expectedHash = sha256(expected);
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

function extractApiKey(req: Request): string | null {
  const authHeader = req.header("authorization");
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match && match[1]) {
      return match[1].trim();
    }
  }

  const xApiKey = req.header("x-api-key");
  if (xApiKey && xApiKey.trim().length > 0) {
    return xApiKey.trim();
  }

  return null;
}

function authenticateArqonRequest(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const configuredApiKey = process.env.ARQON_API_KEY?.trim() || "";

  if (!configuredApiKey) {
    if (config.authRequired) {
      sendError(
        req,
        res,
        503,
        "AUTH_NOT_CONFIGURED",
        "API authentication is required but not configured on the server."
      );
      return;
    }
    next();
    return;
  }

  const providedKey = extractApiKey(req);
  if (!providedKey) {
    sendError(
      req,
      res,
      401,
      "UNAUTHORIZED",
      "Missing API key. Supply Authorization: Bearer <key> or X-API-Key header."
    );
    return;
  }

  if (!constantTimeMatch(providedKey, configuredApiKey)) {
    sendError(req, res, 403, "FORBIDDEN", "Invalid API key.");
    return;
  }

  next();
}

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

const rateLimitStore = new Map<string, RateLimitBucket>();

function rateLimitMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const now = Date.now();
  const key = req.ip || "unknown";

  if (rateLimitStore.size > 5000) {
    for (const [entryKey, bucket] of rateLimitStore.entries()) {
      if (bucket.resetAt <= now) {
        rateLimitStore.delete(entryKey);
      }
    }
  }

  let bucket = rateLimitStore.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = {
      count: 0,
      resetAt: now + config.rateLimitWindowMs,
    };
    rateLimitStore.set(key, bucket);
  }

  bucket.count += 1;
  const remaining = Math.max(0, config.rateLimitMaxRequests - bucket.count);
  const resetSeconds = Math.ceil((bucket.resetAt - now) / 1000);

  res.setHeader("X-RateLimit-Limit", String(config.rateLimitMaxRequests));
  res.setHeader("X-RateLimit-Remaining", String(remaining));
  res.setHeader("X-RateLimit-Reset", String(Math.max(0, resetSeconds)));

  if (bucket.count > config.rateLimitMaxRequests) {
    res.setHeader("Retry-After", String(Math.max(1, resetSeconds)));
    sendError(
      req,
      res,
      429,
      "RATE_LIMIT_EXCEEDED",
      "Too many requests. Please wait before sending more messages."
    );
    return;
  }

  next();
}

function validateChatPayload(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!req.is("application/json")) {
    sendError(
      req,
      res,
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Content-Type must be application/json."
    );
    return;
  }

  const body: unknown = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    sendError(
      req,
      res,
      400,
      "INVALID_REQUEST_BODY",
      "Request body must be a valid JSON object."
    );
    return;
  }

  const record = body as Record<string, unknown>;
  const unexpectedKeys = Object.keys(record).filter((k) => k !== "message");
  if (unexpectedKeys.length > 0) {
    sendError(
      req,
      res,
      400,
      "VALIDATION_ERROR",
      `Unsupported field(s): ${unexpectedKeys.join(", ")}. Only "message" is accepted.`
    );
    return;
  }

  if (typeof record.message !== "string") {
    sendError(
      req,
      res,
      400,
      "VALIDATION_ERROR",
      'Field "message" is required and must be a string.'
    );
    return;
  }

  if (record.message.includes("\0")) {
    sendError(
      req,
      res,
      400,
      "VALIDATION_ERROR",
      'Field "message" contains invalid null characters.'
    );
    return;
  }

  const trimmed = record.message.trim();
  if (trimmed.length === 0) {
    sendError(
      req,
      res,
      400,
      "VALIDATION_ERROR",
      'Field "message" must not be empty.'
    );
    return;
  }

  if (trimmed.length > config.maxMessageLength) {
    sendError(
      req,
      res,
      400,
      "VALIDATION_ERROR",
      `Field "message" exceeds maximum allowed length of ${config.maxMessageLength} characters.`
    );
    return;
  }

  req.body = { message: trimmed };
  next();
}

// ============================================================================
// Express Application & Routes
// ============================================================================

export const app = express();

app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use(requestIdMiddleware);
app.use(securityHeadersMiddleware);
app.use(corsMiddleware);
app.use(
  express.json({
    limit: config.requestSizeLimit,
    strict: true,
  })
);

// 1. GET / — API Root Identity
app.get("/", (_req: Request, res: Response) => {
  res.status(200).json({
    name: API_NAME,
    version: API_VERSION,
    status: "online",
  });
});

// 2. GET /api/v1/health — API Health Status
app.get(`${API_BASE_PATH}/health`, (_req: Request, res: Response) => {
  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const authEnabled = Boolean(process.env.ARQON_API_KEY?.trim());

  res.status(200).json({
    status: geminiConfigured ? "healthy" : "degraded",
    service: API_NAME,
    version: API_VERSION,
    timestamp: new Date().toISOString(),
    uptimeSeconds: Number(process.uptime().toFixed(2)),
    checks: {
      geminiConfigured,
      authEnabled,
    },
  });
});

// 3. POST /api/v1/chat — Chat Endpoint connected to Gemini 2.5 Flash
app.post(
  `${API_BASE_PATH}/chat`,
  authenticateArqonRequest,
  rateLimitMiddleware,
  validateChatPayload,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { message } = req.body as { message: string };
      const reply = await generateArqonReply(message);

      res.status(200).json({
        success: true,
        provider: API_PROVIDER,
        reply,
      });
    } catch (error) {
      next(error);
    }
  }
);

// 404 Handler for Unmatched Routes
app.use((req: Request, res: Response) => {
  sendError(
    req,
    res,
    404,
    "NOT_FOUND",
    `Route ${req.method} ${req.path} was not found.`
  );
});

// Centralized Error Handler (Never leaks secrets or stack traces)
app.use(
  (error: unknown, req: Request, res: Response, _next: NextFunction): void => {
    if (error instanceof HttpError) {
      sendError(req, res, error.statusCode, error.code, error.message);
      return;
    }

    const bodyParserError = error as { type?: string; status?: number };
    if (bodyParserError?.type === "entity.too.large") {
      sendError(
        req,
        res,
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds maximum size limit of ${config.requestSizeLimit}.`
      );
      return;
    }

    if (
      error instanceof SyntaxError &&
      bodyParserError?.status === 400 &&
      "body" in error
    ) {
      sendError(req, res, 400, "MALFORMED_JSON", "Malformed JSON request body.");
      return;
    }

    console.error(
      `[${API_PROVIDER}] Unhandled server error:`,
      sanitizeErrorMessage(error)
    );
    sendError(
      req,
      res,
      500,
      "INTERNAL_SERVER_ERROR",
      "An unexpected internal server error occurred."
    );
  }
);

// ============================================================================
// Server Startup & Graceful Shutdown (Cloud Run Compatible)
// ============================================================================

if (process.env.ARQON_DISABLE_LISTEN !== "true") {
  const server = app.listen(config.port, "0.0.0.0", () => {
    const authMode = process.env.ARQON_API_KEY?.trim()
      ? "enabled"
      : config.authRequired
        ? "required-unconfigured"
        : "open";
    console.log(
      `${API_NAME} v${API_VERSION} listening on http://0.0.0.0:${config.port} (env=${config.nodeEnv}, auth=${authMode})`
    );
  });

  const shutdown = (signal: string) => {
    console.log(`${API_NAME} received ${signal}, shutting down gracefully...`);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => {
      process.exit(1);
    }, 10000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
