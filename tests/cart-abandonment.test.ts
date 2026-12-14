import "reflect-metadata";
import { generateKeyPairSync } from "crypto";
import { AddressInfo } from "net";
import Decimal from "decimal.js";
import express from "express";
import { sign } from "jsonwebtoken";
import { RecoveryStatus } from "../src/cart/abandoned-cart.entity";
import { CartAbandonmentDetectionService, DetectionConfig } from "../src/cart/cart-abandonment-detection.service";
import { createCartRouter } from "../src/cart/cart.controller";
import { IAnalyticsLog, INotificationService, IVoucherService } from "../src/cart/external-services";
import { RecoveryTrackingService } from "../src/cart/recovery-tracking.service";
import { createJwtMiddleware } from "../src/auth/jwt.middleware";
import { AppError } from "../src/common/app-error";
import { logger } from "../src/common/logger";
import { InMemoryCartRepository, makeCart } from "./support/in-memory-cart.repository";

jest.mock("../src/common/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const NOW = new Date("2026-03-01T12:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

const CONFIG: DetectionConfig = {
  inactivityMinutes: 30,
  voucherThresholds: { USD: new Decimal("100.00") },
  maxBatchSize: 1000,
  maxBatchesPerRequest: 10,
};

/** Fresh fixtures for every test: no shared state. All three external services are mocked. */
function setup(carts = [] as ReturnType<typeof makeCart>[]) {
  const repository = new InMemoryCartRepository(carts);
  const notificationService: jest.Mocked<INotificationService> = { send: jest.fn().mockResolvedValue(undefined) };
  const voucherService: jest.Mocked<IVoucherService> = { generate: jest.fn().mockResolvedValue("VCH-ONE-TIME-001") };
  const analyticsLog: jest.Mocked<IAnalyticsLog> = { record: jest.fn().mockResolvedValue(undefined) };
  const detection = new CartAbandonmentDetectionService(repository, notificationService, voucherService, analyticsLog, CONFIG, () => NOW);
  const recovery = new RecoveryTrackingService(repository, analyticsLog, { recoveryWindowHours: 24, expiryBatchSize: 50 }, () => NOW);
  return { repository, notificationService, voucherService, analyticsLog, detection, recovery };
}

describe("Cart abandonment recovery", () => {
  beforeEach(() => jest.clearAllMocks());

  it("should flag cart as abandoned after 30 minutes of inactivity", async () => {
    const cart = makeCart({ now: NOW, createdAt: minutesAgo(31), updatedAt: minutesAgo(31) });
    const { detection, notificationService } = setup([cart]);

    const result = await detection.detectAbandonedCarts(10);

    expect(result).toEqual({ processed: 1, nextCursor: null, hasMore: false });
    expect(cart.recoveryStatus).toBe(RecoveryStatus.NOTIFIED);
    expect(cart.abandonmentTimestamp).toEqual(NOW);
    expect(notificationService.send).toHaveBeenCalledTimes(1);
    // Logs must carry no customer identity.
    const logged = JSON.stringify((logger.info as jest.Mock).mock.calls);
    expect(logged).toContain(cart.id);
    expect(logged).not.toContain(cart.customerId);
  });

  it("should generate a voucher when cart total exceeds the threshold", async () => {
    const { detection, voucherService } = setup();

    expect(detection.evaluateVoucherEligibility(new Decimal("150.00"), new Decimal("100.00"))).toBe(true);

    const code = await detection.generateVoucher("cart-123");
    expect(typeof code).toBe("string");
    expect(code.length).toBeGreaterThan(0);
    expect(voucherService.generate).toHaveBeenCalledWith("cart-123");
  });

  it("should NOT generate a voucher when cart total is below the threshold", async () => {
    const { detection } = setup();

    expect(detection.evaluateVoucherEligibility(new Decimal("50.00"), new Decimal("100.00"))).toBe(false);
  });

  it("should mark recovery as converted when order completed within 24 hours", async () => {
    const cart = makeCart({ now: NOW, recoveryStatus: RecoveryStatus.NOTIFIED, abandonmentTimestamp: hoursAgo(2) });
    const { recovery } = setup([cart]);

    await recovery.handleOrderCompletion("order-1", "customer-A", "customer-A");

    expect(cart.recoveryStatus).toBe(RecoveryStatus.CONVERTED);
    expect(cart.recoveryTimestamp).toEqual(NOW);
  });

  it("should mark recovery as expired when 24-hour window has lapsed", async () => {
    const cart = makeCart({ now: NOW, recoveryStatus: RecoveryStatus.NOTIFIED, abandonmentTimestamp: hoursAgo(25) });
    const { recovery } = setup([cart]);

    const result = await recovery.expireStaleRecoveries();

    expect(result).toEqual({ expired: 1 });
    expect(cart.recoveryStatus).toBe(RecoveryStatus.EXPIRED);
  });

  it("should only trigger recovery for the most recent cart when customer has multiple abandoned carts", async () => {
    const older = makeCart({ now: NOW, createdAt: minutesAgo(120), updatedAt: minutesAgo(120) });
    const newer = makeCart({ now: NOW, createdAt: minutesAgo(60), updatedAt: minutesAgo(60) });
    const { detection, notificationService } = setup([older, newer]);

    const result = await detection.detectAbandonedCarts(10);

    expect(result.processed).toBe(1);
    expect(newer.recoveryStatus).toBe(RecoveryStatus.NOTIFIED);
    expect(older.recoveryStatus).toBe(RecoveryStatus.PENDING);
    expect(notificationService.send).toHaveBeenCalledTimes(1);
  });

  it("should return 403 when customer A token attempts to access customer B cart recovery status", async () => {
    const cartOfB = makeCart({ now: NOW, customerId: "customer-B", recoveryStatus: RecoveryStatus.NOTIFIED });
    const { recovery } = setup([cartOfB]);

    let thrown: unknown;
    let returned: unknown;
    try {
      returned = await recovery.getRecoveryStatus(cartOfB.id, "customer-A", "store-1");
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(AppError);
    expect((thrown as AppError).code).toBe("FORBIDDEN_RESOURCE");
    expect(returned).toBeUndefined(); // none of customer B's data is returned
    expect(JSON.stringify(thrown)).not.toContain("customer-B");
  });

  it("should return 403 with FORBIDDEN_ADMIN_ONLY when non-admin token calls the scan trigger endpoint", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const issuer = "retailedge-test";
    const audience = "retailedge-api";
    const { detection, recovery } = setup();

    const app = express();
    app.use(express.json());
    app.use(createCartRouter(detection, recovery, createJwtMiddleware(publicKey, { issuer, audience })));
    const server = app.listen(0);

    try {
      const iat = Math.floor(Date.now() / 1000);
      const token = sign({ store_id: "store-1", role: "customer", customer_id: "customer-A", iat, nbf: iat - 10, exp: iat + 3600 }, privateKey, {
        algorithm: "RS256",
        issuer,
        audience,
        subject: "customer-A",
      });

      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/scan/abandoned-carts`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ batchSize: 10 }),
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: "FORBIDDEN_ADMIN_ONLY" });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
