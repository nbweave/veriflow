import { test, expect, detail, history, reply, revision, row, refresh, settle, type ProbeWindow } from "./browser-fixture";

// These tests load the real Next route and extracted owners. All network data is
// synthetic; execution is deferred to independent local reviewers.

test("StrictMode late list and A-to-B detail responses cannot replace the current screen", async ({ page, api }) => {
  const old = api.gate();
  let lists = 0;
  api.handlers.set("GET /api/projects", () => ++lists === 1 ? old.promise : reply([history("a"), history("b")]));
  await page.goto("/projects");
  await expect(row(page, "A")).toBeVisible();
  // App Router development StrictMode must have exercised setup-cleanup-setup.
  expect(lists).toBeGreaterThanOrEqual(2);
  old.resolve(reply([{ ...history("a"), number: "OLD" }]));
  await expect.poll(() => page.evaluate(() => (window as unknown as ProbeWindow).__projectReadsCompleted.filter((path) => path === "/api/projects").length)).toBeGreaterThanOrEqual(2);
  await settle(page);
  await expect(row(page, "A")).toBeVisible();
  await expect(row(page, "OLD")).toHaveCount(0);

  const a = api.gate(); const b = api.gate();
  api.handlers.set("GET /api/projects/a", () => a.promise);
  api.handlers.set("GET /api/projects/b", () => b.promise);
  await row(page, "A").getByRole("button", { name: "История", exact: true }).click();
  await expect.poll(() => api.calls("GET", "/projects/a").length).toBe(1);
  await row(page, "B").getByRole("button", { name: "История", exact: true }).click();
  a.resolve(reply(history("a")));
  await expect.poll(() => page.evaluate(() => (window as unknown as ProbeWindow).__projectReadsCompleted.includes("/api/projects/a"))).toBe(true);
  await settle(page);
  await expect(page.getByText("Загрузка истории запусков…", { exact: true })).toBeVisible();
  await expect(page.getByText("Запуск #1", { exact: true })).toHaveCount(0);
  b.resolve(reply(history("b")));
  await expect(page.getByRole("region", { name: "История запусков B", exact: true })).toBeVisible();
  await expect(page.getByText("Запуск #2", { exact: true })).toBeVisible();
});

test("unavailable, empty, stale and auth-failed refresh states remain distinct", async ({ page, api }) => {
  api.handlers.set("GET /api/projects", () => reply({ message: "list unavailable" }, 503));
  await page.goto("/projects");
  await expect(page.getByText("Список проектов недоступен. Повторите обновление.", { exact: true })).toBeVisible();
  await expect(page.getByText("Проектов пока нет.", { exact: true })).toHaveCount(0);
  api.handlers.set("GET /api/projects", () => reply([]));
  await refresh(page);
  await expect(page.getByText("Проектов пока нет.", { exact: true })).toBeVisible();
  api.handlers.set("GET /api/projects", () => reply([detail("a")]));
  await refresh(page);
  await expect(row(page, "A")).toBeVisible();
  api.handlers.set("GET /api/projects", () => reply({ message: "refresh unavailable" }, 503));
  await refresh(page);
  await expect(row(page, "A")).toBeVisible();
  await expect(page.getByText(/Показаны последние загруженные данные/)).toBeVisible();
  api.handlers.set("GET /api/projects", () => reply([detail("a"), detail("b")]));
  api.handlers.set("GET /api/auth/me", () => reply({ message: "auth unavailable" }, 503));
  await refresh(page);
  await expect(row(page, "B")).toBeVisible();
  await expect(page.getByRole("form", { name: "Создание проекта" }).getByLabel("Номер", { exact: true })).toBeDisabled();
  await expect(page.getByText(/Не удалось проверить права доступа/)).toBeVisible();
});

