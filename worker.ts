import type {
  ExecutionContext,
  ExportedHandler,
  Request as CfRequest,
  Response as CfResponse,
} from "@cloudflare/workers-types";
import {
  API_BASE_PATH,
  API_PROVIDER,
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
import type { ApiErrorShape, ArqonEnv } from "./arqon-core.ts";

export interface Env extends ArqonEnv {
  GEMINI_API_KEY?: string;
  ARQON_API_KEY?: string;
  ARQON_AUTH_REQUIRED?: string;
  NODE_ENV?: string;
  REQUEST_SIZE_LIMIT?: string;
  MAX_MESSAGE_LENGTH?: string;
  RATE_LIMIT_WINDOW_MS?: string;
  RATE_LIMIT_MAX_REQUESTS?: string;
  GEMINI_TIMEOUT_MS?: string;
  CORS_ORIGINS?: string;
}

let workerStartedAt: number | null = null;
const rateLimiter = new InMemoryRateLimiter();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function jsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string>
): CfResponse {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json; charset=utf-8",
    },
  }) as unknown as CfResponse;
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
  headers: Record<string, string>
): CfResponse {
  const payload: ApiErrorShape = {
    success: false,
    error: {
      code,
      message,
      requestId,
    },
  };
  return jsonResponse(payload, status, headers);
}

async function readJsonWithLimit(
  request: CfRequest,
  maxBytes: number,
  limitLabel: string
): Promise<unknown> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new HttpError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds maximum size limit of ${limitLabel}.`
      );
    }
  }

  const reader = request.body?.getReader();
  if (!reader) {
    throw new HttpError(400, "MALFORMED_JSON", "Malformed JSON request body.");
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(
          413,
          "PAYLOAD_TOO_LARGE",
          `Request body exceeds maximum size limit of ${limitLabel}.`
        );
      }
      chunks.push(value);
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let rawText: string;
  try {
    rawText = utf8Decoder.decode(combined);
  } catch {
    throw new HttpError(400, "MALFORMED_JSON", "Malformed JSON request body.");
  }

  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object") {
      throw new HttpError(
        400,
        "INVALID_REQUEST_BODY",
        "Request body must be a valid JSON object."
      );
    }
    return parsed;
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(400, "MALFORMED_JSON", "Malformed JSON request body.");
  }
}

function getClientIp(request: CfRequest): string {
  const cfIp = request.headers.get("cf-connecting-ip");
  if (cfIp && cfIp.trim().length > 0) {
    return cfIp.trim();
  }
  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor && forwardedFor.trim().length > 0) {
    return forwardedFor.split(",")[0].trim();
  }
  return "unknown";
}

const worker: ExportedHandler<Env> = {
  async fetch(
    request: CfRequest,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<CfResponse> {
    if (workerStartedAt === null) {
      workerStartedAt = Date.now();
    }

    const url = new URL(request.url);
    const config = resolveArqonConfig(env);
    const requestId = resolveRequestId(request.headers.get("x-request-id"));
    const baseHeaders = buildSecurityHeaders(
      url.pathname,
      config.nodeEnv,
      requestId,
      request.headers.get("origin"),
      config.corsOrigins
    );

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: baseHeaders,
      }) as unknown as CfResponse;
    }

    try {
      // 1. GET / — API Root Identity
      if (request.method === "GET" && url.pathname === "/") {
        return jsonResponse(buildRootPayload(), 200, baseHeaders);
      }

      // 2. GET /api/v1/health — API Health Status
      if (
        request.method === "GET" &&
        url.pathname === `${API_BASE_PATH}/health`
      ) {
        const uptimeSeconds = Math.max(
          0,
          (Date.now() - workerStartedAt) / 1000
        );
        return jsonResponse(
          buildHealthPayload(env, uptimeSeconds),
          200,
          baseHeaders
        );
      }

      // 3. POST /api/v1/chat — Chat Endpoint connected to Google Gemini
      if (
        request.method === "POST" &&
        url.pathname === `${API_BASE_PATH}/chat`
      ) {
        await verifyArqonAuth(
          env,
          config,
          request.headers.get("authorization"),
          request.headers.get("x-api-key")
        );

        const rateDecision = rateLimiter.check(
          getClientIp(request),
          config.rateLimitWindowMs,
          config.rateLimitMaxRequests
        );

        const chatHeaders: Record<string, string> = {
          ...baseHeaders,
          "X-RateLimit-Limit": String(rateDecision.limit),
          "X-RateLimit-Remaining": String(rateDecision.remaining),
          "X-RateLimit-Reset": String(rateDecision.resetSeconds),
        };

        if (!rateDecision.allowed) {
          chatHeaders["Retry-After"] = String(
            Math.max(1, rateDecision.resetSeconds)
          );
          return errorResponse(
            429,
            "RATE_LIMIT_EXCEEDED",
            "Too many requests. Please wait before sending more messages.",
            requestId,
            chatHeaders
          );
        }

        const contentType = (request.headers.get("content-type") || "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        if (contentType !== "application/json") {
          return errorResponse(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "Content-Type must be application/json.",
            requestId,
            chatHeaders
          );
        }

        const parsedBody = await readJsonWithLimit(
          request,
          config.requestSizeBytes,
          config.requestSizeLimit
        );
        const { message } = validateChatBody(
          parsedBody,
          config.maxMessageLength
        );
        const reply = await generateArqonReply(message, env, config);

        return jsonResponse(
          {
            success: true,
            provider: API_PROVIDER,
            reply,
          },
          200,
          chatHeaders
        );
      }

      // 404 Handler for Unmatched Routes
      return errorResponse(
        404,
        "NOT_FOUND",
        `Route ${request.method} ${url.pathname} was not found.`,
        requestId,
        baseHeaders
      );
    } catch (error) {
      if (error instanceof HttpError) {
        return errorResponse(
          error.statusCode,
          error.code,
          error.message,
          requestId,
          baseHeaders
        );
      }

      console.error(
        `[${API_PROVIDER}] Unhandled worker error:`,
        sanitizeErrorMessage(error)
      );
      return errorResponse(
        500,
        "INTERNAL_SERVER_ERROR",
        "An unexpected internal server error occurred.",
        requestId,
        baseHeaders
      );
    }
  },
};

export default worker;
