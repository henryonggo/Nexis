import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import {
  createWorkerAuthMiddleware,
  extractBearerToken,
  timingSafeTokenEqual,
} from "./auth";

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe("payroll-worker bearer auth", () => {
  it("extracts bearer tokens case-insensitively and trims surrounding whitespace", () => {
    expect(extractBearerToken("Bearer secret-123")).toBe("secret-123");
    expect(extractBearerToken("bearer   secret-123  ")).toBe("secret-123");
    expect(extractBearerToken("Basic dXNlcjpwYXNz")).toBe("");
    expect(extractBearerToken("")).toBe("");
    expect(extractBearerToken(undefined)).toBe("");
  });

  it("compares tokens in constant time and rejects empty or mismatched values", () => {
    expect(timingSafeTokenEqual("tok-abc", "tok-abc")).toBe(true);
    expect(timingSafeTokenEqual("tok-abc", "tok-abd")).toBe(false);
    expect(timingSafeTokenEqual("tok-abc", "tok-abcdef")).toBe(false);
    expect(timingSafeTokenEqual("", "")).toBe(false);
    expect(timingSafeTokenEqual("tok-abc", "")).toBe(false);
  });

  it("allows requests when PAYROLL_WORKER_TOKEN is unset (IAM OIDC / local dev)", () => {
    const middleware = createWorkerAuthMiddleware("");
    const next = vi.fn();
    const res = mockRes();

    middleware({ headers: {} } as Request, res as unknown as Response, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(200);
  });

  it("rejects missing, wrong-scheme, or mismatched tokens with 401 when configured", () => {
    const middleware = createWorkerAuthMiddleware("  super-secret-token  ");

    for (const authorization of [
      undefined,
      "",
      "Basic super-secret-token",
      "Bearer wrong-token",
      "Bearer super-secret-token-extra",
    ]) {
      const next = vi.fn();
      const res = mockRes();
      middleware(
        { headers: authorization === undefined ? {} : { authorization } } as Request,
        res as unknown as Response,
        next,
      );
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(401);
      expect(res.body).toEqual({ error: "Unauthorized worker request." });
    }
  });

  it("admits requests carrying the exact configured bearer token", () => {
    const middleware = createWorkerAuthMiddleware("  super-secret-token  ");
    const next = vi.fn();
    const res = mockRes();

    middleware(
      { headers: { authorization: "Bearer super-secret-token" } } as Request,
      res as unknown as Response,
      next,
    );

    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(200);
  });
});
