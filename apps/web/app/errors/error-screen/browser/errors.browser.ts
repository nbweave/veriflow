import type { Page } from "@playwright/test";
import { expect, rows, test, type Reply } from "./fixture";

const listPath = "/api/errors";
const diagnosisPath = (id: string) => `/api/site-checks/errors/${id}/diagnose`;
const artifactPath = (id: string, kind = "log") => `/api/errors/${id}/artifacts/${kind}`;
const row = (page: Page, id: "error-a" | "error-b") => page.locator("tbody tr").filter({ hasText: id === "error-a" ? "Synthetic error A" : "Synthetic error B" });
// CSS locator on purpose: a modal sheet may aria-hide the page, which would make role queries vacuous.
const diagnose = (page: Page, id: "error-a" | "error-b") => row(page, id).locator("button", { hasText: "Диагностика" });
const diagnoseButton = diagnose;
const refresh = (page: Page) => page.getByRole("button", { name: "Обновить", exact: true }).click();
// Next's route announcer also has role="alert", including in its open shadow root.
const listAlert = (page: Page) => page.locator('.panel[role="alert"]');
const identity = (sub: string, jti: string) => ({
  kind: "json" as const,
  body: { sub, role: "operator", email: "operator@example.invalid", jti, exp: 4_102_444_800 }
});
const settleTasks = (page: Page) =>
  page.evaluate(() => new Promise<void>((resolve) => setTimeout(() => requestAnimationFrame(() => setTimeout(resolve, 150)), 0)));
async function visit(page: Page) {
  await page.goto("/errors");
  await expect(row(page, "error-a")).toBeVisible();
}
async function details(page: Page, id: "error-a" | "error-b") {
  await row(page, id).getByRole("button", { name: "Подробнее", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  return page.getByRole("dialog");
}
async function doubleClickSynchronously(page: Page, id: "error-a" | "error-b") {
  await diagnose(page, id).evaluate((element) => {
    if (!(element instanceof HTMLButtonElement)) throw new Error("Expected diagnosis button");
    element.click();
    element.click();
  });
}
async function navigate(page: Page, path: string) {
  const dialog = page.getByRole("dialog", { name: "Навигация VeriFlow", exact: true });
  const menu = page.getByRole("button", { name: "Открыть меню", exact: true });
  if (await menu.isVisible()) {
    if ((await dialog.count()) > 0) {
      await expect(dialog).toHaveCount(0);
    }
    await menu.click();
    await expect(dialog).toBeVisible();
    await dialog.locator(`nav a[href="${path}"]`).click();
    await expect(dialog).toHaveCount(0);
  } else {
    await page.getByRole("complementary", { name: "Боковая навигация", exact: true }).locator(`nav a[href="${path}"]`).click();
  }
  await expect(page).toHaveURL(new RegExp(`${path}$`));
}
async function clickLogout(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Навигация VeriFlow", exact: true });
  const menu = page.getByRole("button", { name: "Открыть меню", exact: true });
  if (await menu.isVisible()) {
    if ((await dialog.count()) === 0) {
      await menu.click();
      await expect(dialog).toBeVisible();
    }
    await dialog.getByRole("button", { name: "Выйти", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  } else {
    await page.getByRole("complementary", { name: "Боковая навигация", exact: true }).getByRole("button", { name: "Выйти", exact: true }).click();
  }
}
async function logout(page: Page) {
  await clickLogout(page);
  await expect(page).toHaveURL(/\/login$/);
}

test.describe("initial read states", () => {
  test.use({ initialRead: { kind: "hold", ignoreAbort: true } });
  test("loading is not empty; StrictMode cleanup fences an abort-ignoring initial read", async ({ page, errors }) => {
    await page.goto("/errors");
    await expect(page.getByText("Загрузка ошибок…", { exact: true })).toBeVisible();
    await expect(page.getByText("Ошибок нет", { exact: true })).toHaveCount(0);
    // The unchanged App Router config enables StrictMode in this dev fixture.
    await expect.poll(async () => (await errors.calls(listPath)).length).toBeGreaterThan(1);
    const latest = await errors.nextCall(listPath);
    const obsolete = (await errors.calls(listPath)).filter((call) => call.id < latest.id);
    expect(obsolete.length).toBeGreaterThan(0);
    expect(obsolete.every((call) => call.aborted)).toBe(true);
    await errors.control({ kind: "settle", id: latest.id, reply: { kind: "json", body: [] } });
    await expect(page.getByText("Ошибок нет", { exact: true })).toBeVisible();
    for (const call of obsolete) await errors.control({ kind: "settle", id: call.id, reply: { kind: "json", body: rows } });
    await expect(page.getByText("Ошибок нет", { exact: true })).toBeVisible();
    await expect(listAlert(page)).toHaveCount(0);
    const snapshot = await errors.snapshot();
    expect(snapshot.calls.filter((call) => call.method === "POST")).toEqual([]);
    expect(snapshot.pending).toEqual([]);
  });

  test("initial list deadline stays unavailable until explicit recovery, not a false empty success", async ({ page, errors }) => {
    test.setTimeout(60_000);
    await page.goto("/errors");
    await expect(page.getByText("Загрузка ошибок…", { exact: true })).toBeVisible();
    await expect(listAlert(page)).toContainText("Время ожидания списка ошибок истекло", { timeout: 35_000 });
    await expect(page.getByText("Ошибок нет", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/Данные устарели/)).toHaveCount(0);
    const held = await errors.calls(listPath);
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((call) => call.aborted)).toBe(true);
    await errors.control({ kind: "read-default", plan: { kind: "json", body: [] } });
    await refresh(page);
    await expect(page.getByText("Ошибок нет", { exact: true })).toBeVisible();
    for (const [index, call] of held.entries()) {
      await errors.control({ kind: "settle", id: call.id, reply: index % 2 ? { kind: "reject" } : { kind: "json", body: rows } });
    }
    await expect(page.getByText("Ошибок нет", { exact: true })).toBeVisible();
    await expect(listAlert(page)).toHaveCount(0);
    expect(await errors.calls(listPath)).toHaveLength(held.length + 1);
    expect((await errors.snapshot()).pending).toEqual([]);
  });
});

test.describe("initial read failure", () => {
  test.use({ initialRead: { kind: "json", status: 503, body: { message: "Synthetic unavailable" } } });
  test("failure remains distinct from empty and manual refresh can recover", async ({ page, errors }) => {
    await page.goto("/errors");
    await expect(page.locator("next-route-announcer").getByRole("alert")).toHaveCount(1);
    await expect(listAlert(page)).toContainText("Synthetic unavailable");
    await expect(page.getByText("Ошибок нет", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/Данные устарели/)).toHaveCount(0);
    await errors.control({ kind: "read-default", plan: { kind: "json", body: [] } });
    await refresh(page);
    await expect(page.getByText("Ошибок нет", { exact: true })).toBeVisible();
    await expect(listAlert(page)).toHaveCount(0);
  });
});

test("manual refresh failures and malformed payloads retain explicitly stale rows", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "read-next", plan: { kind: "reject" } });
  await refresh(page);
  await expect(listAlert(page)).toContainText("Не удалось загрузить ошибки");
  await expect(row(page, "error-a")).toBeVisible();
  await expect(page.getByText(/Данные устарели/)).toBeVisible();
  await errors.control({ kind: "read-next", plan: { kind: "json", body: { rows: [] } } });
  await refresh(page);
  await expect(listAlert(page)).toContainText("Некорректный ответ списка ошибок");
  await expect(row(page, "error-b")).toBeVisible();
  await expect(page.getByText("Ошибок нет", { exact: true })).toHaveCount(0);
  await errors.control({ kind: "read-next", plan: { kind: "json", body: [] } });
  await refresh(page);
  await expect(page.getByText("Ошибок нет", { exact: true })).toBeVisible();
  await expect(page.getByText(/Данные устарели/)).toHaveCount(0);
});

