import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { tmpdir } from "node:os";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import { isUsefulPlacementExampleUrl, parseLinkbuildingWorkbook } from "./linkbuilding-workbook";

let tempDir: string | undefined;

afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

describe("linkbuilding workbook parser", () => {
  it.each([
    "https://example.com/",
    "https://example.com/register",
    "https://example.com/profile.php?mode=register",
    "https://example.com/submit-a-tool",
    "https://example.com/submit-tool",
    "https://www.google.com/search?q=example"
  ])("rejects non-public placement examples: %s", (url) => {
    expect(isUsefulPlacementExampleUrl(url)).toBe(false);
  });

  it("normalizes workbook rows into deduplicated site candidates", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Бесплатные площадки",
        rows: [
          [
            "Все сайты позволяют оставить анкорную ссылку.",
            "DR",
            "Traffic",
            "Dof/Nof",
            "Тип ссылки",
            "Пример размещения",
            "Есть возможность оставлять анкорные ссылки",
            "Дополнение"
          ],
          ["Example.com", 72, 1200, "Dofollow", "профиль", "https://example.com/user/demo", "Да", "Profile notes"],
          ["deleted.example", 40, 100, "Dofollow", "удалено", "https://deleted.example/profile", "", ""],
          ["example.com", 81, 1500, "Nofollow", "статейная", "https://example.com/post/demo", "", "Better duplicate"]
        ]
      },
      {
        sheet: "Лист25",
        rows: [
          ["Тип ссылки", "Пример ссылки", "DR", "Traffic"],
          ["Сабмиты", "https://linktr.ee/example-project", 93, 6698810]
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);

    expect(result.skipped.deleted).toBe(1);
    expect(result.candidates.map((candidate) => candidate.domain)).toEqual(["linktr.ee", "example.com"]);
    expect(result.candidates.find((candidate) => candidate.domain === "example.com")).toEqual(
      expect.objectContaining({
        maxDr: 81,
        priority: 814,
        linkTypes: ["профиль", "статейная"],
        sourceSheets: ["Бесплатные площадки"]
      })
    );
    expect(result.candidates.find((candidate) => candidate.domain === "linktr.ee")).toEqual(
      expect.objectContaining({
        maxDr: 93,
        linkTypes: ["Сабмиты"],
        url: "https://linktr.ee/"
      })
    );
  });

  it("preserves the explicit normalized Sites schema", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Sites",
        rows: [
          [
            "url",
            "domain",
            "registration_url",
            "placement_url",
            "example_placement_url",
            "platform_type",
            "requires_email",
            "requires_proxy",
            "captcha_type",
            "notes"
          ],
          [
            "https://normalized.example/",
            "normalized.example",
            "https://normalized.example/register",
            "https://normalized.example/profile/edit",
            "https://normalized.example/users/demo",
            "профиль",
            "Нет",
            "Да",
            "hcaptcha",
            "Заполнить Website в профиле."
          ],
          [
            "https://removed.example/",
            "removed.example",
            "",
            "",
            "",
            "удалено",
            "",
            "",
            "",
            ""
          ]
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);

    expect(result.skipped.deleted).toBe(1);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toEqual(
      expect.objectContaining({
        domain: "normalized.example",
        url: "https://normalized.example/",
        linkTypes: ["профиль"],
        exampleUrls: ["https://normalized.example/users/demo"],
        registrationUrls: ["https://normalized.example/register"],
        placementUrls: ["https://normalized.example/profile/edit"],
        captchaTypes: ["hcaptcha"],
        requiresEmail: false,
        requiresProxy: true,
        requiresCaptcha: true,
        capabilityUnknowns: []
      })
    );
    expect(result.candidates[0]?.instructionTexts?.[0]).toContain("Registration URL: https://normalized.example/register");
    expect(result.candidates[0]?.instructionTexts?.[0]).toContain("Placement URL: https://normalized.example/profile/edit");
  });

  it("reads spreadsheet XML that uses a namespace prefix", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Sites",
        rows: [["url", "domain", "registration_url", "placement_url", "example_placement_url", "platform_type", "requires_email", "requires_proxy", "captcha_type", "notes"], ["https://prefixed.example/", "prefixed.example", "", "", "", "профиль", "", "", "", "ok"]]
      }
    ]);
    await prefixSpreadsheetXmlNamespaces(workbookPath);

    const result = await parseLinkbuildingWorkbook(workbookPath);

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({ domain: "prefixed.example", linkTypes: ["профиль"] });
  });

  it("rejects workbook XML document types before Excel parsing", async () => {
    const workbookPath = await createWorkbook([
      { sheet: "Sites", rows: [["url", "domain", "registration_url", "placement_url", "example_placement_url", "platform_type", "requires_email", "requires_proxy", "captcha_type", "notes"], ["https://safe.example/", "safe.example", "", "", "", "профиль", "", "", "", "ok"]] }
    ]);
    const archive = await JSZip.loadAsync(await readFile(workbookPath));
    const workbookXml = await archive.file("xl/workbook.xml")!.async("string");
    archive.file("xl/workbook.xml", `<!DOCTYPE workbook [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${workbookXml}`);
    await writeFile(workbookPath, await archive.generateAsync({ type: "nodebuffer" }));

    await expect(parseLinkbuildingWorkbook(workbookPath)).rejects.toThrow("document types and entities are forbidden");
  });

  it("keeps a placement route separate from public placement evidence", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Sites",
        rows: [
          ["url", "domain", "registration_url", "placement_url", "example_placement_url", "platform_type", "requires_email", "requires_proxy", "captcha_type", "notes"],
          ["https://routes.example/", "routes.example", "https://routes.example/register", "https://routes.example/profile/edit", "", "профиль", "Да", "Нет", "", "Заполнить профиль."]
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);

    expect(result.candidates[0]?.placementUrls).toEqual(["https://routes.example/profile/edit"]);
    expect(result.candidates[0]?.exampleUrls).toEqual([]);
  });

  it("treats the normalized domain as authoritative and rejects cross-site routes", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Sites",
        rows: [
          ["url", "domain", "registration_url", "placement_url", "example_placement_url", "platform_type", "requires_email", "requires_proxy", "captcha_type", "notes"],
          ["https://victim.example/", "victim.example", "https://attacker.example/register", "", "https://victim.example/users/demo", "профиль", "", "", "", "ok"],
          ["https://other.example/", "authoritative.example", "", "", "https://authoritative.example/users/demo", "профиль", "", "", "", "ok"],
          ["https://fallback.example/", "not a domain", "", "", "https://fallback.example/users/demo", "профиль", "", "", "", "ok"]
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);

    expect(result.candidates).toEqual([]);
    expect(result.skipped.invalidDomain).toBe(3);
  });

  it("does not turn an explicit no-captcha marker into a CAPTCHA requirement", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Sites",
        rows: [
          ["url", "domain", "registration_url", "placement_url", "example_placement_url", "platform_type", "requires_email", "requires_proxy", "captcha_type", "notes"],
          ["https://no-captcha.example/", "no-captcha.example", "", "", "", "профиль", "", "", "none", "No CAPTCHA is used."]
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);

    expect(result.candidates[0]?.requiresCaptcha).toBe(false);
    expect(result.candidates[0]?.captchaTypes).toEqual([]);
    expect(result.candidates[0]?.capabilityUnknowns).toEqual(["requiresEmail", "requiresProxy"]);
  });

  it("accepts punycode TLDs without accepting path-smashed hostnames", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Sites",
        rows: [
          ["url", "domain", "registration_url", "placement_url", "example_placement_url", "platform_type", "requires_email", "requires_proxy", "captcha_type", "notes"],
          ["https://xn--xnh1aafjhelcc6a-fu9h.xn--xnp1ai-xg0c/", "xn--xnh1aafjhelcc6a-fu9h.xn--xnp1ai-xg0c", "", "", "", "профиль", "", "", "", "ok"],
          ["https://groups.google.commy-groups/", "groups.google.commy-groups", "", "", "https://groups.google.com/my-groups", "профиль", "", "", "", "broken path"]
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);

    expect(result.candidates.map((candidate) => candidate.domain)).toEqual(["xn--xnh1aafjhelcc6a-fu9h.xn--xnp1ai-xg0c"]);
    expect(result.skipped.invalidDomain).toBe(1);
  });

  it("filters by sheet, type and minimum DR", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Блог Сайты",
        rows: [
          ["Все сайты позволяют оставить анкорную ссылку.", "DR", "Dof/Nof", "Тип ссылки", "Пример размещения"],
          ["blog.example", 40, "Dofollow", "статейная", "https://blog.example/post"],
          ["strong.example", 80, "Dofollow", "статейная", "https://strong.example/post"]
        ]
      },
      {
        sheet: "EDU Сайты",
        rows: [["Все сайты позволяют оставить анкорную ссылку.", "DR", "Dof/Nof", "Тип ссылки"], ["edu.example", 90, "Dofollow", "профиль"]]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath, {
      includeSheets: ["Блог Сайты"],
      includeTypes: ["статейная"],
      minDr: 50
    });

    expect(result.candidates.map((candidate) => candidate.domain)).toEqual(["strong.example"]);
    expect(result.skipped.sheetFiltered).toBe(1);
    expect(result.skipped.minDr).toBe(1);
  });

  it("imports SEO evidence and operator columns without confusing them with instructions", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Бесплатные площадки",
        rows: [
          [
            "Все сайты позволяют оставить анкорную ссылку.",
            "DR",
            "Traffic",
            "Dof/Nof",
            "Тип ссылки",
            "Пример размещения",
            "Есть возможность оставлять анкорные ссылки",
            "Дополнение",
            "Страниц профилей в индексе",
            "Referring domains",
            "Linked domains",
            "Соотношение",
            "Проблема",
            "Комментарий"
          ],
          [
            "metrics.example",
            77,
            123456,
            "Dofollow",
            "профиль",
            "https://metrics.example/users/demo",
            "Да",
            "Регистрируемся и заполняем Website в профиле.",
            900,
            1200,
            300,
            4,
            "Требуется проверка",
            "Приоритетная площадка"
          ]
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);
    expect(result.candidates[0]).toEqual(
      expect.objectContaining({
        maxTraffic: 123456,
        maxIndexedProfilePages: 900,
        maxReferringDomains: 1200,
        maxLinkedDomains: 300,
        maxOutboundRatio: 4,
        instructionTexts: ["Регистрируемся и заполняем Website в профиле."],
        problems: ["Требуется проверка"],
        comments: ["Приоритетная площадка"]
      })
    );
    expect(result.candidates[0]?.notes).toContain("maxIndexedProfilePages=900");
    expect(result.candidates[0]?.notes).toContain("problems=Требуется проверка");
  });

  it("imports headerless list rows and instruction sheet notes", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Лист29",
        rows: [
          ["Бесплатная база качественных ссылок"],
          ["Важно!"],
          ["1. Проверяйте ссылки"],
          ["design-fixture-b.example", 71, "", "Nofollow", "Профиль"],
          ["forum.singaporeexpats.com", 71, "", "Dofollow", "Профиль"]
        ]
      },
      {
        sheet: "Инструкции",
        rows: [
          [
            "design-fixture-b.example",
            "Проходим регистрацию, заполняем профиль и ставим ссылку в Website. Пример: https://design-fixture-b.example/users/demo"
          ]
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);
    const graphicmama = result.candidates.find((candidate) => candidate.domain === "design-fixture-b.example");

    expect(result.instructionRows).toHaveLength(1);
    expect(result.candidates.map((candidate) => candidate.domain)).toContain("forum.singaporeexpats.com");
    expect(graphicmama).toEqual(
      expect.objectContaining({
        maxDr: 71,
        linkTypes: ["Профиль"],
        sourceSheets: ["Лист29", "Инструкции"]
      })
    );
    expect(graphicmama?.notes).toContain("Instruction:");
    expect(graphicmama?.exampleUrls).toContain("https://design-fixture-b.example/users/demo");
  });

  it("preserves full instruction text when WPS stores multiple hyperlinks as nested rich text", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Инструкции",
        rows: [["CommentsA.com", "placeholder"]],
        cellValues: [
          {
            cell: "B1",
            value: {
              text: {
                richText: [
                  { text: "Регистрация: " },
                  { text: "https://comments-fixture-a.example/profile/signup/" },
                  { text: ". Редактировать профиль: " },
                  { text: "https://comments-fixture-a.example/home/settings/profile/" },
                  { text: ". Пример: https://comments-fixture-a.example/by/demo/about/" }
                ]
              },
              hyperlink: "https://comments-fixture-a.example/profile/signup/"
            }
          }
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);
    expect(result.instructionRows[0]?.notes).toContain("Редактировать профиль");
    expect(result.candidates[0]?.instructionTexts?.[0]).toContain("https://comments-fixture-a.example/home/settings/profile/");
    expect(result.candidates[0]?.exampleUrls).toEqual(["https://comments-fixture-a.example/by/demo/about/"]);
  });

  it("does not convert free-form workbook prose into capability booleans", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Бесплатные площадки",
        rows: [
          [
            "Все сайты позволяют оставить анкорную ссылку.",
            "DR",
            "Traffic",
            "Dof/Nof",
            "Тип ссылки",
            "Пример размещения",
            "Есть возможность оставлять анкорные ссылки",
            "Дополнение"
          ],
          [
            "plain.example",
            80,
            100,
            "Dofollow",
            "статейная",
            "https://plain.example/post",
            "Да",
            "Ссылка безанкорная, размещается только голый URL."
          ],
          [
            "plain.example",
            75,
            80,
            "Dofollow",
            "профиль",
            "https://plain.example/profile",
            "Да",
            "Generic duplicate row from a sheet header."
          ],
          [
            "anonymous.example",
            70,
            50,
            "Dofollow",
            "статейная",
            "https://anonymous.example/note",
            "Да",
            "На сайте не нужна регистрация, можно сразу публиковать материал."
          ],
          [
            "no-register.example",
            68,
            45,
            "Dofollow",
            "статейная",
            "https://no-register.example/post",
            "Да",
            "Никакой регистрации не требуется, публикуем контент со ссылкой."
          ],
          [
            "optional.example",
            65,
            40,
            "Dofollow",
            "профиль",
            "https://optional.example/profile",
            "Да",
            "Можно вставить нужный анкор или оставить линк безанкорным."
          ]
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);

    expect(result.candidates.find((candidate) => candidate.domain === "plain.example")).toEqual(
      expect.objectContaining({
        supportsAnchor: true,
        requiresEmail: true
      })
    );
    expect(result.candidates.find((candidate) => candidate.domain === "anonymous.example")).toEqual(
      expect.objectContaining({
        supportsAnchor: true,
        requiresEmail: true
      })
    );
    expect(result.candidates.find((candidate) => candidate.domain === "no-register.example")).toEqual(
      expect.objectContaining({
        supportsAnchor: true,
        requiresEmail: true
      })
    );
    expect(result.candidates.find((candidate) => candidate.domain === "optional.example")).toEqual(
      expect.objectContaining({
        supportsAnchor: true,
        requiresEmail: true
      })
    );
  });

  it("uses workbook colors and keeps only useful placement examples", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Бесплатные площадки",
        rows: [
          ["Все сайты позволяют оставить анкорную ссылку.", "DR", "Traffic", "Dof/Nof", "Тип ссылки", "Пример размещения"],
          ["duplicate.example", 70, 10, "Dofollow", "профиль", "https://duplicate.example/users/demo"],
          ["removed.example", 60, 10, "Dofollow", "профиль", "https://removed.example/profile/demo"],
          ["homepage.example", 50, 10, "Dofollow", "профиль", "https://homepage.example/"],
          ["search.example", 40, 10, "Dofollow", "профиль", "https://www.google.com/search?q=site%3Asearch.example"],
          ["submit.example", 30, 10, "Dofollow", "Сабмиты", "https://submit.example/add-listing"],
          ["camel.example", 20, 10, "Dofollow", "Сабмиты", "https://camel.example/addTool"],
          ["featured.example", 10, 10, "Dofollow", "Сабмиты", "https://featured.example/get-featured/#submit"]
        ],
        fills: [
          { cell: "A2", argb: "FF00FF00" },
          { cell: "A3", argb: "FFDD7E6B" }
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);
    const duplicate = result.candidates.find((candidate) => candidate.domain === "duplicate.example");

    expect(result.skipped.deleted).toBe(1);
    expect(duplicate).toMatchObject({
      exampleUrls: ["https://duplicate.example/users/demo"],
      exampleClasses: ["profile"],
      sourceDispositions: ["duplicate_source"]
    });
    expect(result.candidates.find((candidate) => candidate.domain === "homepage.example")?.exampleUrls).toEqual([]);
    expect(result.candidates.find((candidate) => candidate.domain === "search.example")?.exampleUrls).toEqual([]);
    expect(result.candidates.find((candidate) => candidate.domain === "submit.example")?.exampleUrls).toEqual([]);
    expect(result.candidates.find((candidate) => candidate.domain === "camel.example")?.exampleUrls).toEqual([]);
    expect(result.candidates.find((candidate) => candidate.domain === "featured.example")?.exampleUrls).toEqual([]);
  });

  it("records example-domain aliases without replacing the source domain", async () => {
    const workbookPath = await createWorkbook([
      {
        sheet: "Бесплатные площадки",
        rows: [
          ["Все сайты позволяют оставить анкорную ссылку.", "DR", "Traffic", "Dof/Nof", "Тип ссылки", "Пример размещения"],
          ["social.microsoft.com", 96, 10, "Nofollow", "профиль", "https://learn.microsoft.com/en-us/users/demo/"]
        ]
      }
    ]);

    const result = await parseLinkbuildingWorkbook(workbookPath);
    expect(result.candidates[0]).toMatchObject({
      domain: "social.microsoft.com",
      exampleDomains: ["learn.microsoft.com"],
      exampleClasses: ["profile"]
    });
  });
});

