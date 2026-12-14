/**
 * Ports for the three external dependencies. They are injected into the services and mocked in tests.
 * None of these events carries an email, name or phone number: the notification service resolves
 * contact details from `customerId` itself.
 */

export interface NotificationEvent {
  /** `cartId:version`: lets the notification service drop duplicates if a scan is retried. */
  idempotencyKey: string;
  cartId: string;
  customerId: string;
  storeId: string;
  itemCount: number;
  /** Decimal string, e.g. "150.0000". */
  cartTotal: string;
  currency: string;
  voucherCode?: string;
}

export interface INotificationService {
  send(event: NotificationEvent): Promise<void>;
}

export interface IVoucherService {
  /** Creates a one-time voucher for the cart. Must return the same code if called again for the same cart. */
  generate(cartId: string): Promise<string>;
}

export interface AnalyticsEvent {
  type: "cart.abandoned" | "cart.recovered" | "cart.expired";
  cartId: string;
  orderId?: string;
  occurredAt: Date;
}

export interface IAnalyticsLog {
  record(event: AnalyticsEvent): Promise<void>;
}
