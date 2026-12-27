import ExcelJS from "exceljs";
import { basename, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReportsService } from "./reports.service";
import type { ProjectReportError, ProjectReportInput, ProjectReportPlacement } from "./report-workbook";

// Real ReportsService, reservation loop, workbook builder, ExcelJS serialization,
// redaction and policy predicates. Only DB and filesystem boundaries are doubles.
const io = vi.hoisted(() => ({
  mkdir: vi.fn(), open: vi.fn(), close: vi.fn(), unlink: vi.fn(), writeFile: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({ mkdir: io.mkdir, open: io.open, unlink: io.unlink }));
vi.mock("./report-workbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./report-workbook")>();
  return {
    ...actual,
    buildProjectReportWorkbook: (input: ProjectReportInput) => {
      const built = actual.buildProjectReportWorkbook(input);
      built.workbook.xlsx.writeFile = (path: string) => io.writeFile(path, built.workbook);
      return built;
    },
  };
});

type XlsxBytes = Awaited<ReturnType<ExcelJS.Workbook["xlsx"]["writeBuffer"]>>;
type ReadPlacement = ProjectReportPlacement & {
  id: string;
  status: string;
  publicLinkClass: string | null;
  publicLinkReason: string | null;
  publicLinkVerifiedAt: Date | null;
  targetLink: { url: string; anchor: string | null } | null;
  site: { domain: string; url: string };
};
const NOW = 1789300800000;
const directory = resolve("synthetic-report-directory");
let files: Map<string, XlsxBytes | string>;

// Persisted read-model projections can have missing profile/target metadata.
// Canonical evidence always has a target relation; its path is covered by the
// existing reports.service.test.ts rather than inventing a targetless canonical row.
function accepted(overrides: Partial<ReadPlacement> = {}): ReadPlacement {
  const placedAt = overrides.placedAt ?? new Date("2026-09-11T10:00:00.000Z");
  return {
    id: "persisted-strict-early", status: "succeeded", placedAt,
    placedUrl: "https://repeat.example/early", profileUrl: null,
    anchor: null, fallbackAction: "none", publicLinkClass: "strict_dofollow",
    publicLinkReason: "verified",
    publicLinkVerifiedAt: placedAt,
    targetLink: { url: "https://target.example/selected", anchor: "Chosen anchor" },
    site: { domain: "repeat.example", url: "https://repeat.example/" },
    ...overrides,
  };
}

function error(message: string, day: number, site: ProjectReportError["site"] = { domain: "failed.example" }): ProjectReportError {
  return { stage: "publish", message, type: "runtime", createdAt: new Date(`2026-09-${day}T10:00:00.000Z`), site };
}

function harness() {
  const project = {
    id: "project-1", number: "P-1", targetUrl: "https://target.example/",
    requiredLinks: 1, placementPolicy: "strict_only", errors: [] as ProjectReportError[],
  };
  const records: Array<Record<string, unknown> & { id: string }> = [];
  const prisma = {
    project: { findUnique: vi.fn().mockResolvedValue(project) },
    report: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const record = { id: `report-${records.length + 1}`, ...data };
        records.push(record);
        return record;
      }),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => records.find((record) => record.id === where.id) ?? null),
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
  const reads = { list: vi.fn().mockResolvedValue([]), canonicalFailures: vi.fn().mockResolvedValue([]) };
  const service = new ReportsService(prisma as never, reads as never, { get: vi.fn(() => directory) } as never);
  return { project, prisma, reads, service, records };
}

async function readWorkbook(path: string) {
  const bytes = files.get(path);
  if (!bytes || typeof bytes === "string") throw new Error("Expected serialized XLSX bytes, not a filesystem sentinel");
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  return workbook;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  files = new Map();
  io.mkdir.mockResolvedValue(undefined);
  io.close.mockResolvedValue(undefined);
  // Emulate exclusive creation atomically, without implementing name selection.
  io.open.mockImplementation(async (path: string, flags: string) => {
    expect(flags).toBe("wx");
    if (files.has(path)) throw Object.assign(new Error("Synthetic existing file"), { code: "EEXIST" });
    files.set(path, "reserved");
    return { close: io.close };
  });
  io.unlink.mockImplementation(async (path: string) => { files.delete(path); });
  io.writeFile.mockImplementation(async (path: string, workbook: ExcelJS.Workbook) => {
    files.set(path, await workbook.xlsx.writeBuffer());
  });
});
afterEach(() => vi.restoreAllMocks());

