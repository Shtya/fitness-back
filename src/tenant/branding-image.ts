import { BadRequestException } from '@nestjs/common';

export const BRANDING_IMAGE_MAX_BYTES = 3 * 1024 * 1024;

/** Extension from the file's own bytes. The name and MIME type sent by the browser are not trusted. */
export function detectImageExtension(buffer: Buffer): 'png' | 'jpg' | 'webp' | 'gif' | null {
  if (!buffer || buffer.length < 12) return null;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (/^GIF8[79]a$/.test(buffer.toString('latin1', 0, 6))) return 'gif';
  return null;
}

export function assertBrandingImage(file?: { buffer?: Buffer; size?: number }) {
  if (!file?.buffer?.length) throw new BadRequestException('File required');
  if (file.buffer.length > BRANDING_IMAGE_MAX_BYTES) throw new BadRequestException('Image is larger than 3 MB');
  const ext = detectImageExtension(file.buffer);
  if (!ext) throw new BadRequestException('Only PNG, JPG, WEBP or GIF images are allowed');
  return ext;
}
