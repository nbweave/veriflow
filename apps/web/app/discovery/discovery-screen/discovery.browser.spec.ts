import { test, expect, fixtureCandidate, fixtureRun } from "./browser-fixture";

// Every API response is intercepted by the fixture; no discovery/provider execution is exercised.
test("run switch keeps the latest filter and response, not the obsolete request", async ({ page, api }) => {
  api.hold("GET", "/discovery/runs/run-a/candidates");
  api.hold("GET", "/discovery/runs/run-b/candidates");
  await page.goto("/discovery?run=run-a&keep=1#candidates");
  await expect.poll(() => api.requests("GET", "/discovery/runs/run-a/candidates").length).toBeGreaterThan(0);
  await page.getByLabel("Выбранный запуск").selectOption("run-b");
  await page.getByLabel("Статус кандидатов").selectOption("manual_review");
  await expect.poll(() => api.requests("GET", "/discovery/runs/run-b/candidates").length).toBeGreaterThan(0);
  await api.release("GET", "/discovery/runs/run-b/candidates", [fixtureCandidate("b", "run-b"), fixtureCandidate("hidden", "run-b", { status: "technical_passed" })]);
  await expect(page.getByRole("button", { name: "b.example", exact: true })).toBeVisible();
  await api.release("GET", "/discovery/runs/run-a/candidates", [fixtureCandidate("obsolete", "run-a")]);
  await expect(page.getByLabel("Выбранный запуск")).toHaveValue("run-b");
  await expect(page.getByRole("button", { name: "obsolete.example", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "hidden.example", exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(/run=run-b.*keep=1|keep=1.*run=run-b/);
});

test("missing list fails explicitly; retry to a genuine empty list clears the error", async ({ page, api }) => {
  api.runs[0] = fixtureRun("run-a", { stats: null });
  api.candidates["run-a"] = null;
  await page.goto("/discovery?run=run-a");
  const panel = page.locator(".discovery-candidates-panel");
  await expect(panel.getByRole("alert")).toContainText("без списка данных");
  await expect(panel.getByText("Кандидатов пока нет", { exact: true })).toHaveCount(0);
  await expect(panel.locator(".discovery-candidate-summary-item").filter({ hasText: "Всего" }).locator("strong")).toHaveText("—");
  api.candidates["run-a"] = [];
  await panel.getByRole("button", { name: "Повторить", exact: true }).click();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel.getByText("Кандидатов пока нет", { exact: true })).toBeVisible();
  await expect(panel.locator(".discovery-candidate-summary-item").filter({ hasText: "Всего" }).locator("strong")).toHaveText("0");
});

test("separates global stats from loaded rows and unavailable metrics from zero; local date filters agree", async ({ page, api }) => {
  api.runs[0] = fixtureRun("run-a", { stats: { totalCandidates: 10, byStatus: { technical_passed: 7, intake_created: 2, rejected: 1 }, ahrefs: { selected: 0 } } });
  api.candidates["run-a"] = [fixtureCandidate("a", "run-a", { ahrefsMetrics: { domainRating: 0 } })];
  await page.goto("/discovery?run=run-a");
  const panel = page.locator(".discovery-candidates-panel");
  await expect(panel.getByText("Показано 1 из 1 загруженных; всего в запуске: 10", { exact: true })).toBeVisible();
  await panel.getByText("Источники и Ahrefs", { exact: true }).click();
  await expect(panel.locator(".discovery-summary-metric").filter({ hasText: "Ahrefs выбрано" }).locator("strong")).toHaveText("0");
  await expect(panel.locator(".discovery-summary-metric").filter({ hasText: "Ahrefs проверено" }).locator("strong")).toHaveText("—");
  await panel.getByText("Дополнительные фильтры", { exact: true }).click();
  await page.getByLabel("Дата кандидата").fill("2026-09-14");
  await expect(page.getByRole("button", { name: "a.example", exact: true })).toBeVisible();
  await page.getByLabel("Дата кандидата").fill("2026-09-13");
  await expect(panel.getByText("Нет совпадений по фильтрам", { exact: true })).toBeVisible();
  await expect(panel.getByText("Показано 0 из 1 загруженных; всего в запуске: 10", { exact: true })).toBeVisible();
});

test("create draft survives polling and a late response cannot erase a reopened edited draft", async ({ page, api }) => {
  api.runs[0] = fixtureRun("run-a", { status: "running", capabilities: { canStart: false, canRepeat: false, canCancel: true, retryableCount: 0, ahrefsEligibleCount: 0, exportableCount: 0 } });
  api.hold("POST", "/discovery/runs");
  await page.goto("/discovery?run=run-a");
  await page.getByRole("button", { name: "Новый запуск", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Новый запуск", exact: true });
  await dialog.getByLabel("Название запуска").fill("operator draft");
  const readCount = api.requests("GET", "/discovery/runs").length;
  await expect.poll(() => api.requests("GET", "/discovery/runs").length).toBeGreaterThan(readCount);
  await expect(dialog.getByLabel("Название запуска")).toHaveValue("operator draft");
  await dialog.getByRole("button", { name: "Сохранить черновик", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/runs").length).toBe(1);
  expect(api.requests("POST", "/discovery/runs")[0]).toEqual({ method: "POST", path: "/discovery/runs", csrf: "fixture-csrf", body: {
    name: "operator draft", topics: ["linkbuilding forums"], language: "en", region: "us", targetUrl: "https://example.com/", anchor: "VeriFlow",
    sources: ["manual", "serper"], manualText: "", limits: { maxUrls: 100, maxDomains: 100, ahrefsLimit: 0 },
    filters: { seo: { minDomainRating: 10, minOrganicTraffic: 100 } }, respectRobots: true, dryRun: true, startImmediately: false
  } });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Новый запуск", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Новый запуск", exact: true }).click();
  await dialog.getByLabel("Название запуска").fill("newer draft");
  const created = fixtureRun("created", { status: "draft", stats: { totalCandidates: 0, byStatus: {} } });
  api.runs.unshift(created);
  api.candidates.created = [];
  await api.release("POST", "/discovery/runs", created);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Название запуска")).toHaveValue("newer draft");
  await expect(dialog.getByRole("button", { name: "Сохранить черновик", exact: true })).toBeEnabled();
});

test("create numeric failure and API error stay inside the sheet and release busy state", async ({ page, api }) => {
  await page.goto("/discovery?run=run-a");
  await page.getByRole("button", { name: "Новый запуск", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Новый запуск", exact: true });
  await dialog.getByLabel("Лимит URL").fill("1.5");
  await dialog.getByRole("button", { name: "Сохранить черновик", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("целое число от 1 до 500");
  expect(api.requests("POST", "/discovery/runs")).toHaveLength(0);
  await dialog.getByLabel("Лимит URL").fill("100");
  api.overrides.set("POST /discovery/runs", (route) => api.reply(route, { message: "Ошибка фикстуры создания" }, 500));
  await dialog.getByRole("button", { name: "Сохранить черновик", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Ошибка фикстуры создания");
  await expect(dialog.getByRole("button", { name: "Сохранить черновик", exact: true })).toBeEnabled();
  await expect(dialog.getByLabel("Лимит URL")).toHaveValue("100");
});

test("refresh completion does not unlock pending repeat or retarget a newer selection", async ({ page, api }) => {
  api.hold("POST", "/discovery/runs/run-a/repeat");
  await page.goto("/discovery?run=run-a");
  await page.getByRole("button", { name: "Повторить запуск", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/runs/run-a/repeat").length).toBe(1);
  expect(api.requests("POST", "/discovery/runs/run-a/repeat")[0].body).toBeUndefined();
  await page.getByRole("button", { name: "Обновить", exact: true }).click();
  await expect(page.getByRole("button", { name: "Обновить", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Повторить запуск", exact: true })).toBeDisabled();
  await page.getByLabel("Выбранный запуск").selectOption("run-b");
  const repeated = fixtureRun("repeated", { status: "draft", queue: { enqueued: false, error: "fixture queue unavailable" } });
  api.runs.unshift(repeated);
  api.candidates.repeated = [];
  await api.release("POST", "/discovery/runs/run-a/repeat", repeated);
  await expect(page.getByLabel("Выбранный запуск")).toHaveValue("run-b");
  await expect(page.getByRole("button", { name: "Повторить запуск", exact: true })).toBeEnabled();
  expect(api.requests("POST", "/discovery/runs/run-a/repeat")).toHaveLength(1);
});

test("Ahrefs validates integer input and requires confirmation for the same run", async ({ page, api }) => {
  await page.goto("/discovery?run=run-a");
  await page.getByRole("button", { name: "Проверить Ahrefs", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Проверить кандидатов через Ahrefs", exact: true });
  const submit = dialog.getByRole("button", { name: "Запустить проверку", exact: true });
  await expect(submit).toBeDisabled();
  await dialog.getByLabel("Лимит кандидатов").fill("1.5");
  await expect(submit).toBeDisabled();
  await dialog.getByLabel("Лимит кандидатов").fill("2");
  await page.evaluate(() => {
    history.replaceState(history.state, "", "/discovery?run=run-b");
    window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  });
  await expect(page.locator('select[aria-label="Выбранный запуск"]')).toHaveValue("run-b");
  await submit.click();
  await expect(dialog.getByRole("alert")).toContainText("Выбранный запуск изменился");
  expect(api.calls.filter((call) => call.method === "POST")).toHaveLength(0);
  await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
  await page.getByRole("button", { name: "Проверить Ahrefs", exact: true }).click();
  await dialog.getByLabel("Лимит кандидатов").fill("2");
  await dialog.getByLabel("Игнорировать кэш Ahrefs").check();
  await submit.click();
  await expect.poll(() => api.requests("POST", "/discovery/runs/run-b/ahrefs").length).toBe(1);
  expect(api.requests("POST", "/discovery/runs/run-b/ahrefs")[0].body).toEqual({ limit: 2, forceRefresh: true });
});

test("candidate and exclusion requests retain routes, methods, bodies and confirmation", async ({ page, api }) => {
  const candidate = fixtureCandidate("a", "run-a");
  api.overrides.set("POST /discovery/candidates/a/accept", (route) => api.reply(route, { ...candidate, status: "manual_review", rejectionReason: "policy_restricted" }));
  await page.goto("/discovery?run=run-a");
  const row = page.locator(".discovery-candidates-table tbody tr");
  await row.getByRole("button", { name: "Действия", exact: true }).click();
  await page.getByRole("menuitem", { name: "Передать в площадки", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Кандидат не передан в площадки" })).toBeVisible();
  expect(api.requests("POST", "/discovery/candidates/a/accept")[0].body).toBeUndefined();
  await row.getByRole("button", { name: "Действия", exact: true }).click();
  await page.getByRole("menuitem", { name: "Перепроверить", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/candidates/a/recheck").length).toBe(1);
  expect(api.requests("POST", "/discovery/candidates/a/recheck")[0].body).toBeUndefined();
  await row.getByRole("button", { name: "Действия", exact: true }).click();
  await page.getByRole("menuitem", { name: "Отклонить", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "Отклонить кандидата", exact: true });
  await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
  expect(api.requests("POST", "/discovery/candidates/a/reject")).toHaveLength(0);
  await row.getByRole("button", { name: "Действия", exact: true }).click();
  await page.getByRole("menuitem", { name: "Отклонить", exact: true }).click();
  await dialog.getByLabel("Причина").fill(" operator reason ");
  await dialog.getByRole("button", { name: "Отклонить", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/candidates/a/reject").length).toBe(1);
  expect(api.requests("POST", "/discovery/candidates/a/reject")[0].body).toEqual({ reason: "operator reason" });
  await row.getByRole("button", { name: "Действия", exact: true }).click();
  await page.getByRole("menuitem", { name: "В минус-список", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Добавить кандидата в минус-список", exact: true });
  await dialog.getByLabel("Тип цели").selectOption("url");
  await dialog.getByRole("button", { name: "Добавить в минус-список", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/candidates/a/exclude").length).toBe(1);
  expect(api.requests("POST", "/discovery/candidates/a/exclude")[0].body).toEqual({ scope: "global", reason: "policy_restricted", urlOnly: true, expiresAt: null });
  await page.getByRole("tab", { name: "Минус-список", exact: true }).click();
  await page.getByRole("button", { name: "Добавить", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Новое исключение", exact: true });
  await dialog.getByLabel("Домен", { exact: true }).fill("New.Example");
  await dialog.getByLabel("Причина", { exact: true }).fill(" new rule ");
  await dialog.getByRole("button", { name: "Добавить исключение", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/exclusions").length).toBe(1);
  expect(api.requests("POST", "/discovery/exclusions")[0].body).toEqual({ scope: "global", domain: "new.example", reason: "new rule", expiresAt: null });
  const rule = page.locator(".discovery-exclusions-table tbody tr").filter({ hasText: "block.example" });
  await rule.getByRole("button", { name: "Изменить", exact: true }).click();
  await rule.getByLabel("Причина исключения block.example").fill("edited reason");
  await page.getByRole("button", { name: "Обновить", exact: true }).click();
  await expect(rule.getByLabel("Причина исключения block.example")).toHaveValue("edited reason");
  await rule.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect.poll(() => api.requests("PATCH", "/discovery/exclusions/rule-a").length).toBe(1);
  expect(api.requests("PATCH", "/discovery/exclusions/rule-a")[0].body).toEqual({ reason: "edited reason", expiresAt: null });
  await rule.getByRole("button", { name: "Удалить", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Удалить исключение?", exact: true });
  await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
  expect(api.requests("DELETE", "/discovery/exclusions/rule-a")).toHaveLength(0);
  await rule.getByRole("button", { name: "Удалить", exact: true }).click();
  await dialog.getByRole("button", { name: "Удалить", exact: true }).click();
  await expect.poll(() => api.requests("DELETE", "/discovery/exclusions/rule-a").length).toBe(1);
  expect(api.requests("DELETE", "/discovery/exclusions/rule-a")[0].body).toBeUndefined();
});

test("detail failure is not a completed detail view; retry and keyboard tabs recover", async ({ page, api }) => {
  api.overrides.set("GET /discovery/candidates/a", (route) => api.reply(route, { message: "Ошибка карточки" }, 503));
  await page.goto("/discovery?run=run-a");
  await page.getByRole("button", { name: "a.example", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "a.example", exact: true });
  await expect(dialog.getByRole("alert")).toContainText("Ошибка карточки");
  await expect(dialog.locator(".discovery-detail-hero")).toHaveCount(0);
  api.overrides.delete("GET /discovery/candidates/a");
  await dialog.getByRole("button", { name: "Повторить", exact: true }).click();
  await expect(dialog.locator(".discovery-detail-hero")).toBeVisible();
  await page.keyboard.press("Escape");
  const candidatesTab = page.getByRole("tab", { name: "Кандидаты", exact: true });
  await candidatesTab.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Запуски", exact: true })).toBeFocused();
  await expect(page.getByRole("tabpanel", { name: "Запуски", exact: true })).toBeVisible();
  await page.keyboard.press("End");
  await expect(page.getByRole("tab", { name: "Минус-список", exact: true })).toBeFocused();
});

test("server refusals and viewer permissions never become enabled actions", async ({ page, api }) => {
  api.role = "viewer";
  api.runs[0] = fixtureRun("run-a", { capabilities: { canStart: false, canRepeat: false, canCancel: false, retryableCount: 0, ahrefsEligibleCount: 0, exportableCount: 0 } });
  await page.goto("/discovery?run=run-a");
  await expect(page.getByRole("button", { name: "a.example", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Новый запуск", exact: true })).toBeDisabled();
  await expect(page.locator(".discovery-run-toolbar-actions button")).toHaveCount(0);
  await expect(page.locator(".discovery-candidate-actions").getByRole("button", { name: "Действия", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Экспорт", exact: true })).toBeDisabled();
  expect(api.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
});

test("create and start run clears draft on background completion after sheet is closed; reopen shows default draft", async ({ page, api }) => {
  api.hold("POST", "/discovery/runs");
  await page.goto("/discovery?run=run-a");
  const trigger = page.getByRole("button", { name: "Новый запуск", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Новый запуск", exact: true });
  await dialog.getByLabel("Название запуска").fill("already submitted");
  await dialog.getByRole("button", { name: "Запустить анализ", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/runs").length).toBe(1);
  expect(api.requests("POST", "/discovery/runs")[0].body).toMatchObject({
    name: "already submitted",
    startImmediately: true
  });
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(dialog).toHaveCount(0);
  const created = fixtureRun("created", { name: "already submitted", status: "queued", queue: { enqueued: true } });
  api.runs.unshift(created);
  api.candidates.created = [];
  await api.release("POST", "/discovery/runs", created);
  await expect(page.getByRole("status").filter({ hasText: "поставлен в очередь" })).toBeVisible();
  await trigger.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Название запуска")).toHaveValue("");
  expect(api.requests("POST", "/discovery/runs")).toHaveLength(1);
});

test("save draft clears form on background completion after sheet is closed; reopen shows default draft", async ({ page, api }) => {
  api.hold("POST", "/discovery/runs");
  await page.goto("/discovery?run=run-a");
  const trigger = page.getByRole("button", { name: "Новый запуск", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Новый запуск", exact: true });
  await dialog.getByLabel("Название запуска").fill("saved draft");
  await dialog.getByRole("button", { name: "Сохранить черновик", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/runs").length).toBe(1);
  expect(api.requests("POST", "/discovery/runs")[0].body).toMatchObject({
    name: "saved draft",
    startImmediately: false
  });
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(dialog).toHaveCount(0);
  const created = fixtureRun("created-draft", { name: "saved draft", status: "draft" });
  api.runs.unshift(created);
  api.candidates["created-draft"] = [];
  await api.release("POST", "/discovery/runs", created);
  await expect(page.getByRole("status").filter({ hasText: "Черновик «saved draft» сохранён." })).toBeVisible();
  await trigger.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Название запуска")).toHaveValue("");
  expect(api.requests("POST", "/discovery/runs")).toHaveLength(1);
});

test("sheet closed then reopened while create is pending resets unedited form on completion and stays open", async ({ page, api }) => {
  api.hold("POST", "/discovery/runs");
  await page.goto("/discovery?run=run-a");
  const trigger = page.getByRole("button", { name: "Новый запуск", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Новый запуск", exact: true });
  await dialog.getByLabel("Название запуска").fill("pending unedited draft");
  await dialog.getByRole("button", { name: "Сохранить черновик", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/runs").length).toBe(1);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(dialog).toHaveCount(0);
  await trigger.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Название запуска")).toHaveValue("pending unedited draft");
  const created = fixtureRun("created-unedited", { name: "pending unedited draft", status: "draft" });
  api.runs.unshift(created);
  api.candidates["created-unedited"] = [];
  await api.release("POST", "/discovery/runs", created);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Название запуска")).toHaveValue("");
  await expect(dialog.getByRole("button", { name: "Сохранить черновик", exact: true })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Запустить анализ", exact: true })).toBeEnabled();
  expect(api.requests("POST", "/discovery/runs")).toHaveLength(1);
});