test("list deadline retains stale rows without releasing download or diagnosis ownership", async ({ page, errors }) => {
  test.setTimeout(60_000);
  await visit(page);
  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-b"), plan: { kind: "hold" } });
  await diagnose(page, "error-b").click();
  const mutation = await errors.nextCall(diagnosisPath("error-b"), "POST");
  await errors.control({ kind: "artifact", path: artifactPath("error-a"), plan: { kind: "hold", ignoreAbort: true } });
  const dialog = await details(page, "error-a");
  await dialog.getByRole("button", { name: "log", exact: true }).click();
  const download = await errors.nextCall(artifactPath("error-a"));
  await page.keyboard.press("Escape");
  const before = (await errors.nextCall(listPath)).id;
  await errors.control({ kind: "read-next", plan: { kind: "hold", ignoreAbort: true } });
  await refresh(page);
  const expired = await errors.nextCall(listPath, "GET", before);
  await expect(listAlert(page)).toContainText("Время ожидания списка ошибок истекло", { timeout: 35_000 });
  await expect(page.getByText(/Данные устарели/)).toBeVisible();
  await expect(page.locator('tbody [data-label="Сообщение"] > .cell-text')).toHaveText(["Synthetic error A", "Synthetic error B"]);
  await expect(diagnose(page, "error-b")).toBeDisabled();
  await expect(diagnose(page, "error-a")).toBeEnabled();
  const pendingDialog = await details(page, "error-a");
  await expect(pendingDialog.getByRole("button", { name: "log", exact: true })).toBeDisabled();
  await expect(pendingDialog.getByRole("button", { name: "screenshot", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  await refresh(page);
  await expect(listAlert(page)).toHaveCount(0);
  await errors.control({ kind: "settle", id: expired.id, reply: { kind: "json", body: [] } });
  await expect(row(page, "error-a")).toBeVisible();
  await expect(page.getByText("Ошибок нет", { exact: true })).toHaveCount(0);
  await expect(row(page, "error-a").getByRole("status")).toHaveText("log: скачивание…");
  await expect(row(page, "error-b").getByRole("status")).toHaveText("Диагностика выполняется…");
  await errors.control({ kind: "settle", id: download.id, reply: { kind: "json", body: "synthetic log" } });
  await expect(row(page, "error-a").getByRole("status")).toHaveText("log: скачивание начато");
  await errors.control({ kind: "settle", id: mutation.id, reply: { kind: "json", status: 403, body: { message: "Synthetic refusal" } } });
  await expect(row(page, "error-b").getByRole("alert")).toHaveText("Synthetic refusal");
});

for (const oldReply of [{ kind: "json", body: [] }, { kind: "reject" }] satisfies Reply[]) {
  test(`a superseded abort-ignoring read cannot apply a late ${oldReply.kind}`, async ({ page, errors }) => {
    await visit(page);
    const before = (await errors.nextCall(listPath)).id;
    await errors.control({ kind: "read-next", plan: { kind: "hold", ignoreAbort: true } });
    await refresh(page);
    const old = await errors.nextCall(listPath, "GET", before);
    await errors.control({ kind: "read-next", plan: { kind: "hold", ignoreAbort: true } });
    await refresh(page);
    const latest = await errors.nextCall(listPath, "GET", old.id);
    expect((await errors.calls(listPath)).find((call) => call.id === old.id)?.aborted).toBe(true);
    await errors.control({ kind: "settle", id: latest.id, reply: { kind: "json", body: [rows[1]] } });
    await expect(row(page, "error-a")).toHaveCount(0);
    await errors.control({ kind: "settle", id: old.id, reply: oldReply });
    await expect(row(page, "error-b")).toBeVisible();
    await expect(page.getByText("Ошибок нет", { exact: true })).toHaveCount(0);
    await expect(listAlert(page)).toHaveCount(0);
  });
}

test("optional sources, stable ties, search and JSON zero/false survive without auto diagnosis", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "read-next", plan: { kind: "json", body: [{ ...rows[0], project: null, site: null }, rows[1]] } });
  await refresh(page);
  await expect(row(page, "error-a").locator('[data-label="Источник"] .cell-text')).toHaveText(["-", "-"]);
  await expect(page.locator('tbody [data-label="Сообщение"] > .cell-text')).toHaveText(["Synthetic error A", "Synthetic error B"]);
  await page.getByRole("textbox", { name: "Поиск", exact: true }).fill("registration");
  await expect(row(page, "error-a")).toHaveCount(0);
  await expect(row(page, "error-b")).toBeVisible();
  await page.getByRole("textbox", { name: "Поиск", exact: true }).fill("no synthetic match");
  await expect(page.getByText("По вашему запросу ошибок не найдено", { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Поиск", exact: true }).fill("");
  const dialog = await details(page, "error-a");
  await expect(dialog.locator("pre")).toContainText('"stepIndex": 0');
  await expect(dialog.locator("pre")).toContainText('"retryable": false');
  expect((await errors.snapshot()).calls.filter((call) => call.method === "POST")).toEqual([]);
});

test("same-row command lock is synchronous; different rows and refresh own independent state", async ({ page, errors }) => {
  await visit(page);
  for (const id of ["error-a", "error-b"]) await errors.control({ kind: "diagnosis", path: diagnosisPath(id), plan: { kind: "hold" } });
  await doubleClickSynchronously(page, "error-a");
  const a = await errors.nextCall(diagnosisPath("error-a"), "POST");
  await expect(diagnose(page, "error-a")).toBeDisabled();
  await expect(diagnose(page, "error-b")).toBeEnabled();
  await diagnose(page, "error-b").click();
  const b = await errors.nextCall(diagnosisPath("error-b"), "POST");
  await errors.control({ kind: "read-next", plan: { kind: "reject" } });
  await refresh(page);
  await expect(listAlert(page)).toContainText("Не удалось загрузить ошибки");
  await expect(diagnose(page, "error-a")).toBeDisabled();
  await expect(diagnose(page, "error-b")).toBeDisabled();
  await errors.control({ kind: "settle", id: b.id, reply: { kind: "json", body: { ...rows[1], diagnosticClass: "synthetic" } } });
  await expect(row(page, "error-b").getByRole("status")).toHaveText("Диагностика обновлена");
  await expect(diagnose(page, "error-a")).toBeDisabled();
  await errors.control({ kind: "settle", id: a.id, reply: { kind: "json", status: 403, body: { message: "Synthetic forbidden" } } });
  await expect(row(page, "error-a").getByRole("alert")).toHaveText("Synthetic forbidden");
  await expect(row(page, "error-b").getByRole("status")).toHaveText("Диагностика обновлена");
  await expect(diagnose(page, "error-a")).toBeEnabled();
  const posts = (await errors.snapshot()).calls.filter((call) => call.method === "POST");
  expect(posts).toHaveLength(2);
  for (const post of posts) expect(post).toMatchObject({ body: null, hasSignal: false, credentials: "include", csrf: "synthetic-csrf", authorization: null });
});

test("successful diagnosis is not relabeled or repeated when its following read fails", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "read-next", plan: { kind: "json", status: 503, body: { message: "Synthetic read failure" } } });
  await diagnose(page, "error-a").click();
  await expect(row(page, "error-a").getByRole("status")).toHaveText("Диагностика обновлена");
  await expect(listAlert(page)).toContainText("Synthetic read failure");
  await expect(page.getByText(/Данные устарели/)).toBeVisible();
  await expect(diagnose(page, "error-a")).toBeDisabled();
  await expect(diagnose(page, "error-b")).toBeEnabled();
  await refresh(page);
  await expect(page.getByText(/Данные устарели/)).toHaveCount(0);
  await expect(row(page, "error-a").getByRole("status")).toHaveText("Диагностика обновлена");
  expect(await errors.calls(diagnosisPath("error-a"), "POST")).toHaveLength(1);
});

