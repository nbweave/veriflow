# Crowd Placement

Изолированный предметный модуль планирования и операторского согласования крауд-размещений.

## Реализованная граница планирования + VNext execution

- Модуль использует существующие `Project`, `ProjectRun`, `TargetLink`, `Site`, `SiteScenario` и `SitePermissionEvidence`.
- `DiscoveryCandidate` используется только как provenance; approval-состояния в `Discovery` не добавляются.
- Handoff использует существующую цепочку `DiscoveryCandidate → SiteIntakeCandidate → Site`; площадка должна быть active, automation-allowed и иметь active passed-smoke scenario.
- Opportunity, наблюдения, версии текста и решения хранятся отдельно и привязаны к одному project/site/target контексту.
- Read-only collector обходит только явно допущенный домен, соблюдает `robots.txt`, лимиты глубины/страниц/времени и сохраняет наблюдения без публикации.
- Approval фиксирует immutable snapshot hash, policy/terms hash, scenario version, permission evidence и TTL.
- Exact permissions выдаются существующим authorized-site registry через `thread:reply`/`topic:create`; отдельного permission store у Crowd нет.
- Draft ссылается только на существующий `SiteAccountCredential`, секреты и исходный email в snapshot не попадают.
- TTL, scenario, permission, terms/policy, identity и selected revision регулярно перепроверяются; несоответствие отзывает approval.
- Approval и blocked dispatch-intent сохраняются транзакционно; утверждённые title/body/target и snapshot hash становятся неизменяемым placement intent.
- По умолчанию внешняя публикация запрещена. Запуск требует одновременно `PLACEMENT_MUTATION_ENABLED=true`, точный `CROWD_WRITE_ALLOWED_SITE_IDS`, разрешения площадки, existing credential, approved KNOWN semantic adapter и готовый VNext browser runtime.
- После approval Crowd больше не создаёт новый legacy `Job`. Для каждого согласованного плана создаётся ровно один project-owned `PlacementConveyor`, а вся партия допускается атомарно только после подготовки полного набора.
- Канонический fulfillment worker выполняет clean login, placement, persistence proof, reconciliation и fresh anonymous verification. Registration и CAPTCHA для первой Crowd-границы запрещены (`maxRegistrationSubmissions=0`, `maxCaptchaSolves=0`).
- Повтор queue-запроса использует те же outbox/conveyor bindings. Неоднозначная mutation не повторяется; её разбирает общий VNext reconciliation.
- Crowd-проекция принимает успех только из канонического VNext `VERIFIED_PUBLIC` evidence и не запускает второй verifier или mutation. Исторический Job-path сохранён только для reconciliation уже существующих legacy-записей до завершения cutover.

Операторский экран доступен в `/crowd-approvals`: он позволяет собрать кандидатов, выбрать существующую ветку или раздел для новой темы, создать immutable-ревизию текста и зафиксировать решение.

## Операторский путь

1. При создании проекта выбирается `placementWorkflow=forum_approval`.
2. Обычный `POST /projects/:id/start` создаёт `ProjectRun(status=planning)`, выбирает площадки общим `selectSitesForProject` и создаёт crowd plans без `Job`.
3. `POST /crowd-plans/:id/collect-async` сохраняет bounded read-only request в PostgreSQL; внутренний scheduler выполняет его без BullMQ placement queue.
4. Collector автоматически связывает promoted Discovery provenance, сохраняет first/last post evidence, publication capability, terms hash и hard-gate reasons.
5. Оператор выбирает opportunity, использует Generate/Regenerate или ручную edit-as-new-revision и проверяет policy matrix.
6. Approval требует `termsAccepted` и `placementWriteConfirmed`; для approved snapshot создаётся `CrowdDispatchOutbox(state=blocked)`.
7. Если controlled write разрешён для точного Site, оператор отдельно нажимает постановку approved snapshot в очередь. Approval сам по себе ничего не публикует.
8. API повторно проверяет всю согласованную партию, exact adapters, permissions, accounts и budget, переводит `ProjectRun.executionOwner` в `vnext`, создаёт по одному `PlacementConveyor` и атомарно допускает точный набор.
9. Канонический worker повторяет runtime gates и перед submit создаёт общий mutation intent. CAPTCHA/2FA, закрытая ветка, потеря scope/account/adapter останавливают только соответствующий домен.
10. После placement общий verifier доказывает persistence и публичную ссылку в свежем anonymous context; Crowd только проецирует канонический terminal result.
11. Pause/resume/stop используют общий project lifecycle lock. После передачи во VNext отдельная отмена Crowd plan запрещена: оператор управляет всем project run, а незавершённое состояние проходит reconciliation.

## Настраиваемые shadow limits

- `CROWD_SITE_CONTEXTS_PER_HOUR` — максимум observation contexts на площадку в час, default `20`.
- `CROWD_SITE_CONTEXTS_PER_DAY` — максимум observation contexts на площадку за сутки, default `100`.
- `CROWD_PROJECT_PLANS_PER_HOUR` — максимум новых plans проекта в час, default `25`.
- `CROWD_PROJECT_PLANS_PER_DAY` — максимум новых plans проекта за сутки, default `100`.
- `CROWD_ACCOUNT_DRAFTS_PER_HOUR` — максимум revisions на site account в час, default `10`.
- `CROWD_ACCOUNT_DRAFTS_PER_DAY` — максимум revisions на site account за сутки, default `50`.
- `CROWD_APPROVAL_MAINTENANCE_INTERVAL_MS` — interval async collector/approval maintenance, минимум `10000`, default `10000`.
- `PLACEMENT_MUTATION_ENABLED` — общий VNext placement gate, default/fail-closed `false`.
- `CROWD_WRITE_ALLOWED_SITE_IDS` — обязательный точный comma-separated allowlist внутренних `Site.id`; пустой список блокирует все записи.
- `CROWD_MODERATION_TIMEOUT_HOURS` — срок ожидания публичной модерации, default `168` (7 дней).
- `WORKER_CONTROLLED_PRIVATE_HOSTS` — точный allowlist зарезервированных `.test` hosts только для локального synthetic smoke; production default обязан оставаться пустым.

## Ограничения первой VNext-границы

- План должен иметь approved exact `SEMANTIC_BROWSER` adapter с login route; UNKNOWN и неисполняемый adapter остаются blocked/adapter repair.
- Используется только подтверждённый existing account. Fresh registration, CAPTCHA и AI route planning во время KNOWN execution запрещены.
- Любой crash/timeout после mutation intent обрабатывается общим VNext reconciliation без слепого повторения submit.
- Миграция `20260824160000_crowd_vnext_dispatch_binding` добавляет уникальную outbox→conveyor связь и отдельный счётчик bounded preparation recovery. До её применения новый post-approval запуск включать нельзя.
