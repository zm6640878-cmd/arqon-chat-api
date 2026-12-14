import "dotenv/config";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";

import type {
  ExecutionContext,
  IncomingRequestCfProperties,
  Request as CfRequest,
} from "@cloudflare/workers-types";

process.env.ARQON_DISABLE_LISTEN = "true";

const { app } = await import("./server.ts");
const { default: worker } = await import("./worker.ts");

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

async function runTest(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ name, passed: false, error: message });
    console.error(`FAIL  ${name}: ${message}`);
  }
}

async function main(): Promise<void> {
  const originalArqonKey = process.env.ARQON_API_KEY;
  const testApiKey = `arqon_test_${crypto.randomBytes(16).toString("hex")}`;

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await runTest("GET / returns API name, version, and online status", async () => {
      const res = await fetch(`${baseUrl}/`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.ok(res.headers.get("x-request-id"));

      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.name, "ARQON CHAT API");
      assert.equal(body.version, "1.0.0");
      assert.equal(body.status, "online");
    });

    await runTest("GET /api/v1/health returns health status without leaking secrets", async () => {
      process.env.ARQON_API_KEY = testApiKey;
      const res = await fetch(`${baseUrl}/api/v1/health`);
      assert.equal(res.status, 200);

      const rawText = await res.text();
      assert.ok(!rawText.includes(testApiKey), "Response must never include ARQON_API_KEY");
      if (process.env.GEMINI_API_KEY) {
        assert.ok(
          !rawText.includes(process.env.GEMINI_API_KEY),
          "Response must never include GEMINI_API_KEY"
        );
      }

      const body = JSON.parse(rawText) as {
        status: string;
        service: string;
        version: string;
        timestamp: string;
        uptimeSeconds: number;
        checks: { geminiConfigured: boolean; authEnabled: boolean };
      };
      assert.ok(body.status === "healthy" || body.status === "degraded");
      assert.equal(body.service, "ARQON CHAT API");
      assert.equal(body.version, "1.0.0");
      assert.equal(typeof body.uptimeSeconds, "number");
      assert.equal(body.checks.authEnabled, true);
    });

    await runTest("POST /api/v1/chat rejects missing API key with 401", async () => {
      process.env.ARQON_API_KEY = testApiKey;
      const res = await fetch(`${baseUrl}/api/v1/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Hello ARQON" }),
      });
      assert.equal(res.status, 401);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      assert.equal(body.success, false);
      assert.equal(body.error.code, "UNAUTHORIZED");
    });

    await runTest("POST /api/v1/chat rejects invalid API key with 403", async () => {
      process.env.ARQON_API_KEY = testApiKey;
      const res = await fetch(`${baseUrl}/api/v1/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer invalid-key",
        },
        body: JSON.stringify({ message: "Hello ARQON" }),
      });
      assert.equal(res.status, 403);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      assert.equal(body.success, false);
      assert.equal(body.error.code, "FORBIDDEN");
    });

    await runTest("POST /api/v1/chat rejects empty message with 400", async () => {
      process.env.ARQON_API_KEY = testApiKey;
      const res = await fetch(`${baseUrl}/api/v1/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": testApiKey,
        },
        body: JSON.stringify({ message: "   " }),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      assert.equal(body.success, false);
      assert.equal(body.error.code, "VALIDATION_ERROR");
    });

    await runTest("POST /api/v1/chat rejects unexpected fields with 400", async () => {
      process.env.ARQON_API_KEY = testApiKey;
      const res = await fetch(`${baseUrl}/api/v1/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${testApiKey}`,
        },
        body: JSON.stringify({ message: "Hello ARQON", extra: true }),
      });
      assert.equal(res.status, 400);
    });

    await runTest("POST /api/v1/chat rejects non-JSON Content-Type with 415", async () => {
      process.env.ARQON_API_KEY = testApiKey;
      const res = await fetch(`${baseUrl}/api/v1/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          Authorization: `Bearer ${testApiKey}`,
        },
        body: "Hello ARQON",
      });
      assert.equal(res.status, 415);
    });

    await runTest("POST /api/v1/chat rejects oversized payload with 413", async () => {
      process.env.ARQON_API_KEY = testApiKey;
      const res = await fetch(`${baseUrl}/api/v1/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${testApiKey}`,
        },
        body: JSON.stringify({ message: "a".repeat(40000) }),
      });
      assert.equal(res.status, 413);
    });

    await runTest("GET /unknown returns 404 JSON error", async () => {
      const res = await fetch(`${baseUrl}/api/v1/does-not-exist`);
      assert.equal(res.status, 404);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      assert.equal(body.success, false);
      assert.equal(body.error.code, "NOT_FOUND");
    });

    await runTest("POST /api/v1/chat returns Gemini reply when GEMINI_API_KEY is set", async () => {
      process.env.ARQON_API_KEY = testApiKey;
      const res = await fetch(`${baseUrl}/api/v1/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${testApiKey}`,
        },
        body: JSON.stringify({ message: "Hello ARQON" }),
      });

      if (!process.env.GEMINI_API_KEY?.trim()) {
        assert.equal(res.status, 503);
        const body = (await res.json()) as { success: boolean; error: { code: string } };
        assert.equal(body.success, false);
        assert.equal(body.error.code, "SERVICE_UNAVAILABLE");
        return;
      }

      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        success: boolean;
        provider: string;
        reply: string;
      };
      assert.equal(body.success, true);
      assert.equal(body.provider, "ARQON");
      assert.equal(typeof body.reply, "string");
      assert.ok(body.reply.trim().length > 0, "Expected non-empty Gemini reply");
    });
    const workerCtx = {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext;

    const workerEnv = {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      ARQON_API_KEY: testApiKey,
      ARQON_AUTH_REQUIRED: "true",
      NODE_ENV: "production",
      REQUEST_SIZE_LIMIT: "32kb",
      MAX_MESSAGE_LENGTH: "16000",
    };

    const callWorker = (path: string, init?: RequestInit) =>
      worker.fetch!(
        new Request(`https://worker.example${path}`, init) as unknown as CfRequest<
          unknown,
          IncomingRequestCfProperties<unknown>
        >,
        workerEnv,
        workerCtx
      );

    await runTest("Worker GET / returns API identity and security headers", async () => {
      const res = await callWorker("/");
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.name, "ARQON CHAT API");
      assert.equal(body.version, "1.0.0");
      assert.equal(body.status, "online");
    });

    await runTest("Worker GET /api/v1/health reports status without leaking secrets", async () => {
      const res = await callWorker("/api/v1/health");
      assert.equal(res.status, 200);
      const rawText = await res.text();
      assert.ok(!rawText.includes(testApiKey));
      const body = JSON.parse(rawText) as {
        service: string;
        uptimeSeconds: number;
        checks: { authEnabled: boolean };
      };
      assert.equal(body.service, "ARQON CHAT API");
      assert.ok(body.uptimeSeconds >= 0 && body.uptimeSeconds < 60);
      assert.equal(body.checks.authEnabled, true);
    });

    await runTest("Worker POST /api/v1/chat enforces auth, validation, and size limits", async () => {
      const unauth = await callWorker("/api/v1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Hello ARQON" }),
      });
      assert.equal(unauth.status, 401);

      const badAuth = await callWorker("/api/v1/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong",
        },
        body: JSON.stringify({ message: "Hello ARQON" }),
      });
      assert.equal(badAuth.status, 403);

      const emptyMsg = await callWorker("/api/v1/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": testApiKey,
        },
        body: JSON.stringify({ message: "   " }),
      });
      assert.equal(emptyMsg.status, 400);

      const oversized = await callWorker("/api/v1/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": testApiKey,
        },
        body: JSON.stringify({ message: "a".repeat(40000) }),
      });
      assert.equal(oversized.status, 413);
    });

    await runTest("Worker POST /api/v1/chat returns Gemini reply when GEMINI_API_KEY is set", async () => {
      const res = await callWorker("/api/v1/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${testApiKey}`,
        },
        body: JSON.stringify({ message: "Hello ARQON" }),
      });

      if (!process.env.GEMINI_API_KEY?.trim()) {
        assert.equal(res.status, 503);
        return;
      }

      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        success: boolean;
        provider: string;
        reply: string;
      };
      assert.equal(body.success, true);
      assert.equal(body.provider, "ARQON");
      assert.ok(body.reply.trim().length > 0);
    });
  } finally {
    if (originalArqonKey === undefined) {
      delete process.env.ARQON_API_KEY;
    } else {
      process.env.ARQON_API_KEY = originalArqonKey;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  const failed = results.filter((r) => !r.passed);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

await main();
