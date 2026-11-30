import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * Constant-time comparison for UTF-8 bearer tokens.
 * Compares SHA-256 digests so token length is never leaked via early return.
 */
export function timingSafeTokenEqual(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  const actualDigest = crypto.createHash("sha256").update(actual, "utf8").digest();
  return crypto.timingSafeEqual(expectedDigest, actualDigest);
}

/**
 * Extract the bearer token from an RFC 6750 `Authorization: Bearer <token>` header.
 */
export function extractBearerToken(authorizationHeader: string | undefined): string {
  if (!authorizationHeader) return "";
  const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? "";
}

/**
 * Verify `Authorization: Bearer <PAYROLL_WORKER_TOKEN>` whenever `expectedToken`
 * is non-empty (matches `apps/web/lib/payroll-worker.ts`). In private Cloud Run
 * deployments where `PAYROLL_WORKER_TOKEN` is unset, Cloud Run's IAM OIDC layer
 * gates ingress before reaching Express.
 */
export function createWorkerAuthMiddleware(expectedToken: string) {
  const normalizedExpected = expectedToken.trim();
  return function requireWorkerAuth(req: Request, res: Response, next: NextFunction): void {
    if (!normalizedExpected) {
      next();
      return;
    }
    const provided = extractBearerToken(req.headers.authorization);
    if (!timingSafeTokenEqual(normalizedExpected, provided)) {
      res.status(401).json({ error: "Unauthorized worker request." });
      return;
    }
    next();
  };
}
