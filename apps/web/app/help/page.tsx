import Link from "next/link";
import {
  ArrowRight,
  BookOpenCheck,
  CheckCircle2,
  ChevronDown,
  CircleHelp,
  ExternalLink,
  Info,
  KeyRound,
  PlayCircle,
  SearchCheck,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  UserCog
} from "lucide-react";
import { PageHeader } from "../../components/PageHeader";
import { navGroups, type NavGroupId } from "../../lib/navigation";
import { StatusDirectory } from "./StatusDirectory";

type GuidePage = {
  purpose: string;
  when: string;
  actions: string[];
  outcome: string;
  problems: string[];
  role?: string;
  adminOnly?: boolean;
};

const guidePages: Record<string, GuidePage> = {
  "/dashboard": {
    purpose: "Главная точка контроля: показывает рабочий фокус, ключевые числа и объекты, которым нужно внимание.",
    when: "Открывайте в начале смены и после массового запуска, чтобы быстро понять текущее состояние системы.",
    actions: [
      "Проверить подсказку «Фокус оператора» и перейти к рекомендованному действию.",
      "Сопоставить активные проекты, очередь, площадки и подтверждённые результаты.",
      "Открыть список объектов, требующих внимания, прежде чем запускать новые операции."
    ],
    outcome: "Понятен следующий безопасный шаг: создать проект, пополнить пул, разобрать очередь или проверить ошибку.",
    problems: [
      "Числа на странице — сводка разных сущностей и не обязаны складываться в одну сумму.",
      "Если операция только что завершилась, нажмите «Обновить» на соответствующей рабочей странице."
    ]
  },
  "/projects": {
    purpose: "Создание целей размещения, импорт ТЗ и управление жизненным циклом проекта.",
    when: "Когда известны номер проекта, целевой URL, анкор и требования к размещению.",
    actions: [
      "Создать проект вручную или скачать шаблон и импортировать XLSX.",
      "Проверить целевой URL, анкор, описание и политику допустимых площадок.",
      "Запустить, приостановить, продолжить или остановить проект, когда действие доступно для его статуса."
    ],
    outcome: "Создан проект с валидным ТЗ; после запуска для него формируются задания и история запусков.",
    problems: [
      "«Недостаточно сайтов из базы» означает, что проекту не хватает подходящих площадок — пополните пул или используйте Discovery.",
      "Повторный запуск создаёт новый цикл работы, а не продолжает завершённый запуск задним числом."
    ]
  },
  "/sites": {
    purpose: "Единая база площадок, intake-кандидаты, подготовка регистрации и безопасное продвижение в рабочий пул.",
    when: "Когда нужно импортировать площадки, подготовить кандидата, провести тесты или проверить готовность сайта к размещению.",
    actions: [
      "Импортировать базу или добавить площадку вручную и провести исследование.",
      "Проверить intake-кандидатов, маршрут, готовность, тесты и причину следующего шага.",
      "Продвигать кандидата в активную базу только после успешного теста и прохождения gate-проверок.",
      "Открывать детали регистрации, размещения и публичной поверхности при ручном разборе."
    ],
    outcome: "Подходящая площадка проходит путь от кандидата до рабочего статуса; неподходящая остаётся на проверке или отклоняется с причиной.",
    problems: [
      "«Принят» в Discovery ещё не означает «Активна» в площадках.",
      "Наличие публичной страницы и возможность автоматизированного размещения — разные признаки.",
      "Перед ручным повтором изучите тесты, карту сайта и рекомендуемый следующий шаг."
    ]
  },
  "/jobs": {
    purpose: "Текущая очередь и история выполнения операций по проектам и площадкам.",
    when: "После запуска проекта, проверки или другой фоновой операции.",
    actions: [
      "Отфильтровать задания по статусу и открыть технические детали нужной строки.",
      "Повторить только задачу, для которой интерфейс показывает доступное действие.",
      "Запустить восстановление зависших заданий, если операция действительно потеряла исполнителя."
    ],
    outcome: "Понятно, выполняется ли задача, завершилась ли она успешно или требует повторной/ручной проверки.",
    problems: [
      "Не повторяйте ещё выполняющуюся задачу: дождитесь завершения или подтверждённого зависания.",
      "«Исчерпаны попытки» (dead_letter) требует разбора причины, а не бесконечных повторов."
    ]
  },
  "/results": {
    purpose: "Список сохранённых успешных размещений с URL, анкором, датой и классом публичной ссылки.",
    when: "Чтобы проверить фактический результат проекта и открыть полную карточку размещения.",
    actions: [
      "Найти размещение по проекту, площадке или URL.",
      "Открыть карточку и проверить полный URL, анкор, дату и технические признаки.",
      "Использовать класс ссылки как отдельную характеристику публичности, а не как статус задания."
    ],
    outcome: "Подтверждено, где сохранён результат и каким публичным классом он обладает.",
    problems: [
      "Успешное сохранение не гарантирует индексирование поисковой системой.",
      "`public_nofollow`, `non_indexable` и `blocked` — классы результата, а не ошибки очереди."
    ]
  },
  "/discovery": {
    purpose: "Отдельный модуль поиска, проверки и отбора новых площадок перед передачей в основную базу.",
    when: "Когда текущего пула недостаточно или нужны новые кандидаты по теме, языку и региону.",
    actions: [
      "Создать безопасный черновик или новый запуск с проектом либо без него.",
      "Выбрать ручной список, Serper или SerpApi, задать темы, регион и ограниченные лимиты.",
      "Просмотреть карточку кандидата, технические сигналы, индексируемость и необязательные Ahrefs-метрики.",
      "Принять, перепроверить, отклонить или добавить кандидата в глобальный/проектный минус-список.",
      "После принятия проверить созданный intake-кандидат уже в разделе «Площадки»."
    ],
    outcome: "Подходящий кандидат передан в intake площадок; решение и причина сохраняются в запуске Discovery.",
    problems: [
      "Технические признаки индексируемости не гарантируют реальное присутствие страницы в поисковой выдаче.",
      "Ahrefs расходует API units: по умолчанию он выключен и запускается с явным лимитом.",
      "Истёкшее правило минус-списка сохраняется в истории, но больше не блокирует кандидатов."
    ]
  },
  "/crowd-approvals": {
    purpose: "Отдельный контур подготовки и операторского согласования крауд-размещений без автоматической публикации.",
    when: "Когда нужно выбрать релевантную ветку либо раздел для новой темы и утвердить точный текст размещения.",
    actions: [
      "Создать plan, связав активный запуск проекта, target link и допущенную smoke-tested площадку.",
      "Запустить ограниченный read-only сбор кандидатов на уже допущенной площадке.",
      "Проверить релевантность, форму ответа или новой темы, правила площадки и сигналы риска.",
      "Выбрать возможность, создать неизменяемую ревизию текста и зафиксировать решение оператора.",
      "Перед одобрением сверить permission evidence, scenario version, срок и snapshot hash."
    ],
    outcome: "Сохранены проверяемый approval snapshot и blocked outbox envelope; внешнее размещение и consumer остаются выключены в shadow mode.",
    problems: [
      "Если правила площадки не удалось прочитать, возможность остаётся на ручной проверке.",
      "Наличие релевантной открытой ветки блокирует создание новой темы.",
      "Любое изменение текста требует новой ревизии и повторного решения."
    ],
    role: "Просмотр доступен наблюдателю; создание ревизий и решения доступны оператору и администратору."
  },
  "/checks": {
    purpose: "Очередь диагностических проверок и решений по восстановлению площадок.",
    when: "Когда системе требуется подтверждение оператора или повторная проверка сайта.",
    actions: [
      "Поставить доступные проверки в очередь и дождаться результата.",
      "Открыть детали: причину, рекомендацию ремонта, контекст и материалы.",
      "Одобрить или отклонить рекомендацию только после проверки доказательств."
    ],
    outcome: "Проблема получила проверенный диагноз и управляемое решение: повторить, исправить, отключить или оставить на ручном контроле.",
    problems: [
      "Не путайте статус выполнения проверки с решением по ремонту.",
      "Старые завершённые записи могут отсутствовать в текущем рабочем представлении."
    ]
  },
  "/errors": {
    purpose: "Текущие диагностированные проблемы с причиной, материалами и рекомендуемым действием.",
    when: "Если задание, проверка или площадка завершились ошибкой либо требуют ручного разбора.",
    actions: [
      "Открыть «Подробнее» и прочитать класс диагностики, причину и рекомендацию.",
      "Проверить артефакты и связанный объект перед изменением его состояния.",
      "Перейти к проверке или повтору только тогда, когда причина устранена."
    ],
    outcome: "Оператор понимает причину сбоя и выполняет безопасное следующее действие вместо слепого повтора.",
    problems: [
      "Класс диагностики и текст ошибки могут быть динамическими — это не закрытый словарь статусов.",
      "Не отключайте площадку только по короткому сообщению: сначала проверьте детали и артефакты."
    ]
  },
  "/reports": {
    purpose: "Формирование и скачивание XLSX/CSV с актуальными результатами проекта.",
    when: "После проверки результатов, когда нужен файл для передачи или архива.",
    actions: [
      "Выбрать проект и сформировать отчёт из текущих сохранённых результатов.",
      "Скачать готовый файл и проверить отметку неполного отчёта, если она показана."
    ],
    outcome: "Получен файл с актуальными доступными результатами; формирование отчёта не запускает новые размещения.",
    problems: [
      "Пустой отчёт означает отсутствие подходящих результатов, а не автоматическую ошибку экспорта.",
      "Перед выгрузкой обновите данные, если задания завершились только что."
    ]
  },
  "/proxies": {
    purpose: "Операционный список прокси: импорт, доступность, ошибки и последняя проверка подключения.",
    when: "Перед массовым запуском или при сетевых ошибках регистрации и размещения.",
    actions: [
      "Импортировать TXT/CSV и проверить отдельный endpoint либо весь список.",
      "Сопоставить статус, количество ошибок, страну, тип и время последней проверки.",
      "Для изменения назначения открыть «Настройки»: сама страница прокси не управляет пулами."
    ],
    outcome: "Понятно, какие endpoint доступны; учётные данные остаются скрытыми как secret refs.",
    problems: [
      "Активный endpoint ещё должен состоять в активном pool с разрешённым назначением placement.",
      "Повторные сетевые ошибки требуют проверки провайдера и назначения, а не раскрытия секрета."
    ],
    role: "Импорт и проверки доступны оператору; назначение pool выполняет администратор."
  },
  "/emails": {
    purpose: "Операционный пул почтовых аккаунтов для регистраций без отображения паролей.",
    when: "Чтобы проверить наличие доступных аккаунтов, источник импорта и состояние использования.",
    actions: [
      "Импортировать TXT/CSV и отфильтровать аккаунты по локализованному статусу.",
      "Проверить провайдера, источник и наличие сохранённого secret ref.",
      "Изменение статуса и служебной заметки выполнять через «Настройки»."
    ],
    outcome: "Оператор видит доступность почтового ресурса, не получая доступ к паролю.",
    problems: [
      "«Зарезервирована» означает временное использование ресурсом и не равно постоянной поломке.",
      "Если аккаунт помечен ошибкой, сначала проверьте источник и связанный процесс регистрации."
    ],
    role: "Импорт доступен оператору; ручное изменение статуса требует администратора."
  },
  "/settings": {
    purpose: "Просмотр готовности окружения, лимитов и административное управление ресурсами и пользователями.",
    when: "Когда нужно понять, почему ресурс не участвует в работе, или изменить системное назначение.",
    actions: [
      "Просмотреть наличие runtime-секретов, лимиты очереди и рабочие параметры.",
      "Управлять proxy pools и назначением endpoint → pool.",
      "Изменять безопасные статусы почт, заметки, пользователей, роли и активность."
    ],
    outcome: "Системные зависимости настроены и понятно, какие изменения требуют redeploy.",
    problems: [
      "Runtime-секреты и лимиты здесь только отображаются; они меняются через окружение и развёртывание.",
      "Удаление или отключение ресурса может повлиять на текущую очередь — сначала проверьте активные операции."
    ],
    role: "Просмотр доступен всем ролям; перечисленные изменения доступны только администратору.",
    adminOnly: true
  }
};