for (const failure of [{ kind: "json", status: 404, body: { message: "SYNTHETIC_PRIVATE_HTTP_BODY" } }, { kind: "reject" }, { kind: "blob-error" }] satisfies Reply[]) {
  test(`artifact ${failure.kind} failure is caught and record-specific, without raw detail leakage`, async ({ page, errors }) => {
    await visit(page);
    await errors.control({ kind: "artifact", path: artifactPath("error-a"), plan: failure });
    const dialog = await details(page, "error-a");
    await dialog.getByRole("button", { name: "log", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("Не удалось скачать артефакт");
    await expect(dialog.getByRole("button", { name: "log", exact: true })).toBeEnabled();
    await expect(dialog.getByRole("button", { name: "screenshot", exact: true })).toBeEnabled();
    await expect(page.locator("body")).not.toContainText("SYNTHETIC_PRIVATE");
    await page.keyboard.press("Escape");
    await expect(row(page, "error-a").getByRole("alert")).toContainText("Не удалось скачать артефакт");
    await expect(row(page, "error-b").getByRole("alert")).toHaveCount(0);
    expect(await errors.calls(artifactPath("error-a"))).toHaveLength(1);
    expect((await errors.snapshot()).created).toEqual([]);
  });
}

for (const [kind, extension] of [["screenshot", ".png"], ["trace", ".zip"], ["log", ".log"]]) {
  test(`artifact ${kind} keeps its route/filename and releases its object URL without a real download`, async ({ page, errors }) => {
    await visit(page);
    const dialog = await details(page, "error-a");
    await dialog.getByRole("button", { name: kind, exact: true }).click();
    await expect(dialog.getByRole("status")).toHaveText(`${kind}: скачивание начато`);
    expect((await errors.snapshot()).saved).toEqual([{ filename: `${kind}-error-a${extension}`, href: expect.stringMatching(/^blob:/), connected: true }]);
    expect(await page.locator("a[download]").count()).toBe(0);
    const call = await errors.nextCall(artifactPath("error-a", kind));
    expect(call).toMatchObject({ method: "GET", body: null, hasSignal: true, authorization: null });
    await expect.poll(async () => (await errors.snapshot()).revoked.length).toBe(1);
  });
}

test("artifact deadline releases only its button; late fetch cannot click, replace feedback or release retry", async ({ page, errors }) => {
  test.setTimeout(150_000);
  await visit(page);
  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-b"), plan: { kind: "hold" } });
  await diagnose(page, "error-b").click();
  const mutation = await errors.nextCall(diagnosisPath("error-b"), "POST");
  await errors.control({ kind: "artifact", path: artifactPath("error-a"), plan: { kind: "hold", ignoreAbort: true } });
  const dialog = await details(page, "error-a");
  await dialog.getByRole("button", { name: "log", exact: true }).click();
  const old = await errors.nextCall(artifactPath("error-a"));
  await expect(dialog.getByRole("button", { name: "screenshot", exact: true })).toBeEnabled();
  // Real browser time here; fake timers exercise both fetch and body in Vitest.
  await expect(dialog.getByRole("alert")).toContainText("время ожидания истекло", { timeout: 125_000 });
  await expect(dialog.getByRole("button", { name: "log", exact: true })).toBeEnabled();
  expect((await errors.calls(artifactPath("error-a"))).find((call) => call.id === old.id)?.aborted).toBe(true);
  await dialog.getByRole("button", { name: "log", exact: true }).click();
  const retry = await errors.nextCall(artifactPath("error-a"), "GET", old.id);
  await errors.control({ kind: "settle", id: old.id, reply: { kind: "json", body: "obsolete artifact" } });
  await expect(dialog.getByRole("button", { name: "log", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("status")).toHaveText("log: скачивание…");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  expect((await errors.snapshot()).created).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(diagnose(page, "error-b")).toBeDisabled();
  await expect(diagnose(page, "error-a")).toBeEnabled();
  await refresh(page);
  await expect(row(page, "error-a").getByRole("status")).toHaveText("log: скачивание…");
  await errors.control({ kind: "settle", id: retry.id, reply: { kind: "json", body: "recovered artifact" } });
  await expect(row(page, "error-a").getByRole("status")).toHaveText("log: скачивание начато");
  expect((await errors.snapshot()).saved).toHaveLength(1);
  expect(await errors.calls(artifactPath("error-a"))).toHaveLength(2);
  await expect(diagnose(page, "error-b")).toBeDisabled();
  await errors.control({ kind: "settle", id: mutation.id, reply: { kind: "json", status: 403, body: { message: "Synthetic refusal" } } });
  await expect(row(page, "error-b").getByRole("alert")).toHaveText("Synthetic refusal");
});

test("downloads lock only the exact record/kind and cannot disturb diagnosis or another download", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-b"), plan: { kind: "hold" } });
  await diagnose(page, "error-b").click();
  const diagnosis = await errors.nextCall(diagnosisPath("error-b"), "POST");
  for (const id of ["error-a", "error-b"] as const) {
    await errors.control({ kind: "artifact", path: artifactPath(id), plan: { kind: "hold" } });
    const dialog = await details(page, id);
    await dialog.getByRole("button", { name: "log", exact: true }).evaluate((element) => {
      if (!(element instanceof HTMLButtonElement)) throw new Error("Expected artifact button");
      element.click(); element.click();
    });
    await expect(dialog.getByRole("button", { name: "log", exact: true })).toBeDisabled();
    if (id === "error-a") await expect(dialog.getByRole("button", { name: "screenshot", exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
  }
  await refresh(page);
  await expect(page.getByText(/Данные устарели/)).toHaveCount(0);
  await expect(diagnose(page, "error-b")).toBeDisabled();
  const a = await errors.nextCall(artifactPath("error-a"));
  const b = await errors.nextCall(artifactPath("error-b"));
  await errors.control({ kind: "settle", id: b.id, reply: { kind: "json", status: 403, body: {} } });
  await expect(row(page, "error-b").getByRole("alert")).toHaveText("Не удалось скачать артефакт: 403");
  await expect(row(page, "error-a").getByRole("status")).toHaveText("log: скачивание…");
  await expect(diagnose(page, "error-b")).toBeDisabled();
  await errors.control({ kind: "settle", id: a.id, reply: { kind: "json", body: "synthetic log" } });
  await expect(row(page, "error-a").getByRole("status")).toHaveText("log: скачивание начато");
  expect(await errors.calls(artifactPath("error-a"))).toHaveLength(1);
  expect(await errors.calls(artifactPath("error-b"))).toHaveLength(1);
  await errors.control({ kind: "settle", id: diagnosis.id, reply: { kind: "reject" } });
  await expect(diagnose(page, "error-b")).toBeEnabled();
});

test("SPA cleanup cancels reads; late old reads cannot affect a remounted download owner", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "artifact", path: artifactPath("error-a"), plan: { kind: "hold", ignoreAbort: true } });
  const dialog = await details(page, "error-a");
  await dialog.getByRole("button", { name: "log", exact: true }).click();
  const oldDownload = await errors.nextCall(artifactPath("error-a"));
  await page.keyboard.press("Escape");
  const before = (await errors.nextCall(listPath)).id;
  await errors.control({ kind: "read-next", plan: { kind: "hold", ignoreAbort: true } });
  await refresh(page);
  const oldRead = await errors.nextCall(listPath, "GET", before);
  await navigate(page, "/help");
  await expect(page.getByRole("heading", { name: "Ошибки", exact: true, level: 1 })).toHaveCount(0);
  await navigate(page, "/errors");
  await expect(row(page, "error-a")).toBeVisible();
  const currentDialog = await details(page, "error-a");
  await currentDialog.getByRole("button", { name: "log", exact: true }).click();
  const newDownload = await errors.nextCall(artifactPath("error-a"), "GET", oldDownload.id);
  await page.keyboard.press("Escape");
  const readCount = (await errors.calls(listPath)).length;
  await errors.control({ kind: "settle", id: oldRead.id, reply: { kind: "json", body: [] } });
  await errors.control({ kind: "settle", id: oldDownload.id, reply: { kind: "json", body: "old synthetic artifact" } });
  await expect(row(page, "error-a")).toBeVisible();
  await expect(row(page, "error-a").getByRole("status")).toHaveText("log: скачивание…");
  const snapshot = await errors.snapshot();
  expect(snapshot.created).toEqual([]);
  expect(snapshot.calls.find((call) => call.id === oldRead.id)?.aborted).toBe(true);
  expect(snapshot.calls.find((call) => call.id === oldDownload.id)?.aborted).toBe(true);
  expect(snapshot.calls.filter((call) => call.method === "POST")).toEqual([]);
  expect(await errors.calls(listPath)).toHaveLength(readCount);
  await errors.control({ kind: "settle", id: newDownload.id, reply: { kind: "json", status: 403, body: {} } });
  await expect(row(page, "error-a").getByRole("alert")).toHaveText("Не удалось скачать артефакт: 403");
});

// An active, UNEXECUTED acceptance gate, not test.fail/skip or a claim of repair.
// Current observer-local diagnosis ownership is predicted to fail the one-POST
// assertion. See cloud-repair-20260915.xml for the blocked shared-session design.
test("R12-P2: a held diagnosis excludes duplicate POSTs across same-SPA remount", async ({ page, errors }) => {
  await visit(page);
  for (const id of ["error-a", "error-b"]) await errors.control({ kind: "diagnosis", path: diagnosisPath(id), plan: { kind: "hold" } });
  await diagnose(page, "error-a").click();
  const pending = await errors.nextCall(diagnosisPath("error-a"), "POST");
  await navigate(page, "/help");
  await expect(page.getByRole("heading", { name: "Ошибки", exact: true, level: 1 })).toHaveCount(0);
  await navigate(page, "/errors");
  await expect(row(page, "error-a")).toBeVisible();
  await expect(row(page, "error-a").getByRole("status")).toHaveText("Диагностика выполняется…");
  // Real activation attempts; a disabled same-session command does not dispatch.
  await doubleClickSynchronously(page, "error-a");
  await expect(diagnose(page, "error-a")).toBeDisabled();
  await expect(diagnose(page, "error-b")).toBeEnabled();
  await diagnose(page, "error-b").click();
  const other = await errors.nextCall(diagnosisPath("error-b"), "POST");
  expect(await errors.calls(diagnosisPath("error-a"), "POST")).toHaveLength(1);
  expect(pending).toMatchObject({ hasSignal: false, body: null, credentials: "include" });
  await errors.control({ kind: "settle", id: pending.id, reply: { kind: "json", status: 403, body: { message: "Current observer refusal" } } });
  await expect(row(page, "error-a").getByRole("alert")).toHaveText("Current observer refusal");
  await expect(diagnose(page, "error-a")).toBeEnabled();
  await expect(diagnose(page, "error-b")).toBeDisabled();
  await diagnose(page, "error-a").click();
  const retry = await errors.nextCall(diagnosisPath("error-a"), "POST", pending.id);
  expect(await errors.calls(diagnosisPath("error-a"), "POST")).toHaveLength(2);
  await errors.control({ kind: "settle", id: retry.id, reply: { kind: "json", body: { updated: true } } });
  await expect(row(page, "error-a").getByRole("status")).toHaveText("Диагностика обновлена");
  await errors.control({ kind: "settle", id: other.id, reply: { kind: "json", status: 403, body: { message: "Other record refusal" } } });
  await expect(row(page, "error-b").getByRole("alert")).toHaveText("Other record refusal");
});

test("logout during held POST, same user re-login gets a NEW jti", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-a"), plan: { kind: "hold" } });
  await diagnose(page, "error-a").click();
  const firstPost = await errors.nextCall(diagnosisPath("error-a"), "POST");
  expect(await errors.calls(diagnosisPath("error-a"), "POST")).toHaveLength(1);

  await logout(page);

  await errors.control({
    kind: "auth-me",
    plan: {
      kind: "json",
      body: {
        sub: "synthetic-operator",
        role: "operator",
        email: "operator@example.invalid",
        jti: "synthetic-errors-session-0002",
        exp: 4_102_444_800
      }
    }
  });

  await page.locator('input[autocomplete="email"]').fill("operator@example.invalid");
  await page.locator('input[autocomplete="current-password"]').fill("synthetic-password");
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await navigate(page, "/errors");
  await expect(row(page, "error-a")).toBeVisible();

  await errors.control({ kind: "settle", id: firstPost.id, reply: { kind: "json", status: 403, body: { message: "Old session refusal" } } });
  await expect(row(page, "error-a").getByRole("alert")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("Old session refusal");

  await expect(diagnose(page, "error-a")).toBeEnabled();
  await expect(page.locator("body")).not.toContainText("Диагностика выполняется…");
  await diagnose(page, "error-a").click();
  const secondPost = await errors.nextCall(diagnosisPath("error-a"), "POST", firstPost.id);
  expect(await errors.calls(diagnosisPath("error-a"), "POST")).toHaveLength(2);
  await expect(diagnose(page, "error-a")).toBeDisabled();

  for (const post of [firstPost, secondPost]) {
    expect(post).toMatchObject({
      body: null,
      hasSignal: false,
      credentials: "include",
      csrf: "synthetic-csrf"
    });
  }
  expect(await errors.calls("/api/auth/logout", "POST")).toHaveLength(1);
  expect(await errors.calls("/api/auth/login", "POST")).toHaveLength(1);
});

test("account switch observed by /auth/me without explicit logout", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-a"), plan: { kind: "hold" } });
  await diagnose(page, "error-a").click();
  const postA = await errors.nextCall(diagnosisPath("error-a"), "POST");

  await navigate(page, "/help");
  await expect(page.getByRole("heading", { name: "Ошибки", exact: true, level: 1 })).toHaveCount(0);

  await errors.control({
    kind: "auth-me",
    plan: {
      kind: "json",
      body: {
        sub: "synthetic-operator-2",
        role: "operator",
        email: "operator-2@example.invalid",
        jti: "synthetic-errors-session-0003",
        exp: 4_102_444_800
      }
    }
  });

  await navigate(page, "/errors");
  await expect(row(page, "error-a")).toBeVisible();
  await expect(diagnose(page, "error-a")).toBeEnabled();

  const readCount = (await errors.calls(listPath)).length;
  await errors.control({ kind: "settle", id: postA.id, reply: { kind: "json", body: { ...rows[0], diagnosticClass: "synthetic_diagnosis" } } });
  await expect(row(page, "error-a").getByRole("status")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("Диагностика обновлена");
  expect(await errors.calls(listPath)).toHaveLength(readCount);
});

test("auth failure during navigation retires the session", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-a"), plan: { kind: "hold" } });
  await diagnose(page, "error-a").click();
  const postA = await errors.nextCall(diagnosisPath("error-a"), "POST");

  await errors.control({ kind: "auth-me", plan: { kind: "json", status: 503, body: { message: "Synthetic auth failure" } } });

  const menu = page.getByRole("button", { name: "Открыть меню", exact: true });
  if (await menu.isVisible()) {
    await menu.click();
    await page.getByRole("dialog", { name: "Навигация VeriFlow", exact: true }).locator('nav a[href="/help"]').click();
  } else {
    await page.getByRole("complementary", { name: "Боковая навигация", exact: true }).locator('nav a[href="/help"]').click();
  }
  await expect(page).toHaveURL(/\/login$/);

  await errors.control({
    kind: "auth-me",
    plan: {
      kind: "json",
      body: {
        sub: "synthetic-operator",
        role: "operator",
        email: "operator@example.invalid",
        jti: "synthetic-errors-session-0004",
        exp: 4_102_444_800
      }
    }
  });

  await page.locator('input[autocomplete="email"]').fill("operator@example.invalid");
  await page.locator('input[autocomplete="current-password"]').fill("synthetic-password");
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await navigate(page, "/errors");
  await expect(row(page, "error-a")).toBeVisible();
  await expect(diagnose(page, "error-a")).toBeEnabled();

  await errors.control({ kind: "settle", id: postA.id, reply: { kind: "json", status: 403, body: { message: "Old settlement refusal" } } });
  await expect(row(page, "error-a").getByRole("alert")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("Old settlement refusal");
  await expect(diagnose(page, "error-a")).toBeEnabled();
});

test("StrictMode + remount twice", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-a"), plan: { kind: "hold" } });
  await diagnose(page, "error-a").click();
  const pending = await errors.nextCall(diagnosisPath("error-a"), "POST");

  await navigate(page, "/help");
  await expect(page.getByRole("heading", { name: "Ошибки", exact: true, level: 1 })).toHaveCount(0);
  await navigate(page, "/errors");
  await expect(row(page, "error-a")).toBeVisible();
  await doubleClickSynchronously(page, "error-a");
  await expect(diagnose(page, "error-a")).toBeDisabled();

  await navigate(page, "/help");
  await expect(page.getByRole("heading", { name: "Ошибки", exact: true, level: 1 })).toHaveCount(0);
  await navigate(page, "/errors");
  await expect(row(page, "error-a")).toBeVisible();
  await doubleClickSynchronously(page, "error-a");
  await expect(diagnose(page, "error-a")).toBeDisabled();

  expect(await errors.calls(diagnosisPath("error-a"), "POST")).toHaveLength(1);

  await errors.control({ kind: "settle", id: pending.id, reply: { kind: "json", body: { ...rows[0], diagnosticClass: "synthetic" } } });
  await expect(row(page, "error-a").getByRole("status")).toHaveText("Диагностика обновлена");
  await expect(diagnose(page, "error-a")).toBeDisabled();
});

test("RF1 pending logout interval: old session lock, feedback and late success are retired before logout POST settles", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-a"), plan: { kind: "hold" } });
  await diagnoseButton(page, "error-a").click();
  const post = await errors.nextCall(diagnosisPath("error-a"), "POST");
  await expect(row(page, "error-a")).toContainText("Диагностика выполняется…");

  await errors.control({ kind: "logout", plan: { kind: "hold" } });
  await clickLogout(page);
  const logoutCall = await errors.nextCall("/api/auth/logout", "POST");
  await settleTasks(page);
  // Still inside the pending logout interval: page mounted, no redirect yet.
  await expect(page).toHaveURL(/\/errors$/);
  await expect(row(page, "error-a")).not.toContainText("Диагностика выполняется…");
  await expect(diagnoseButton(page, "error-b")).toBeDisabled();
  await expect(diagnoseButton(page, "error-a")).toBeDisabled();

  const reads = (await errors.calls(listPath)).length;
  await errors.control({ kind: "settle", id: post.id, reply: { kind: "json", body: { updated: true } } });
  await settleTasks(page);
  await expect(page.locator("body")).not.toContainText("Диагностика обновлена");
  expect(await errors.calls(listPath)).toHaveLength(reads);
  expect(await errors.calls(diagnosisPath("error-a"), "POST")).toHaveLength(1);

  await errors.control({ kind: "settle", id: logoutCall.id, reply: { kind: "json", body: { revoked: true } } });
  await expect(page).toHaveURL(/\/login$/);
});

test("RF2 cancelled older auth-me failure in the same generation cannot retire the current lock", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-a"), plan: { kind: "hold" } });
  await diagnoseButton(page, "error-a").click();
  const post = await errors.nextCall(diagnosisPath("error-a"), "POST");
  const beforeAuth = (await errors.calls("/api/auth/me")).at(-1)?.id ?? 0;

  await errors.control({ kind: "auth-me", plan: { kind: "hold" } });
  await navigate(page, "/help");
  const held = await errors.nextCall("/api/auth/me", "GET", beforeAuth);
  await errors.control({ kind: "auth-me", plan: identity("synthetic-operator", "synthetic-errors-session-0001") });
  await navigate(page, "/errors");
  await expect(row(page, "error-a")).toContainText("Диагностика выполняется…");
  await expect.poll(async () => (await errors.calls("/api/auth/me")).filter((call) => call.id > held.id).length).toBeGreaterThan(0);
  await settleTasks(page);

  await errors.control({ kind: "settle", id: held.id, reply: { kind: "json", status: 503, body: { message: "Synthetic stale auth failure" } } });
  await settleTasks(page);
  await expect(page).toHaveURL(/\/errors$/);
  await expect(row(page, "error-a")).toContainText("Диагностика выполняется…");
  await expect(diagnoseButton(page, "error-a")).toBeDisabled();
  await diagnoseButton(page, "error-a").evaluate((element) => (element as HTMLButtonElement).click());
  await settleTasks(page);
  expect(await errors.calls(diagnosisPath("error-a"), "POST")).toHaveLength(1);
  await errors.control({ kind: "settle", id: post.id, reply: { kind: "json", body: { updated: true } } });
  await expect(row(page, "error-a")).toContainText("Диагностика обновлена");
});

