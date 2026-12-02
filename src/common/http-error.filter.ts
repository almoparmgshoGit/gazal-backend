import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { pgErrorCode } from '../db/database.js';

/**
 * One error body for the whole API: `{ statusCode, message, requestId }`.
 * Unexpected errors are logged server-side with the request id and answered
 * with a generic 500: no stack traces, SQL, file paths or driver messages
 * ever reach the client.
 */
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpError');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const requestId = res.getHeader('X-Request-Id');

    if (res.headersSent) return;

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      let message: string | string[] =
        typeof body === 'string' ? body : ((body as { message?: string | string[] }).message ?? exception.message);
      const code = typeof body === 'object' ? (body as { code?: string }).code : undefined;
      if (status >= 500) {
        this.logger.error({ msg: 'HTTP 5xx', status, path: req.path, requestId, error: describe(exception) });
        message = 'Internal server error';
      }
      res.status(status).json({ statusCode: status, ...(code && { code }), message, requestId });
      return;
    }

    // body-parser errors (malformed JSON, too large) carry a status but aren't HttpExceptions.
    const parserStatus = (exception as { status?: unknown; type?: unknown })?.status;
    if (typeof parserStatus === 'number' && parserStatus >= 400 && parserStatus < 500) {
      res.status(parserStatus).json({
        statusCode: parserStatus,
        message: parserStatus === 413 ? 'Request body too large' : 'Malformed request body',
        requestId,
      });
      return;
    }

    // Transient database conditions are retryable, not server bugs: say so without details.
    const pgCode = pgErrorCode(exception);
    const transient = pgCode && TRANSIENT_PG[pgCode];
    if (transient) {
      this.logger.warn({ msg: 'Transient database error', pgCode, path: req.path, requestId });
      res.setHeader('Retry-After', '2');
      res.status(transient).json({ statusCode: transient, message: 'Busy, please retry', requestId });
      return;
    }

    this.logger.error({ msg: 'Unhandled error', path: req.path, method: req.method, requestId, error: describe(exception) });
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
      requestId,
    });
  }
}

/** statement/lock timeouts and pool exhaustion → 503; serialization failures and deadlocks → 409. */
const TRANSIENT_PG: Record<string, number> = { '57014': 503, '55P03': 503, '53300': 503, '40001': 409, '40P01': 409 };

/** Server-side only: the error and its cause chain (Drizzle wraps the driver's error). */
function describe(error: unknown) {
  if (!(error instanceof Error)) return { value: String(error) };
  const causes: string[] = [];
  for (let c = error.cause, depth = 0; c && depth < 4; c = (c as Error).cause, depth++) {
    causes.push(c instanceof Error ? `${c.name}: ${c.message}` : JSON.stringify(c));
  }
  return { name: error.name, message: error.message, causes, stack: error.stack };
}