const groupAnchors: Record<NavGroupId, string> = {
  workspace: "work",
  discovery: "discovery",
  crowd: "crowd",
  control: "control",
  system: "system"
};

const quickLinks = [
  { href: "#quick-start", label: "Быстрый старт" },
  { href: "#work", label: "Работа" },
  { href: "#discovery", label: "Модуль поиска" },
  { href: "#crowd", label: "Крауд-модуль" },
  { href: "#control", label: "Контроль" },
  { href: "#system", label: "Система" },
  { href: "#statuses", label: "Статусы" }
];

const standardRoute = ["Создать проект", "Проверить площадки", "Запустить проект", "Следить за заданиями", "Проверить результаты", "Скачать отчёт"];
const discoveryRoute = ["Создать Discovery-запуск", "Проверить кандидатов", "Передать в площадки", "Провести тесты", "Активировать площадку", "Использовать в проекте"];
const discoveryPipeline = ["Темы и проект", "Источники", "Минус-список", "Техническая проверка", "Индексируемость", "Ahrefs", "Решение", "Intake площадок"];

function GuideDetails({ title, items, warning = false }: { title: string; items: string[]; warning?: boolean }) {
  return (
    <details className={`guide-card-details${warning ? " is-warning" : ""}`}>
      <summary>
        <span>{title}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>
    </details>
  );
}