test("RF3 cancelled older auth-me success with another identity cannot confirm over the current session", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-a"), plan: { kind: "hold" } });
  await diagnoseButton(page, "error-a").click();
  const post = await errors.nextCall(diagnosisPath("error-a"), "POST");
  const beforeAuth = (await errors.calls("/api/auth/me")).at(-1)?.id ?? 0;

  await errors.control({ kind: "auth-me", plan: { kind: "hold" } });
  await navigate(page, "/help");
  const held = await errors.nextCall("/api/auth/me", "GET", beforeAuth);
  await errors.control({ kind: "auth-me", plan: identity("synthetic-operator", "synthetic-errors-session-0001") });
  await navigate(page, "/errors");
  await expect(row(page, "error-a")).toContainText("Диагностика выполняется…");
  await expect.poll(async () => (await errors.calls("/api/auth/me")).filter((call) => call.id > held.id).length).toBeGreaterThan(0);
  await settleTasks(page);

  await errors.control({ kind: "settle", id: held.id, reply: identity("synthetic-operator-9", "synthetic-errors-session-0009") });
  await settleTasks(page);
  await expect(row(page, "error-a")).toContainText("Диагностика выполняется…");
  await diagnoseButton(page, "error-a").evaluate((element) => (element as HTMLButtonElement).click());
  await settleTasks(page);
  expect(await errors.calls(diagnosisPath("error-a"), "POST")).toHaveLength(1);
  await errors.control({ kind: "settle", id: post.id, reply: { kind: "json", body: { updated: true } } });
  await expect(row(page, "error-a")).toContainText("Диагностика обновлена");
});

