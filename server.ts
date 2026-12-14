import "dotenv/config";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import {
  API_BASE_PATH,
  API_NAME,
  API_PROVIDER,
  API_VERSION,
  HttpError,
  InMemoryRateLimiter,
  buildHealthPayload,
  buildRootPayload,
  buildSecurityHeaders,
  generateArqonReply,
  resolveArqonConfig,
  resolveRequestId,
  sanitizeErrorMessage,
  validateChatBody,
  verifyArqonAuth,
} from "./arqon-core.ts";
import type { ApiErrorShape } from "./arqon-core.ts";

const config = resolveArqonConfig(process.env);
const rateLimiter = new InMemoryRateLimiter();

function getRequestId(req: Request, res: Response): string {
  const existing = res.getHeader("X-Request-Id");
  if (typeof existing === "string" && existing.length > 0) {
    return existing;
  }
  return resolveRequestId(req.header("x-request-id"));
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

function securityAndCorsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const requestId = getRequestId(req, res);
  const headers = buildSecurityHeaders(
    req.path,
    config.nodeEnv,
    requestId,
    req.header("origin"),
    config.corsOrigins
  );
  for (const [key, value] of Object.entries(headers)) {
    res.setHeader(key, value);
  }

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  next();
}

async function authenticateArqonRequest(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    await verifyArqonAuth(
      process.env,
      config,
      req.header("authorization"),
      req.header("x-api-key")
    );
    next();
  } catch (error) {
    next(error);
  }
}

function rateLimitMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const decision = rateLimiter.check(
    req.ip || "unknown",
    config.rateLimitWindowMs,
    config.rateLimitMaxRequests
  );

  res.setHeader("X-RateLimit-Limit", String(decision.limit));
  res.setHeader("X-RateLimit-Remaining", String(decision.remaining));
  res.setHeader("X-RateLimit-Reset", String(decision.resetSeconds));

  if (!decision.allowed) {
    res.setHeader("Retry-After", String(Math.max(1, decision.resetSeconds)));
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

  try {
    req.body = validateChatBody(req.body, config.maxMessageLength);
    next();
  } catch (error) {
    next(error);
  }
}

// ============================================================================
// Express Application & Routes (Node.js / Google Cloud Run)
// ============================================================================

export const app = express();

app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use(securityAndCorsMiddleware);
app.use(
  express.json({
    limit: config.requestSizeLimit,
    strict: true,
  })
);

// 1. GET / — API Root Identity
app.get("/", (_req: Request, res: Response) => {
  res.status(200).json(buildRootPayload());
});

// 2. GET /api/v1/health — API Health Status
app.get(`${API_BASE_PATH}/health`, (_req: Request, res: Response) => {
  res.status(200).json(buildHealthPayload(process.env, process.uptime()));
});

// 3. POST /api/v1/chat — Chat Endpoint connected to Google Gemini
app.post(
  `${API_BASE_PATH}/chat`,
  authenticateArqonRequest,
  rateLimitMiddleware,
  validateChatPayload,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { message } = req.body as { message: string };
      const reply = await generateArqonReply(message, process.env, config);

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
