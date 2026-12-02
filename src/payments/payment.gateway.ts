import { Injectable } from '@nestjs/common';
import { randomToken } from '../common/crypto.util.js';

export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');

export interface CreateChargeInput {
  paymentId: string;
  amount: number; // halalas
  currency: 'SAR';
  method: 'apple_pay' | 'mada' | 'card' | 'tabby';
  description: string;
}

export interface CreatedCharge {
  gatewayRef: string;
  /** What the app needs to finish payment (a hosted checkout URL, an Apple Pay session, …). */
  checkout: Record<string, unknown>;
}

/**
 * A payment provider (Moyasar, HyperPay, Tap, Tabby…). The app never tells
 * the server that a payment succeeded: only the provider's signed webhook
 * does. Card data never touches this server.
 */
export interface PaymentGateway {
  createCharge(input: CreateChargeInput): Promise<CreatedCharge>;
}

/** Development only (refused in production by the env schema). */
@Injectable()
export class MockPaymentGateway implements PaymentGateway {
  async createCharge(input: CreateChargeInput): Promise<CreatedCharge> {
    return {
      gatewayRef: `mock_${randomToken(18)}`,
      checkout: { type: 'mock', confirmPath: `/api/v1/payments/${input.paymentId}/mock-confirm` },
    };
  }
}
