import { BadRequestException, PayloadTooLargeException, UnsupportedMediaTypeException } from "@nestjs/common";
import { basename } from "node:path";

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_XLSX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
export const MAX_XLSX_COMPRESSION_RATIO = 100;
export const MAX_XLSX_ENTRIES = 10_000;
export const MAX_IMPORT_ROWS = 100_000;

export const SINGLE_FILE_UPLOAD_OPTIONS = {
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
    fields: 1,
    parts: 2
  }
} as const;

const TEXT_MIME_TYPES = new Set([
  "text/plain",
  "text/csv",
  "application/csv",
  "application/vnd.ms-excel",
  "application/octet-stream"
]);

const XLSX_MIME_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/zip",
  "application/octet-stream"
]);

export function requireTextUpload(file: Express.Multer.File | undefined, label: string): Express.Multer.File {
  requireUpload(file, label);
  if (!TEXT_MIME_TYPES.has(normalizeMime(file.mimetype))) {
    throw new UnsupportedMediaTypeException(`${label} must be a plain text or CSV file`);
  }
  if (file.buffer.includes(0)) {
    throw new UnsupportedMediaTypeException(`${label} contains binary data`);
  }
  return sanitizedUpload(file);
}

export function requireXlsxUpload(file: Express.Multer.File | undefined): Express.Multer.File {
  requireUpload(file, "XLSX file");
  if (!XLSX_MIME_TYPES.has(normalizeMime(file.mimetype))) {
    throw new UnsupportedMediaTypeException("XLSX file has an unsupported media type");
  }
  inspectZipEnvelope(file.buffer);
  return sanitizedUpload(file);
}

export function enforceImportRowLimit(count: number, label = "Import"): void {
  if (!Number.isSafeInteger(count) || count < 0) throw new BadRequestException(`${label} row count is invalid`);
  if (count > MAX_IMPORT_ROWS) {
    throw new PayloadTooLargeException(`${label} exceeds ${MAX_IMPORT_ROWS} rows`);
  }
}

function requireUpload(
  file: Express.Multer.File | undefined,
  label: string
): asserts file is Express.Multer.File {
  if (!file?.buffer?.length) throw new BadRequestException(`${label} is required in multipart field 'file'`);
  if (file.buffer.length > MAX_UPLOAD_BYTES) {
    throw new PayloadTooLargeException(`${label} exceeds ${MAX_UPLOAD_BYTES} bytes`);
  }
}

function sanitizedUpload(file: Express.Multer.File): Express.Multer.File {
  return { ...file, originalname: basename(file.originalname || "upload").slice(0, 255) };
}

function inspectZipEnvelope(buffer: Buffer): void {
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new UnsupportedMediaTypeException("XLSX file does not have a ZIP signature");
  }

  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0 || eocd + 22 > buffer.length) throw new BadRequestException("XLSX ZIP directory is invalid");
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount > MAX_XLSX_ENTRIES) throw new PayloadTooLargeException("XLSX contains too many ZIP entries");
  if (centralOffset + centralSize > eocd || centralOffset + centralSize > buffer.length) {
    throw new BadRequestException("XLSX ZIP directory is outside the archive bounds");
  }

  let cursor = centralOffset;
  let totalCompressed = 0;
  let totalUncompressed = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new BadRequestException("XLSX ZIP entry directory is invalid");
    }
    const compressed = buffer.readUInt32LE(cursor + 20);
    const uncompressed = buffer.readUInt32LE(cursor + 24);
    totalCompressed += compressed;
    totalUncompressed += uncompressed;
    if (totalUncompressed > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw new PayloadTooLargeException("XLSX uncompressed content exceeds 50 MiB");
    }
    if (uncompressed > 0 && (compressed === 0 || uncompressed / compressed > MAX_XLSX_COMPRESSION_RATIO)) {
      throw new PayloadTooLargeException("XLSX ZIP compression ratio exceeds the safety limit");
    }
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    cursor += 46 + nameLength + extraLength + commentLength;
    if (cursor > centralOffset + centralSize) throw new BadRequestException("XLSX ZIP directory is truncated");
  }
  if (entryCount === 0 || totalUncompressed === 0 || totalCompressed === 0) {
    throw new BadRequestException("XLSX ZIP archive is empty");
  }
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const minimum = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  return -1;
}

function normalizeMime(value: string | undefined): string {
  return (value || "application/octet-stream").split(";", 1)[0].trim().toLowerCase();
}
