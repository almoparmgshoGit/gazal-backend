import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { parseId } from '../common/schemas.js';
import { FilesService } from './files.service.js';

const uploadBody = z.strictObject({
  purpose: z.enum(['avatar', 'provider_cover', 'provider_gallery', 'provider_document', 'chat_attachment', 'banner', 'category_image']),
  bookingId: z.uuid().optional(),
});

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
};

@Controller('files')
export class FilesController {
  constructor(private readonly files: FilesService) {}

  @Post()
  @Can.Anyone()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      // Hard caps on the multipart parser itself: one file, few small fields.
      limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 4, fieldSize: 256, parts: 6, headerPairs: 40 },
    }),
  )
  upload(
    @CurrentUser() user: AuthUser,
    @Body({ schema: uploadBody }) body: z.infer<typeof uploadBody>,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.files.upload(user, body.purpose, body.bookingId, file);
  }

  /**
   * Public images are cacheable; everything else is private. Served with
   * the stored (sniffed) type, `nosniff`, a sandbox CSP, and as an
   * attachment unless it's an image: an uploaded file can't run as a page.
   */
  @Get(':id')
  @Authenticate({ optional: true })
  @Can.Anyone()
  async download(@CurrentUser() user: AuthUser | null, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    const { file, isPublic, stream } = await this.files.open(user, parseId(id));
    const isImage = file.mimeType.startsWith('image/');
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader(
      'Content-Disposition',
      `${isImage ? 'inline' : 'attachment'}; filename="${file.id}.${EXT[file.mimeType] ?? 'bin'}"`,
    );
    res.setHeader('Cache-Control', isPublic ? 'public, max-age=86400, immutable' : 'private, no-store');
    return new StreamableFile(stream, { length: file.sizeBytes });
  }
}