describe("report service workbook and lifecycle contracts", () => {
  it.each([
    { policy: "strict_only", count: 2, sites: 1, fallbacks: 0, urls: ["https://repeat.example/early", "https://repeat.example/late"] },
    { policy: "allow_placement_only", count: 4, sites: 3, fallbacks: 1, urls: ["https://repeat.example/early", "https://nofollow.example/post", "https://nonindex.example/post", "https://repeat.example/late"] },
  ])("keeps $policy selection, summary units, error ties and target fallbacks", async ({ policy, count, sites, fallbacks, urls }) => {
    const h = harness();
    h.project.placementPolicy = policy;
    h.project.requiredLinks = 5;
    const placements = [
      accepted({ id: "persisted-strict-late", placedAt: new Date("2026-09-13T10:00:00.000Z"), placedUrl: "https://repeat.example/late", anchor: "0" }),
      accepted({ id: "persisted-nonindex", placedAt: new Date("2026-09-12T11:00:00.000Z"), placedUrl: "https://nonindex.example/post", site: { domain: "nonindex.example", url: "https://nonindex.example/" }, publicLinkClass: "non_indexable" }),
      accepted({ id: "persisted-nofollow", placedAt: new Date("2026-09-12T10:00:00.000Z"), placedUrl: "https://nofollow.example/post", site: { domain: "nofollow.example", url: "https://nofollow.example/" }, publicLinkClass: "public_nofollow", fallbackAction: "plain_url", targetLink: null }),
      accepted(),
      accepted({ id: "historical", publicLinkReason: "Backfilled from exact historical placement" }),
      accepted({ id: "unverified", publicLinkVerifiedAt: null }),
      accepted({ id: "private", publicLinkClass: null, publicLinkReason: "placement_persisted_private_or_not_rendered; surface=about" }),
      accepted({ id: "harness", site: { domain: "demo-vps-smoke.local", url: "https://demo-vps-smoke.local/" } }),
    ];
    h.project.errors = [error("legacy-late", 13, null), error("legacy-tie", 12)];
    const canonicalErrors = [error("canonical-early", 11), error("canonical-tie", 12), error("harness-error", 10, { domain: "demo-vps-smoke.local" })]
      .map((row) => ({ ...row, stage: "LOGIN", type: "canonical" }));
    h.reads.list.mockResolvedValue(placements);
    h.reads.canonicalFailures.mockResolvedValue(canonicalErrors);
    const before = structuredClone({ project: h.project, placements, canonicalErrors });
    Object.freeze(placements);
    Object.freeze(h.project.errors);
    Object.freeze(canonicalErrors);
    const report = await h.service.createProjectReport(h.project.id, "operator");
    expect(h.prisma.project.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: h.project.id }, include: { errors: { include: { site: true } } } });
    expect(h.reads.list).toHaveBeenCalledExactlyOnceWith(h.project.id);
    expect(h.reads.canonicalFailures).toHaveBeenCalledExactlyOnceWith(h.project.id);
    const expectedSummary = { requiredLinks: 5, completedLinks: count, successfulSites: sites, failedSites: 1, fallbackPlainUrlCount: fallbacks, activeTotal: count, publicVerifiedCount: count, persistedProfileCount: 0, failedCount: 4, incomplete: true };
    expect(report.summary).toEqual(expectedSummary);
    expect(h.prisma.report.create).toHaveBeenCalledExactlyOnceWith({ data: { projectId: h.project.id, createdBy: "operator", format: "xlsx", filePath: report.filePath, summary: expectedSummary } });
    const workbook = await readWorkbook(report.filePath);
    const main = workbook.getWorksheet("Лист1")!;
    expect(main.rowCount).toBe(count + 1);
    urls.forEach((url, index) => expect(main.getRow(index + 2).getCell(2).text).toBe(url));
    expect(main.getCell("C2").text).toBe("https://target.example/selected");
    expect(main.getCell("D2").text).toBe("Chosen anchor");
    expect(main.getRow(count + 1).getCell(4).text).toBe("0");
    if (policy === "allow_placement_only") {
      expect(main.getCell("C3").text).toBe(h.project.targetUrl);
      expect(main.getCell("D3").text).toBe(h.project.targetUrl);
    }
    expect(workbook.getWorksheet("Summary")!.getCell("B5").value).toBe(count);
    expect(workbook.getWorksheet("Summary")!.getCell("B6").value).toBe(sites);
    expect(workbook.getWorksheet("Summary")!.getCell("B11").value).toBe(4);
    const failed = workbook.getWorksheet("Unsuccessful sites")!;
    expect([2, 3, 4, 5].map((row) => failed.getRow(row).getCell(4).text)).toEqual(["canonical-early", "legacy-tie", "canonical-tie", "legacy-late"]);
    expect(failed.getCell("B5").text).toBe("");
    expect({ project: h.project, placements, canonicalErrors }).toEqual(before);
  });

  it("reserves distinct names concurrently and keeps each serialized workbook with its DB record", async () => {
    const h = harness();
    const existing = join(directory, `project-P-1-${NOW}.xlsx`);
    files.set(existing, "pre-existing report bytes");
    let ordinal = 0;
    h.reads.list.mockImplementation(async () => [accepted({ anchor: `operator-${ordinal++}` })]);
    const reports = await Promise.all(Array.from({ length: 4 }, (_, index) => h.service.createProjectReport(h.project.id, `operator-${index}`)));
    expect(new Set(reports.map((report) => report.filePath)).size).toBe(4);
    expect(files.size).toBe(5);
    expect(files.get(existing)).toBe("pre-existing report bytes");
    for (const report of reports) {
      const workbook = await readWorkbook(report.filePath);
      expect(workbook.getWorksheet("Лист1")!.getCell("D2").text).toBe(report.createdBy);
      expect(workbook.getWorksheet("Summary")!.getCell("B5").value).toBe(1);
      expect(report.summary).toMatchObject({ completedLinks: 1, successfulSites: 1, publicVerifiedCount: 1, incomplete: false });
      expect((await h.service.getDownload(report.id)).filePath).toBe(report.filePath);
    }
    expect(io.unlink).not.toHaveBeenCalled();
  });

  it.each([false, true])("cleans up only its partial write, preserving the write error (cleanup failure: %s)", async (cleanupFails) => {
    const h = harness();
    const existing = join(directory, `project-P-1-${NOW}.xlsx`);
    const reserved = join(directory, `project-P-1-${NOW}-1.xlsx`);
    files.set(existing, "pre-existing report bytes");
    const failure = new Error("Synthetic partial write failure");
    io.writeFile.mockImplementationOnce(async (path: string) => { files.set(path, "partial"); throw failure; });
    if (cleanupFails) io.unlink.mockRejectedValueOnce(new Error("Synthetic unlink failure"));
    await expect(h.service.createProjectReport(h.project.id)).rejects.toBe(failure);
    expect(io.unlink).toHaveBeenCalledExactlyOnceWith(reserved);
    expect(files.get(existing)).toBe("pre-existing report bytes");
    expect(files.has(reserved)).toBe(cleanupFails);
    expect(h.prisma.report.create).not.toHaveBeenCalled();
  });

  it("cleans up a reservation close failure before writing or persisting a report", async () => {
    const h = harness();
    const failure = Object.assign(new Error("Synthetic close failure"), { code: "EIO" });
    io.close.mockRejectedValueOnce(failure);
    await expect(h.service.createProjectReport(h.project.id)).rejects.toBe(failure);
    expect(files.size).toBe(0);
    expect(io.writeFile).not.toHaveBeenCalled();
    expect(h.prisma.report.create).not.toHaveBeenCalled();
  });

  it("retains the completed file on ambiguous database failure and preserves that exception", async () => {
    const h = harness();
    const failure = new Error("Synthetic database response lost");
    h.prisma.report.create.mockRejectedValueOnce(failure);
    await expect(h.service.createProjectReport(h.project.id)).rejects.toBe(failure);
    const path = join(directory, `project-P-1-${NOW}.xlsx`);
    expect((await readWorkbook(path)).getWorksheet("Summary")!.getCell("B5").value).toBe(0);
    expect(h.prisma.report.create).toHaveBeenCalledOnce();
    expect(io.unlink).not.toHaveBeenCalled();
  });

  it("keeps project-number sanitization confined to the filename", async () => {
    const h = harness();
    h.project.number = "../../0\\folder: name";
    const report = await h.service.createProjectReport(h.project.id);
    expect(basename(report.filePath)).toBe(`project-_0_folder_name-${NOW}.xlsx`);
    expect(report.filePath).toBe(join(directory, basename(report.filePath)));
    expect((await readWorkbook(report.filePath)).getWorksheet("Summary")!.getCell("B2").text).toBe(h.project.number);
  });

  it("keeps list filtering, order and public relation selection unchanged", async () => {
    const h = harness();
    await expect(h.service.list()).resolves.toEqual([]);
    expect(h.prisma.report.findMany).toHaveBeenLastCalledWith({
      where: { NOT: { project: { jobs: { some: { selectionReason: { startsWith: "scenario_smoke:" } } } } } },
      orderBy: { createdAt: "desc" }, include: { project: true, user: { select: { id: true, email: true } } },
    });
    await h.service.list(true);
    expect(h.prisma.report.findMany).toHaveBeenLastCalledWith({ where: {}, orderBy: { createdAt: "desc" }, include: { project: true, user: { select: { id: true, email: true } } } });
  });

  it("refuses traversal and sibling-prefix download paths without deleting any file", async () => {
    const h = harness();
    for (const path of [join(directory, "../outside.xlsx"), join(`${directory}-sibling`, "outside.xlsx")]) {
      h.prisma.report.findUnique.mockResolvedValueOnce({ id: "unsafe", filePath: path });
      await expect(h.service.getDownload("unsafe")).rejects.toThrow("Report file not found");
    }
    await expect(h.service.getDownload("missing")).rejects.toThrow("Report not found");
    expect(io.unlink).not.toHaveBeenCalled();
  });

  it("does not touch files for a missing project or failed placement read", async () => {
    const h = harness();
    h.prisma.project.findUnique.mockResolvedValueOnce(null);
    await expect(h.service.createProjectReport("missing")).rejects.toThrow("Project not found");
    expect(h.reads.list).not.toHaveBeenCalled();
    const failure = new Error("Synthetic placement read failure");
    h.reads.list.mockRejectedValueOnce(failure);
    await expect(h.service.createProjectReport(h.project.id)).rejects.toBe(failure);
    expect(io.mkdir).not.toHaveBeenCalled();
    expect(io.open).not.toHaveBeenCalled();
    expect(io.writeFile).not.toHaveBeenCalled();
    expect(h.prisma.report.create).not.toHaveBeenCalled();
  });
});
