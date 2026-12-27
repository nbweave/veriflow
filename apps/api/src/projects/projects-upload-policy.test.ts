import { MAX_IMPORT_ROWS } from "../common/upload-policy";
import ExcelJS from "exceljs";
import { describe, expect, it, vi } from "vitest";
import { ProjectsService } from "./projects.service";

describe("ProjectsService brief upload policy", () => {
  it("rejects a sparse XLSX whose declared row range exceeds the import limit", async () => {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Brief");
    worksheet.getCell(`A${MAX_IMPORT_ROWS + 1}`).value = "out-of-range";
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const service = new ProjectsService(
      {} as never,
      { write: vi.fn() } as never,
      {} as never,
      {} as never,
    );

    await expect(service.importBriefXlsx(upload(buffer))).rejects.toThrow(`${MAX_IMPORT_ROWS} rows`);
  });
});

function upload(buffer: Buffer): Express.Multer.File {
  return {
    fieldname: "file",
    originalname: "brief.xlsx",
    encoding: "7bit",
    mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    size: buffer.length,
    buffer,
    stream: null as never,
    destination: "",
    filename: "",
    path: ""
  };
}
