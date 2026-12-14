import { NextFunction, Request, RequestHandler, Response } from "express";
import { decode, JwtPayload, NotBeforeError, TokenExpiredError, verify } from "jsonwebtoken";
import { ErrorCode } from "../common/app-error";

/** The only accepted algorithm. HS256 and `alg: none` are rejected. */
const ALLOWED_ALGORITHM = "RS256";
const CLOCK_TOLERANCE_SECONDS = 5;

export interface AuthContext {
  storeId: string;
  role: string;
  userId?: string;
  /** From the `customer_id` claim, falling back to `sub`. Used for customer-facing ownership (BOLA) checks. */
  customerId?: string;
  scope?: string;
}

/** Expected `iss` and `aud` claims, supplied by configuration. */
export interface JwtExpectations {
  issuer: string;
  audience: string;
}

export type AuthenticatedRequest = Request & { auth: AuthContext };

function reject(res: Response, code: ErrorCode, message: string): void {
  // `error` mirrors `code` for clients that read { error: 'TOKEN_EXPIRED' }.
  res.status(401).json({ code, error: code, message });
}

/**
 * Builds the JWT middleware. `publicKey` is the PEM public key supplied by configuration (never hardcoded).
 * Validates the signature with the algorithm pinned to RS256, requires exp, iat and nbf, and
 * extracts store_id and role from the payload.
 */
export function createJwtMiddleware(publicKey: string, expected: JwtExpectations): RequestHandler {
  if (!publicKey) {
    throw new Error("A JWT public key is required");
  }
  if (!expected?.issuer || !expected?.audience) {
    throw new Error("JWT issuer and audience are required");
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      return reject(res, "UNAUTHORIZED", "Missing bearer token");
    }
    const token = header.slice("Bearer ".length).trim();

    // Reject any token that does not declare the pinned algorithm (covers `alg: none` and HS256).
    const decoded = decode(token, { complete: true });
    if (!decoded || decoded.header.alg !== ALLOWED_ALGORITHM) {
      return reject(res, "UNAUTHORIZED", "Unsupported or missing token algorithm");
    }

    let payload: JwtPayload;
    try {
      const verified = verify(token, publicKey, {
        algorithms: [ALLOWED_ALGORITHM],
        issuer: expected.issuer,
        audience: expected.audience,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      });
      if (typeof verified === "string") {
        return reject(res, "UNAUTHORIZED", "Invalid token payload");
      }
      payload = verified;
    } catch (err) {
      // verify() checks exp and nbf; both are reported as TOKEN_EXPIRED.
      if (err instanceof TokenExpiredError || err instanceof NotBeforeError) {
        return reject(res, "TOKEN_EXPIRED", "Token is expired or not yet valid");
      }
      return reject(res, "UNAUTHORIZED", "Invalid token");
    }

    // exp, iat and nbf must all be present and consistent.
    const { exp, iat, nbf } = payload;
    const now = Math.floor(Date.now() / 1000);
    if (
      typeof exp !== "number" ||
      typeof iat !== "number" ||
      typeof nbf !== "number" ||
      iat > now + CLOCK_TOLERANCE_SECONDS ||
      exp <= iat
    ) {
      return reject(res, "TOKEN_EXPIRED", "Token time claims (exp, iat, nbf) are missing or invalid");
    }

    const storeId = payload["store_id"];
    const role = payload["role"];
    if (typeof storeId !== "string" || !storeId || typeof role !== "string" || !role) {
      return reject(res, "UNAUTHORIZED", "Token is missing store_id or role");
    }

    const customerClaim = payload["customer_id"];
    const customerId = typeof customerClaim === "string" && customerClaim ? customerClaim : payload.sub;
    const scope = typeof payload["scope"] === "string" ? payload["scope"] : undefined;

    (req as AuthenticatedRequest).auth = { storeId, role, userId: payload.sub, customerId, scope };
    next();
  };
}

/** Authorisation guard: allows only the given role, otherwise 403 FORBIDDEN. Use after the JWT middleware. */
export function requireRole(requiredRole: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if ((req as AuthenticatedRequest).auth?.role !== requiredRole) {
      res.status(403).json({ code: "FORBIDDEN", message: "Insufficient role for this operation" });
      return;
    }
    next();
  };
}