async function createWorkbook(
  sheets: Array<{
    sheet: string;
    rows: unknown[][];
    fills?: Array<{ cell: string; argb: string }>;
    cellValues?: Array<{ cell: string; value: unknown }>;
  }>
) {
  tempDir = await mkdtemp(join(tmpdir(), "veriflow-linkbuilding-"));
  const path = join(tempDir, "linkbuilding.xlsx");
  const workbook = new ExcelJS.Workbook();
  for (const sheetInput of sheets) {
    const worksheet = workbook.addWorksheet(sheetInput.sheet);
    for (const row of sheetInput.rows) worksheet.addRow(row);
    for (const cellValue of sheetInput.cellValues ?? []) worksheet.getCell(cellValue.cell).value = cellValue.value as ExcelJS.CellValue;
    for (const fill of sheetInput.fills ?? []) {
      worksheet.getCell(fill.cell).fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill.argb } };
    }
  }
  await workbook.xlsx.writeFile(path);
  return path;
}

async function prefixSpreadsheetXmlNamespaces(path: string) {
  const archive = await JSZip.loadAsync(await readFile(path));
  const spreadsheetXml = Object.keys(archive.files).filter((name) =>
    /^(?:xl\/workbook\.xml|xl\/styles\.xml|xl\/sharedStrings\.xml|xl\/worksheets\/[^/]+\.xml|xl\/tables\/[^/]+\.xml)$/i.test(name)
  );
  for (const name of spreadsheetXml) {
    const entry = archive.file(name);
    if (!entry) continue;
    const xml = await entry.async("string");
    if (!xml.includes('xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"')) continue;
    const prefixed = xml
      .replace('xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"', 'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"')
      .replace(/<(\/?)([A-Za-z][\w.-]*)(?=[\s/>])/g, "<$1x:$2");
    archive.file(name, prefixed);
  }
  for (const name of Object.keys(archive.files).filter((entryName) => /(?:^|\/)\_rels\/[^/]+\.rels$/i.test(entryName))) {
    const entry = archive.file(name);
    if (!entry) continue;
    const xml = await entry.async("string");
    const sourceDirectory = name === "_rels/.rels" ? "" : name.replace(/\/_rels\/[^/]+\.rels$/i, "");
    const absolute = xml.replace(/Target="(?!\/|[a-z]+:)([^"#?]+)([?#][^"]*)?"/gi, (_match, target: string, suffix: string | undefined) => {
      return `Target="/${posix.normalize(posix.join(sourceDirectory, target))}${suffix ?? ""}"`;
    });
    archive.file(name, absolute);
  }
  await writeFile(path, await archive.generateAsync({ type: "nodebuffer" }));
}