test("RF4 observer-local success/error reset on same mounted page when auth-me observes a new identity", async ({ page, errors }) => {
  await visit(page);
  await navigate(page, "/help");
  const beforeAuth = (await errors.calls("/api/auth/me")).at(-1)?.id ?? 0;
  await errors.control({ kind: "auth-me", plan: { kind: "hold" } });
  await navigate(page, "/errors");
  const held = await errors.nextCall("/api/auth/me", "GET", beforeAuth);
  await expect(row(page, "error-a")).toBeVisible();

  await errors.control({ kind: "diagnosis", path: diagnosisPath("error-b"), plan: { kind: "json", status: 403, body: { message: "Old user refusal" } } });
  await diagnoseButton(page, "error-a").click();
  await expect(row(page, "error-a")).toContainText("Диагностика обновлена");
  await expect(diagnoseButton(page, "error-a")).toBeDisabled();
  await diagnoseButton(page, "error-b").click();
  await expect(row(page, "error-b")).toContainText("Old user refusal");

  await errors.control({ kind: "settle", id: held.id, reply: identity("synthetic-operator-2", "synthetic-errors-session-0003") });
  await settleTasks(page);
  await expect(page).toHaveURL(/\/errors$/);
  await expect(page.locator("body")).not.toContainText("Диагностика обновлена");
  await expect(page.locator("body")).not.toContainText("Old user refusal");
  await expect(diagnoseButton(page, "error-a")).toBeEnabled();
  await expect(diagnoseButton(page, "error-b")).toBeEnabled();
});

test("RP5 bounded pending logout navigation keeps mutations disabled until login redirect", async ({ page, errors }) => {
  await visit(page);
  await errors.control({ kind: "logout", plan: { kind: "hold" } });
  await clickLogout(page);
  const logoutCall = await errors.nextCall("/api/auth/logout", "POST");
  await settleTasks(page);
  await expect(diagnoseButton(page, "error-a")).toBeDisabled();

  await navigate(page, "/help");
  await navigate(page, "/errors");
  await settleTasks(page);

  // A session whose logout has started stays unusable for mutations.
  await expect(diagnoseButton(page, "error-a")).toBeDisabled();
  await errors.control({ kind: "settle", id: logoutCall.id, reply: { kind: "json", body: { revoked: true } } });
  await expect(page).toHaveURL(/\/login$/);
});