function FlowTrack({ title, subtitle, steps, variant }: { title: string; subtitle: string; steps: string[]; variant: "standard" | "discovery" }) {
  return (
    <article className={`guide-route-card guide-route-card--${variant}`}>
      <div className="guide-route-head">
        {variant === "discovery" ? <SearchCheck size={20} /> : <PlayCircle size={20} />}
        <div><h3>{title}</h3><p>{subtitle}</p></div>
      </div>
      <ol className="guide-route-steps">
        {steps.map((step, index) => (
          <li key={step}>
            <span>{index + 1}</span>
            <strong>{step}</strong>
            {index < steps.length - 1 ? <ArrowRight size={15} aria-hidden="true" /> : null}
          </li>
        ))}
      </ol>
    </article>
  );
}

export default function HelpPage() {
  return (
    <>
      <PageHeader
        title="Рабочий справочник VeriFlow"
        subtitle="Понятный маршрут от проекта или поиска новых площадок до проверенного результата и отчёта."
      />

      <nav className="guide-toc" aria-label="Содержание инструкции">
        {quickLinks.map((item) => <a key={item.href} href={item.href}>{item.label}</a>)}
      </nav>

      <div className="guide-page">
        <section id="quick-start" className="guide-section guide-section--hero" aria-labelledby="quick-start-title">
          <div className="guide-section-heading">
            <span className="guide-section-icon"><Sparkles size={19} /></span>
            <div>
              <p className="guide-eyebrow">Начните отсюда</p>
              <h2 id="quick-start-title">Два рабочих маршрута</h2>
              <p>Используйте готовый пул или сначала найдите новые площадки. Оба маршрута сходятся перед запуском проекта.</p>
            </div>
          </div>

          <div className="guide-routes">
            <FlowTrack title="Готовый пул" subtitle="Когда подходящие площадки уже есть в базе" steps={standardRoute} variant="standard" />
            <FlowTrack title="Через Discovery" subtitle="Когда пул нужно пополнить новыми кандидатами" steps={discoveryRoute} variant="discovery" />
          </div>

          <div className="guide-merge-note" role="note">
            <ShieldCheck size={20} />
            <div>
              <strong>Точка безопасного объединения</strong>
              <p>Принятый кандидат Discovery сначала становится intake-кандидатом в «Площадках». Только после тестов и gate-проверок он может стать активной площадкой для проекта.</p>
            </div>
          </div>

          <div className="guide-conventions" aria-label="Основные правила интерфейса">
            <div><span className="guide-convention-icon is-primary"><PlayCircle size={17} /></span><p><strong>Синяя кнопка</strong> — основное действие страницы.</p></div>
            <div><span className="guide-convention-icon"><BookOpenCheck size={17} /></span><p><strong>Подробнее</strong> — причина, контекст и технические материалы.</p></div>
            <div><span className="guide-convention-icon"><CheckCircle2 size={17} /></span><p><strong>Обновить</strong> — повторная загрузка данных без запуска новой операции.</p></div>
            <div><span className="guide-convention-icon is-danger"><TriangleAlert size={17} /></span><p><strong>Красное действие</strong> — исключение или отключение после проверки деталей.</p></div>
          </div>
        </section>

        {navGroups.map((group) => {
          const visibleItems = group.items.filter((item) => item.href !== "/help");
          const sectionId = groupAnchors[group.id];
          return (
            <section key={group.id} id={sectionId} className={`guide-section guide-section--${group.id}`} aria-labelledby={`${sectionId}-title`}>
              <div className="guide-section-heading">
                <span className="guide-section-mark" aria-hidden="true" />
                <div>
                  <p className="guide-eyebrow">{group.id === "discovery" || group.id === "crowd" ? "Отдельный рабочий контур" : "Раздел интерфейса"}</p>
                  <h2 id={`${sectionId}-title`}>{group.label}</h2>
                  <p>{group.id === "workspace" ? "Создание, выполнение и подтверждение основной работы." : group.id === "discovery" ? "Поиск и безопасный отбор новых площадок." : group.id === "crowd" ? "Подготовка веток и текстов к операторскому согласованию." : group.id === "control" ? "Диагностика, решения и выдача результата." : "Ресурсы, готовность окружения и административная конфигурация."}</p>
                </div>
              </div>

              {group.id === "discovery" ? (
                <div className="guide-pipeline" aria-label="Конвейер Discovery">
                  {discoveryPipeline.map((step, index) => (
                    <div key={step} className="guide-pipeline-step">
                      <span>{index + 1}</span><strong>{step}</strong>
                      {index < discoveryPipeline.length - 1 ? <ArrowRight size={15} aria-hidden="true" /> : null}
                    </div>
                  ))}
                </div>
              ) : null}

              <div className={`guide-card-grid${group.id === "discovery" || group.id === "crowd" ? " is-single" : ""}`}>
                {visibleItems.map((item) => {
                  const content = guidePages[item.href];
                  if (!content) return null;
                  const Icon = item.icon;
                  return (
                    <article key={item.href} className="guide-page-card" data-guide-href={item.href}>
                      <header className="guide-card-head">
                        <span className="guide-card-icon"><Icon size={20} /></span>
                        <div>
                          <div className="guide-card-title-row">
                            <h3>{item.label}</h3>
                            {content.adminOnly ? <span className="guide-admin-badge"><KeyRound size={12} />Нужен администратор</span> : null}
                          </div>
                          <p>{content.purpose}</p>
                        </div>
                      </header>

                      <div className="guide-when"><Info size={16} /><p><strong>Когда открывать:</strong> {content.when}</p></div>
                      <div className="guide-card-accordions">
                        <GuideDetails title="Основные действия" items={content.actions} />
                        <GuideDetails title="Ожидаемый результат" items={[content.outcome]} />
                        <GuideDetails title="Статусы и возможные проблемы" items={content.problems} warning />
                        {content.role ? <GuideDetails title={content.adminOnly ? "Права и ограничения" : "Роли"} items={[content.role]} /> : null}
                      </div>
                      <Link className="guide-card-link" href={item.href}>Открыть раздел <ExternalLink size={15} /></Link>
                    </article>
                  );
                })}
              </div>

              {group.id === "discovery" ? (
                <div className="guide-example-grid">
                  <article className="guide-example-card">
                    <p className="guide-eyebrow">Безопасный пример проекта</p>
                    <h3>Демонстрационный запуск</h3>
                    <dl>
                      <div><dt>Номер</dt><dd>DEMO-001</dd></div>
                      <div><dt>Целевой URL</dt><dd><code>https://example.com/product</code></dd></div>
                      <div><dt>Анкор</dt><dd>VeriFlow demo</dd></div>
                      <div><dt>Режим</dt><dd>Проверка без production-данных</dd></div>
                    </dl>
                  </article>
                  <article className="guide-example-card">
                    <p className="guide-eyebrow">Discovery dry-run</p>
                    <h3>Проверка гипотезы с малыми лимитами</h3>
                    <dl>
                      <div><dt>Темы</dt><dd>public community, product forum</dd></div>
                      <div><dt>Язык / регион</dt><dd>en / us</dd></div>
                      <div><dt>Источники</dt><dd>Ручной список + Serper</dd></div>
                      <div><dt>Лимиты</dt><dd>20 URL · 10 доменов</dd></div>
                      <div><dt>Безопасность</dt><dd>robots.txt включён · тестовый запуск включён</dd></div>
                      <div><dt>Ahrefs</dt><dd>выключен · лимит 0</dd></div>
                    </dl>
                  </article>
                </div>
              ) : null}

              {group.id === "system" ? (
                <details className="guide-admin-panel">
                  <summary><span><UserCog size={18} />Для администратора</span><ChevronDown size={17} /></summary>
                  <div>
                    <p>Просматривать настройки могут все роли. Следующие изменения выполняет только администратор:</p>
                    <ul>
                      <li>создание и изменение proxy pools;</li>
                      <li>назначение endpoint → pool и разрешённого применения placement;</li>
                      <li>изменение статусов и безопасных заметок почтовых аккаунтов;</li>
                      <li>создание пользователей, изменение ролей и активности.</li>
                    </ul>
                    <p><strong>Важно:</strong> runtime-секреты и лимиты в интерфейсе доступны только для чтения. Их изменение выполняется через окружение и новое развёртывание.</p>
                  </div>
                </details>
              ) : null}
            </section>
          );
        })}

        <section id="statuses" className="guide-section guide-section--statuses" aria-labelledby="statuses-title">
          <div className="guide-section-heading">
            <span className="guide-section-icon"><CircleHelp size={19} /></span>
            <div>
              <p className="guide-eyebrow">Контекстный словарь</p>
              <h2 id="statuses-title">Статусы и обозначения</h2>
              <p>Одинаковый исходный статус может означать разное для проекта, задания или ресурса. Ищите по русскому названию, коду или смыслу.</p>
            </div>
          </div>
          <StatusDirectory />
        </section>

        <section className="guide-troubleshooting" aria-labelledby="troubleshooting-title">
          <div className="guide-section-heading">
            <span className="guide-section-icon"><CircleHelp size={19} /></span>
            <div><p className="guide-eyebrow">Если что-то пошло не так</p><h2 id="troubleshooting-title">Порядок безопасного разбора</h2></div>
          </div>
          <ol>
            <li><span>1</span><p><strong>Обновите данные.</strong> Убедитесь, что операция действительно завершилась.</p></li>
            <li><span>2</span><p><strong>Откройте детали.</strong> Прочитайте причину, контекст, рекомендацию и артефакты.</p></li>
            <li><span>3</span><p><strong>Перейдите в «Проверки» или «Ошибки».</strong> Найдите связанный объект и подтверждённое следующее действие.</p></li>
            <li><span>4</span><p><strong>Повторите или примите решение.</strong> Только если действие доступно и исходная причина устранена.</p></li>
            <li><span>5</span><p><strong>Исключайте после проверки.</strong> Отключение площадки и минус-список должны быть осознанным финальным решением.</p></li>
          </ol>
        </section>
      </div>
    </>
  );
}
