import { Injectable, Logger } from '@nestjs/common';

export const SMS_SENDER = Symbol('SMS_SENDER');

/**
 * How a one-time code reaches the phone. Some providers send a code this
 * server made; others (Authentica) make the code themselves and check it on
 * request. Either way OtpService keeps the limits, the attempt counter, the
 * purpose binding and single use.
 */
export interface SmsSender {
  /** True when the provider makes the code: `deliver` gets no code and `check` decides. */
  readonly providerIssuesCodes: boolean;
  /** `code` is null when the provider makes its own; `text` is our wording, used only when we make the code. */
  deliver(phone: string, code: string | null, text: string): Promise<void>;
  /** Only called when the provider makes the codes. Throws when the provider can't answer. */
  check(phone: string, code: string): Promise<boolean>;
}

/**
 * Development only (the env schema refuses it in production): prints the
 * message to the server console instead of sending it.
 */
@Injectable()
export class ConsoleSmsSender implements SmsSender {
  readonly providerIssuesCodes = false;
  private readonly logger = new Logger('SMS');

  async deliver(phone: string, _code: string | null, text: string) {
    this.logger.warn(`[dev SMS to ${phone}] ${text}`);
  }

  check(): Promise<boolean> {
    return Promise.reject(new Error('console delivery does not check codes'));
  }
}

const AUTHENTICA_BASE_URL = 'https://api.authentica.sa/api/v2';
const AUTHENTICA_TIMEOUT_MS = 10_000;

/**
 * Authentica (https://docs.authentica.sa): sends the code by SMS or WhatsApp
 * and checks it itself. The code length (must equal OTP_LENGTH in common/otp.ts), the
 * wording and the sender name come from the application's settings in the
 * Authentica portal, not from here.
 */
export class AuthenticaSmsSender implements SmsSender {
  readonly providerIssuesCodes = true;

  constructor(
    private readonly apiKey: string,
    private readonly method: 'sms' | 'whatsapp',
    private readonly templateId: number | undefined,
  ) {}

  async deliver(phone: string) {
    const { status, body } = await this.post('/send-otp', { method: this.method, phone, template_id: this.templateId });
    if (status < 200 || status >= 300 || body.success !== true) {
      throw new Error(`Authentica refused the send (HTTP ${status}): ${describe(body)}`);
    }
  }

  async check(phone: string, code: string) {
    const { status, body } = await this.post('/verify-otp', { phone, otp: code });
    // A wrong or expired code comes back either as status: false or as HTTP 422.
    if (status === 422) return false;
    if (status < 200 || status >= 300) throw new Error(`Authentica could not check the code (HTTP ${status}): ${describe(body)}`);
    return body.status === true;
  }

  private async post(path: string, payload: Record<string, unknown>) {
    const response = await fetch(`${AUTHENTICA_BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Authorization': this.apiKey },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(AUTHENTICA_TIMEOUT_MS),
      // The key must never follow a redirect to another host.
      redirect: 'manual',
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
    } catch {
      // Not JSON: the status alone decides.
    }
    return { status: response.status, body };
  }
}

/** The provider's message only, never the request, so no phone number or code reaches the log. */
function describe(body: Record<string, unknown>): string {
  const errors = Array.isArray(body.errors) ? (body.errors as unknown[]) : [];
  const messages = errors
    .map((item) => (item && typeof item === 'object' ? (item as Record<string, unknown>).message : undefined))
    .filter((m): m is string => typeof m === 'string');
  if (typeof body.message === 'string') messages.unshift(body.message);
  return messages.length > 0 ? messages.join('; ').slice(0, 200) : 'no message';
}
