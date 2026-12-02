import { Injectable, Logger } from '@nestjs/common';

export const SMS_SENDER = Symbol('SMS_SENDER');

export interface SmsSender {
  send(phone: string, text: string): Promise<void>;
}

/**
 * Development only (the env schema refuses it in production): prints the
 * message to the server console instead of sending it. Codes never appear in
 * API responses.
 */
@Injectable()
export class ConsoleSmsSender implements SmsSender {
  private readonly logger = new Logger('SMS');

  async send(phone: string, text: string) {
    this.logger.warn(`[dev SMS to ${phone}] ${text}`);
  }
}
