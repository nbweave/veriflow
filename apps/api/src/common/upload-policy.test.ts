import { describe, expect, it } from "vitest";
import {
  MAX_IMPORT_ROWS,
  MAX_UPLOAD_BYTES,
  SINGLE_FILE_UPLOAD_OPTIONS,
  enforceImportRowLimit,
  requireTextUpload,
  requireXlsxUpload
} from "./upload-policy";

describe("upload policy", () => {
  it("allows one uploaded file plus one browser form field", () => {
    expect(SINGLE_FILE_UPLOAD_OPTIONS.limits).toMatchObject({
      files: 1,
      fields: 1,
      parts: 2
    });
  });

  it("rejects binary content disguised as text", () => {
    expect(() => requireTextUpload(upload(Buffer.from([0x61, 0, 0x62]), "text/csv"), "CSV file")).toThrow(
      "contains binary data"
    );
  });

  it("sanitizes the client-provided source filename", () => {
    const result = requireTextUpload(upload(Buffer.from("a,b\n1,2"), "text/csv", "../../secret.csv"), "CSV file");
    expect(result.originalname).toBe("secret.csv");
  });

  it("rejects a fake XLSX before ExcelJS parses it", () => {
    expect(() => requireXlsxUpload(upload(Buffer.from("not-a-zip"), "application/octet-stream", "brief.xlsx"))).toThrow(
      "ZIP signature"
    );
  });

  it("rejects oversized files and ZIP expansion bombs before parsing", () => {
    expect(() => requireTextUpload(upload(Buffer.alloc(MAX_UPLOAD_BYTES + 1), "text/plain"), "Text file"))
      .toThrow("exceeds");
    expect(() => requireXlsxUpload(upload(zipBombEnvelope(), "application/octet-stream", "brief.xlsx")))
      .toThrow("compression ratio");
  });

  it("enforces the global import row limit", () => {
    expect(() => enforceImportRowLimit(MAX_IMPORT_ROWS + 1)).toThrow(`${MAX_IMPORT_ROWS} rows`);
    expect(() => enforceImportRowLimit(MAX_IMPORT_ROWS)).not.toThrow();
  });
});

function upload(buffer: Buffer, mimetype = "text/plain", originalname = "input.txt"): Express.Multer.File {
  return {
    fieldname: "file",
    originalname,
    encoding: "7bit",
    mimetype,
    size: buffer.length,
    buffer,
    stream: null as never,
    destination: "",
    filename: "",
    path: ""
  };
}

function zipBombEnvelope() {
  const buffer = Buffer.alloc(72);
  buffer.writeUInt32LE(0x04034b50, 0);
  buffer.writeUInt32LE(0x02014b50, 4);
  buffer.writeUInt32LE(1, 24);
  buffer.writeUInt32LE(1_000, 28);
  buffer.writeUInt32LE(0x06054b50, 50);
  buffer.writeUInt16LE(1, 60);
  buffer.writeUInt32LE(46, 62);
  buffer.writeUInt32LE(4, 66);
  return buffer;
}