test("draft survives history refresh and filtering, pins PATCH revision and retains edits after refusal", async ({ page, api }) => {
  const newerRevision = "2026-09-02T00:00:00.000Z";
  await page.goto("/projects");
  await row(page, "A").getByRole("button", { name: "Редактировать", exact: true }).click();
  const form = page.getByRole("form", { name: "Редактирование проекта A", exact: true });
  await form.getByLabel("Номер проекта", { exact: true }).fill("Edited");
  // Another operator changed the still-unprepared draft. History is legitimately
  // empty; a draft with existing runs would not be eligible for a successful PATCH.
  api.handlers.set("GET /api/projects/a", () => reply({ ...detail("a"), updatedAt: newerRevision }));
  await row(page, "A").getByRole("button", { name: "История", exact: true }).click();
  await expect(page.getByText("Запусков пока нет.", { exact: true })).toBeVisible();
  await page.getByPlaceholder("Номер, цель, статус", { exact: true }).fill("B");
  await expect(form.getByLabel("Номер проекта", { exact: true })).toHaveValue("Edited");
  await expect(row(page, "A")).toHaveCount(0);
  await page.getByPlaceholder("Номер, цель, статус", { exact: true }).fill("");
  const patch = api.gate();
  api.handlers.set("PATCH /api/projects/a", () => patch.promise);
  await form.evaluate((element) => {
    element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await expect.poll(() => api.calls("PATCH", "/projects/a").length).toBe(1);
  expect(api.calls("PATCH", "/projects/a")[0]!.postDataJSON()).toEqual({
    expectedUpdatedAt: revision, number: "Edited", targetUrl: "https://target.example/a", requiredLinks: 1, maxBudgetUsd: .26,
    placementPolicy: "allow_placement_only", placementWorkflow: "direct", priority: 0, notes: null,
    targetLinks: [{ url: "https://target.example/a", anchor: null, description: null, linkFormat: "plain_url" }], stopList: [],
  });
  await expect(form.getByLabel("Номер проекта", { exact: true })).toBeDisabled();
  patch.resolve(reply({ message: "PROJECT_DRAFT_STALE" }, 400));
  await expect(form.getByLabel("Номер проекта", { exact: true })).toBeEnabled();
  await expect(form.getByLabel("Номер проекта", { exact: true })).toHaveValue("Edited");
  expect(api.calls("PATCH", "/projects/a")).toHaveLength(1);

  // Explicit close/reopen, not a retry or silent rebase, obtains the newer source.
  await form.getByRole("button", { name: "Закрыть", exact: true }).click();
  await row(page, "A").getByRole("button", { name: "Редактировать", exact: true }).click();
  await form.getByLabel("Номер проекта", { exact: true }).fill("Edited");
  await row(page, "A").getByRole("button", { name: "История", exact: true }).click();
  await expect(page.getByText("Запусков пока нет.", { exact: true })).toBeVisible();
  const readsBeforeSave = api.calls("GET", "/projects/a").length;
  api.handlers.set("PATCH /api/projects/a", (request) => {
    expect(request.postDataJSON().expectedUpdatedAt).toBe(newerRevision);
    const saved = { ...detail("a"), number: "Edited", updatedAt: "2026-09-03T00:00:00.000Z" };
    api.handlers.set("GET /api/projects/a", () => reply(saved));
    api.handlers.set("GET /api/projects", () => reply([saved, detail("b")]));
    return reply(saved);
  });
  await form.getByRole("button", { name: "Сохранить черновик", exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect.poll(() => api.calls("GET", "/projects/a").length).toBe(readsBeforeSave + 1);
  await expect(page.getByText("Запусков пока нет.", { exact: true })).toBeVisible();
  expect(api.calls("PATCH", "/projects/a")).toHaveLength(2);
});

test("blank create numbers stay blank and same-tick submission sends one exact CSRF-bearing request", async ({ page, api }) => {
  const pending = api.gate();
  api.handlers.set("POST /api/projects", () => pending.promise);
  await page.goto("/projects");
  const form = page.getByRole("form", { name: "Создание проекта", exact: true });
  const budget = form.getByRole("spinbutton", { name: /^Максимальный бюджет проекта, USD/ });
  await form.getByLabel("Номер", { exact: true }).fill("NEW");
  await form.getByLabel("Целевой URL", { exact: true }).fill("https://target.example/new");
  await form.getByLabel("Ссылок нужно", { exact: true }).fill("");
  await expect(form.getByLabel("Ссылок нужно", { exact: true })).toHaveValue("");
  await form.getByRole("button", { name: "Создать проект", exact: true }).click();
  expect(api.calls("POST", "/projects")).toHaveLength(0);
  await form.getByLabel("Ссылок нужно", { exact: true }).fill("2");
  await expect(budget).toHaveValue("0.52");
  await budget.fill("");
  await expect(budget).toHaveValue("");
  await budget.fill("5.20");
  await form.getByLabel("Ссылок нужно", { exact: true }).fill("3");
  await expect(budget).toHaveValue("5.20");
  await form.evaluate((element) => {
    element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await expect.poll(() => api.calls("POST", "/projects").length).toBe(1);
  const request = api.calls("POST", "/projects")[0]!;
  expect(request.postDataJSON()).toEqual({
    number: "NEW", targetUrl: "https://target.example/new", requiredLinks: 3, maxBudgetUsd: 5.2,
    placementPolicy: "allow_placement_only", placementWorkflow: "direct",
    targetLinks: [{ url: "https://target.example/new", linkFormat: "plain_url" }], stopList: [],
  });
  expect((await request.allHeaders())["x-csrf-token"]).toBe("fixture-csrf");
  await expect(form.getByLabel("Номер", { exact: true })).toBeDisabled();
  pending.resolve(reply({ message: "create rejected" }, 503));
  await expect(form.getByLabel("Номер", { exact: true })).toBeEnabled();
  await expect(form.getByLabel("Номер", { exact: true })).toHaveValue("NEW");
  await settle(page);
  expect(api.calls("POST", "/projects")).toHaveLength(1);
});

test("list refresh does not recreate polling and unmount fences late reads and mutation follow-ups", async ({ page, api }) => {
  api.handlers.set("GET /api/projects", () => reply([history("a", "running")]));
  api.handlers.set("GET /api/projects/a", () => reply(history("a", "running")));
  await page.goto("/projects");
  await row(page, "A").getByRole("button", { name: "История", exact: true }).click();
  await expect(page.getByText("Запуск #1", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as ProbeWindow).__projectPollStats().active)).toBe(1);
  const starts = await page.evaluate(() => (window as unknown as ProbeWindow).__projectPollStats().starts);
  await refresh(page);
  expect(await page.evaluate(() => (window as unknown as ProbeWindow).__projectPollStats())).toEqual({ starts, active: 1 });

  const create = api.gate(); const pendingHistory = api.gate();
  api.handlers.set("POST /api/projects", () => create.promise);
  api.handlers.set("GET /api/projects/a", () => pendingHistory.promise);
  const form = page.getByRole("form", { name: "Создание проекта", exact: true });
  await form.getByLabel("Номер", { exact: true }).fill("LEAVING");
  await form.getByLabel("Целевой URL", { exact: true }).fill("https://target.example/leaving");
  await form.getByRole("button", { name: "Создать проект", exact: true }).click();
  await expect.poll(() => api.calls("POST", "/projects").length).toBe(1);
  const detailsBefore = api.calls("GET", "/projects/a").length;
  await page.getByRole("button", { name: "Обновить", exact: true }).click();
  await expect.poll(() => api.calls("GET", "/projects/a").length).toBeGreaterThan(detailsBefore);
  // Dispatch a real click on the existing Next Link: client navigation unmounts
  // ProjectsPage without destroying this document or the transport probe.
  await page.locator('a[href="/help"]').first().evaluate((link) => (link as HTMLAnchorElement).click());
  await expect(page).toHaveURL(/\/help$/);
  await expect.poll(() => page.evaluate(() => (window as unknown as ProbeWindow).__projectPollStats().active)).toBe(0);
  const readsAfterUnmount = api.calls("GET", "/projects").length;
  const finishedCreate = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/projects");
  create.resolve(reply({ ...detail("new"), number: "LEAVING" }));
  pendingHistory.resolve(reply(history("a", "running")));
  await (await finishedCreate).finished();
  await settle(page);
  expect(api.calls("GET", "/projects")).toHaveLength(readsAfterUnmount);
  expect(api.calls("POST", "/projects")).toHaveLength(1);
});
