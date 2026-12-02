import { createReadStream } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, gt, sql } from 'drizzle-orm';
import { ENV, type Env } from '../config/env.js';
import { sha256 } from '../common/crypto.util.js';
import { BookingAccessService } from '../bookings/booking-access.service.js';
import type { Database, DbOrTx } from '../db/database.js';
import { files } from '../db/schema.js';
import { type AuthUser, hasPermission } from '../auth/auth-user.js';
import { detectFileType, type DetectedType } from './file-sniff.js';

export type FilePurpose = (typeof files.$inferSelect)['purpose'];

const RULES: Record<FilePurpose, { kinds: DetectedType['kind'][]; maxBytes: number; isPublic: boolean }> = {
  avatar: { kinds: ['image'], maxBytes: 5 * 1024 * 1024, isPublic: true },
  provider_cover: { kinds: ['image'], maxBytes: 5 * 1024 * 1024, isPublic: true },
  provider_gallery: { kinds: ['image'], maxBytes: 5 * 1024 * 1024, isPublic: true },
  provider_document: { kinds: ['pdf', 'image'], maxBytes: 10 * 1024 * 1024, isPublic: false },
  chat_attachment: { kinds: ['pdf', 'image', 'audio'], maxBytes: 10 * 1024 * 1024, isPublic: false },
  /** App banners (gazal-83): public images, uploaded only by staff who can manage banners. */
  banner: { kinds: ['image'], maxBytes: 5 * 1024 * 1024, isPublic: true },
  /** Category pictures: public images, uploaded only by staff who can manage categories. */
  category_image: { kinds: ['image'], maxBytes: 5 * 1024 * 1024, isPublic: true },
};
const MAX_UPLOADS_PER_DAY = 200;

@Injectable()
export class FilesService implements OnModuleInit {
  private readonly root: string;

  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(ENV) env: Env,
    private readonly access: BookingAccessService,
  ) {
    this.root = path.resolve(env.UPLOAD_DIR);
  }

  async onModuleInit() {
    await mkdir(this.root, { recursive: true, mode: 0o750 });
  }

  async upload(user: AuthUser, purpose: FilePurpose, bookingId: string | undefined, file: Express.Multer.File | undefined) {
    if (!file?.buffer?.length) throw new BadRequestException(['file: is required']);
    if (purpose === 'banner' && !hasPermission(user, 'banners.manage')) throw new ForbiddenException();
    if (purpose === 'category_image' && !hasPermission(user, 'categories.manage')) throw new ForbiddenException();
    const rule = RULES[purpose];
    if (file.size > rule.maxBytes || file.buffer.length > rule.maxBytes) {
      throw new HttpException('File too large', HttpStatus.PAYLOAD_TOO_LARGE);
    }
    const type = detectFileType(file.buffer);
    if (!type || !rule.kinds.includes(type.kind)) throw new UnsupportedMediaTypeException('File type not allowed');

    if (purpose === 'chat_attachment') {
      if (!bookingId) throw new BadRequestException(['bookingId: is required for chat attachments']);
      // Same rule as open(): a worker without the chat permission can't attach files to the chat.
      const p = await this.access.requireParticipant(user.id, bookingId);
      if (p.role === 'worker' && !p.member.canMessageCustomer) throw new NotFoundException('Booking not found');
    } else if (bookingId) {
      throw new BadRequestException(['bookingId: only for chat attachments']);
    }

    const [{ recent }] = await this.db
      .select({ recent: sql<number>`count(*)::int` })
      .from(files)
      .where(and(eq(files.ownerUserId, user.id), gt(files.createdAt, sql`now() - interval '1 day'`)));
    if (recent >= MAX_UPLOADS_PER_DAY) throw new HttpException('Upload limit reached', HttpStatus.TOO_MANY_REQUESTS);

    const storageKey = `${randomUUID()}.${type.ext}`;
    const target = this.pathFor(storageKey);
    await writeFile(target, file.buffer, { flag: 'wx', mode: 0o640 });
    try {
      const [row] = await this.db
        .insert(files)
        .values({
          ownerUserId: user.id,
          purpose,
          bookingId: bookingId ?? null,
          storageKey,
          mimeType: type.mime,
          sizeBytes: file.buffer.length,
          sha256: sha256(file.buffer),
        })
        .returning({ id: files.id, mimeType: files.mimeType, sizeBytes: files.sizeBytes, purpose: files.purpose });
      return row;
    } catch (error) {
      await unlink(target).catch(() => undefined);
      throw error;
    }
  }

  /** Streams a file the caller may read; anything else is 404. */
  async open(user: AuthUser | null, id: string) {
    const [file] = await this.db.select().from(files).where(eq(files.id, id)).limit(1);
    if (!file) throw new NotFoundException();
    const rule = RULES[file.purpose];
    if (!rule.isPublic) {
      if (!user) throw new NotFoundException();
      let allowed: boolean;
      if (file.purpose === 'provider_document') {
        allowed = file.ownerUserId === user.id || hasPermission(user, 'providers.view') || hasPermission(user, 'applications.review');
      } else {
        // Chat attachments: the chat's participants only. A worker without the chat permission
        // can't read the conversation, so they can't fetch its files either.
        const p = file.bookingId ? await this.access.participant(user.id, file.bookingId) : null;
        allowed = !!p && (p.role !== 'worker' || p.member.canMessageCustomer);
      }
      if (!allowed) throw new NotFoundException();
    }
    return { file, isPublic: rule.isPublic, stream: createReadStream(this.pathFor(file.storageKey)) };
  }

  /** For linking: the file must be the caller's own, of the expected purpose (and booking). */
  async requireOwned(userId: string, fileId: string, purpose: FilePurpose, bookingId?: string, db: DbOrTx = this.db) {
    const [file] = await db
      .select({ id: files.id, mimeType: files.mimeType, bookingId: files.bookingId })
      .from(files)
      .where(and(eq(files.id, fileId), eq(files.ownerUserId, userId), eq(files.purpose, purpose)))
      .limit(1);
    if (!file || (bookingId !== undefined && file.bookingId !== bookingId)) {
      throw new BadRequestException(['fileId: unknown file']);
    }
    return file;
  }

  /** Resolves inside the upload root only: a key can never point elsewhere on disk. */
  private pathFor(storageKey: string) {
    if (!/^[0-9a-f-]{36}\.[a-z0-9]{2,4}$/.test(storageKey)) throw new NotFoundException();
    const resolved = path.resolve(this.root, storageKey);
    if (path.dirname(resolved) !== this.root) throw new NotFoundException();
    return resolved;
  }
}
