"use client";

import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Bot, BrainCircuit, Gauge, KeyRound, LockKeyhole, RefreshCcw, Search } from "lucide-react";
import { AdminCell, AdminPanel, AdminTable, AdminTableWrap, EntityCell } from "../../components/AdminTable";
import { CellText } from "../../components/CellText";
import { PageHeader } from "../../components/PageHeader";
import { StatusBadge } from "../../components/StatusBadge";
import { apiFetch } from "../../lib/api";
import { findHelpStatus } from "../../lib/help-status-catalog";
import { canAssignAdminRole, canManageSettingsUsers, type SettingsRole } from "./user-management";

interface SettingsStatus {
  openai: { configured: boolean };
  ahrefs?: { configured: boolean };
  serper?: { configured: boolean };
  openaiBaseUrl: string;
  captcha: { capMonsterConfigured: boolean; capGuruConfigured: boolean; ruCaptchaConfigured: boolean; capMonsterBaseUrl: string; capGuruBaseUrl: string; ruCaptchaBaseUrl: string };
  worker: {
    callbackTokenConfigured: boolean;
    concurrency: number;
    legacyExecutorConfigured: boolean;
    legacy_templateTasksRunnerConfigured: boolean;
    legacy_templateBlogCTaskConfigured: boolean;
    legacy_templateVocalTaskConfigured: boolean;
  };
  scaling: {
    targetProjects: number;
    targetLinksPerProject: number;
    targetWorkerConcurrency: number;
    workerConcurrency: number;
    queueAdmissionEnabled: boolean;
    maxWaitingJobs: number;
    maxActiveJobs: number;
    perDomainConcurrency: number;
    perSiteConcurrency: number;
    runtimeThrottleRetryDelayMs: number;
    resourceLeaseTtlSeconds: number;
    siteCooldownMinutes: number;
    siteCooldownFailureThreshold: number;
    projectBatchMaxProjects: number;
    projectBatchWaveSize: number;
    targetConcurrencyReady: boolean;
  };
  security: {
    secretsAreRuntimeOnly: boolean;
    adminTotpRequired: boolean;
    mutableRuntimePolicies: boolean;
    runtimePolicySource: string;
  };
}

interface CurrentUser {
  sub: string;
  email: string;
  role: SettingsRole;
}

interface SettingsUser {
  id: string;
  email: string;
  role: SettingsRole;
  isActive: boolean;
  totpEnabled: boolean;
  totpConfigured: boolean;
  createdAt: string;
  updatedAt: string;
}

interface SecretItem {
  name: string;
  env: string;
  description: string;
  configured?: boolean;
  detail?: ReactNode;
  icon: ReactNode;
}

interface SettingsMetric {
  label: string;
  value: ReactNode;
  status?: ReactNode;
}

interface SettingsGroup {
  title: string;
  rows: Array<{ label: string; value: ReactNode }>;
}

function yesNo(value: boolean | undefined) {
  if (value === undefined) return <span className="muted">-</span>;
  const status = value ? "active" : "inactive";
  return <StatusBadge status={status} label={formatSettingsIndicator(status)} />;
}

function secretStatus(value: boolean | undefined) {
  const status = value === undefined ? "unknown" : value ? "active" : "missing";
  return <StatusBadge status={status} label={formatSettingsIndicator(status)} />;
}

function formatSettingsIndicator(status: string) {
  return findHelpStatus("system", "settings-indicator", status)?.labelRu ?? status;
}

function formatNumber(value: number | undefined) {
  return value === undefined ? "-" : value.toLocaleString("ru-RU");
}

function formatMs(value: number | undefined) {
  return value === undefined ? "-" : `${value.toLocaleString("ru-RU")} мс`;
}

function formatSeconds(value: number | undefined) {
  return value === undefined ? "-" : `${value.toLocaleString("ru-RU")} сек`;
}

function formatMinutes(value: number | undefined) {
  return value === undefined ? "-" : `${value.toLocaleString("ru-RU")} мин`;
}

function SettingsMetricStrip({ metrics }: { metrics: SettingsMetric[] }) {
  return (
    <div className="settings-metric-strip">
      {metrics.map((metric) => (
        <div className="settings-metric" key={metric.label}>
          <span>{metric.label}</span>
          <strong>{metric.value}</strong>
          {metric.status ? <div className="settings-metric-status">{metric.status}</div> : null}
        </div>
      ))}
    </div>
  );
}

function SettingsConfigGroups({ groups }: { groups: SettingsGroup[] }) {
  return (
    <div className="settings-config-groups">
      {groups.map((group) => (
        <section className="settings-config-group" key={group.title}>
          <h4>{group.title}</h4>
          <div className="settings-config-rows">
            {group.rows.map((row) => (
              <div className="settings-config-row" key={row.label}>
                <span>{row.label}</span>
                <div className="settings-config-value">{row.value}</div>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

export default function SettingsPage() {
  const [settings, setSettings] = useState<SettingsStatus | null>(null);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [users, setUsers] = useState<SettingsUser[]>([]);
  const [userForm, setUserForm] = useState({ email: "", password: "", role: "operator" as Exclude<SettingsRole, "admin"> });
  const [userBusy, setUserBusy] = useState(false);
  const [updatingUserId, setUpdatingUserId] = useState<string | null>(null);
  const [message, setMessage] = useState("");

  async function load() {
    setMessage("");
    try {
      const [nextSettings, nextCurrentUser, nextUsers] = await Promise.all([
        apiFetch<SettingsStatus>("/settings"),
        apiFetch<CurrentUser>("/auth/me"),
        apiFetch<SettingsUser[]>("/settings/users")
      ]);
      setSettings(nextSettings);
      setCurrentUser(nextCurrentUser);
      setUsers(nextUsers);
    } catch (error) {
      setSettings(null);
      setCurrentUser(null);
      setUsers([]);
      setMessage(error instanceof Error ? error.message : "Не удалось загрузить настройки");
    }
  }

  async function createUser(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManageSettingsUsers(currentUser?.role)) return;
    setUserBusy(true);
    setMessage("");
    try {
      const user = await apiFetch<SettingsUser>("/settings/users", {
        method: "POST",
        body: JSON.stringify(userForm)
      });
      setUsers((current) => [...current, user]);
      setUserForm({ email: "", password: "", role: "operator" });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Не удалось создать пользователя");
    } finally {
      setUserBusy(false);
    }
  }

  async function updateUser(user: SettingsUser, patch: Partial<Pick<SettingsUser, "role" | "isActive">>) {
    if (!canManageSettingsUsers(currentUser?.role)) return;
    setUpdatingUserId(user.id);
    setMessage("");
    try {
      const updated = await apiFetch<SettingsUser>(`/settings/users/${user.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch)
      });
      setUsers((current) => current.map((item) => item.id === updated.id ? updated : item));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Не удалось обновить пользователя");
    } finally {
      setUpdatingUserId(null);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const canManageUsers = canManageSettingsUsers(currentUser?.role);

  const secretItems: SecretItem[] = [
    {
      name: "OpenAI",
      env: "OPENAI_API_KEY",
      description: "AI-диагностика ошибок и вспомогательные рекомендации по repair workflow.",
      configured: settings?.openai.configured,
      detail: <CellText value={settings?.openaiBaseUrl ?? "https://api.openai.com/v1"} />,
      icon: <BrainCircuit size={18} />
    },
    {
      name: "Ahrefs",
      env: "AHREFS_API_KEY",
      description: "SEO-метрики Discovery: DR, UR, organic traffic, refdomains и backlinks.",
      configured: settings?.ahrefs?.configured,
      detail: "Batch Analysis API",
      icon: <KeyRound size={18} />
    },
    {
      name: "Serper",
      env: "SERPER_API_KEY",
      description: "Google SERP provider для автоматического поиска URL-кандидатов в Discovery.",
      configured: settings?.serper?.configured,
      detail: "google.serper.dev/search",
      icon: <Search size={18} />
    },
    {
      name: "CapMonster",
      env: "CAPMONSTER_API_KEY",
      description: "Решение captcha-задач через внешний provider.",
      configured: settings?.captcha.capMonsterConfigured,
      detail: <CellText value={settings?.captcha.capMonsterBaseUrl ?? "https://api.capmonster.cloud"} />,
      icon: <Bot size={18} />
    },
    {
      name: "Cap.Guru",
      env: "CAPGURU_API_KEY",
      description: "Резервный captcha-provider для сценариев, где нужен альтернативный баланс.",
      configured: settings?.captcha.capGuruConfigured,
      detail: <CellText value={settings?.captcha.capGuruBaseUrl ?? "https://api2.cap.guru"} />,
      icon: <Bot size={18} />
    },
    {
      name: "RuCaptcha",
      env: "RUCAPTCHA_API_KEY",
      description: "Токены, распознавание текста, сетки и координаты — метод выбирается по типу CAPTCHA.",
      configured: settings?.captcha.ruCaptchaConfigured,
      detail: <CellText value={settings?.captcha.ruCaptchaBaseUrl ?? "https://api.rucaptcha.com"} />,
      icon: <Bot size={18} />
    },
    {
      name: "Worker callback",
      env: "WORKER_CALLBACK_TOKEN",
      description: "Подпись callback-запросов между worker и API.",
      configured: settings?.worker.callbackTokenConfigured,
      detail: "Runtime token",
      icon: <LockKeyhole size={18} />
    }
  ];

  const scalingMetrics: SettingsMetric[] = [
    {
      label: "Нагрузка",
      value: `${formatNumber(settings?.scaling.targetProjects)} x ${formatNumber(settings?.scaling.targetLinksPerProject)}`
    },
    {
      label: "Worker concurrency",
      value: `${formatNumber(settings?.scaling.workerConcurrency)} / ${formatNumber(settings?.scaling.targetWorkerConcurrency)}`,
      status: settings
        ? <StatusBadge status={settings.scaling.targetConcurrencyReady ? "ready" : "warning"} label={formatSettingsIndicator(settings.scaling.targetConcurrencyReady ? "ready" : "warning")} />
        : <StatusBadge status="unknown" label={formatSettingsIndicator("unknown")} />
    },
    {
      label: "Admission control",
      value: yesNo(settings?.scaling.queueAdmissionEnabled)
    },
    {
      label: "Active job limit",
      value: formatNumber(settings?.scaling.maxActiveJobs)
    }
  ];

  const scalingGroups: SettingsGroup[] = [
    {
      title: "Цели",
      rows: [
        { label: "Проектов", value: formatNumber(settings?.scaling.targetProjects) },
        { label: "Ссылок на проект", value: formatNumber(settings?.scaling.targetLinksPerProject) },
        { label: "Цель потоков", value: formatNumber(settings?.scaling.targetWorkerConcurrency) }
      ]
    },
    {
      title: "Очередь",
      rows: [
        { label: "Admission control", value: yesNo(settings?.scaling.queueAdmissionEnabled) },
        { label: "Waiting jobs", value: formatNumber(settings?.scaling.maxWaitingJobs) },
        { label: "Active jobs", value: formatNumber(settings?.scaling.maxActiveJobs) }
      ]
    },
    {
      title: "Параллельность",
      rows: [
        { label: "Текущие потоки", value: formatNumber(settings?.scaling.workerConcurrency) },
        { label: "На домен", value: formatNumber(settings?.scaling.perDomainConcurrency) },
        { label: "На сайт", value: formatNumber(settings?.scaling.perSiteConcurrency) },
        { label: "Готовность потоков", value: yesNo(settings?.scaling.targetConcurrencyReady) }
      ]
    },
    {
      title: "Повторы и cooldown",
      rows: [
        { label: "Повтор после throttling", value: formatMs(settings?.scaling.runtimeThrottleRetryDelayMs) },
        { label: "TTL бронирования ресурсов", value: formatSeconds(settings?.scaling.resourceLeaseTtlSeconds) },
        { label: "Cooldown сайта", value: formatMinutes(settings?.scaling.siteCooldownMinutes) },
        { label: "Порог cooldown", value: `${formatNumber(settings?.scaling.siteCooldownFailureThreshold)} ошибок` }
      ]
    },
    {
      title: "Batch",
      rows: [
        { label: "Лимит проектов", value: formatNumber(settings?.scaling.projectBatchMaxProjects) },
        { label: "Размер волны", value: formatNumber(settings?.scaling.projectBatchWaveSize) }
      ]
    }
  ];

  return (
    <>
      <PageHeader
        title="Настройки"
        subtitle="Интеграции, лимиты и пользователи"
        actions={
          <button className="btn" onClick={load}>
            <RefreshCcw size={16} />
            Обновить
          </button>
        }
      />
      {message ? <div className="panel error-text">{message}</div> : null}
      {!canManageUsers && currentUser ? (
        <div className="panel" role="status">
          Режим просмотра: управление пользователями доступно только роли admin.
        </div>
      ) : null}
      <div className="settings-layout">
        <AdminPanel
          className="settings-secrets-panel"
          title="Runtime-секреты"
          subtitle="Показывается только факт наличия ключей и служебные endpoints, сами значения секретов не выводятся."
        >
          <div className="settings-secret-list">
            {secretItems.map((item) => (
              <div className="settings-secret-item" key={item.env}>
                <div className="settings-secret-main">
                  <span className="settings-secret-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                  <div className="settings-secret-copy">
                    <div className="settings-secret-title-row">
                      <strong>{item.name}</strong>
                      <code>{item.env}</code>
                    </div>
                    <p>{item.description}</p>
                  </div>
                </div>
                <div className="settings-secret-side">
                  {secretStatus(item.configured)}
                  <div className="settings-secret-detail">{item.detail ?? <span className="muted">-</span>}</div>
                </div>
              </div>
            ))}
          </div>
        </AdminPanel>

        <AdminPanel
          className="settings-scaling-panel"
          title={
            <span className="settings-section-title">
              <Gauge size={16} />
              Масштабирование
            </span>
          }
          subtitle="Лимиты очереди, параллельности, batch и cooldown-политики."
        >
          <SettingsMetricStrip metrics={scalingMetrics} />
          <SettingsConfigGroups groups={scalingGroups} />
        </AdminPanel>

        <AdminPanel
          className="lg:col-span-2"
          title="Пользователи"
          subtitle="Пароли, passwordHash, TOTP seed и provisioning URI никогда не возвращаются API. Admin назначается только пользователю с уже настроенным TOTP."
        >
          {canManageUsers ? (
            <form className="form border-b border-border p-4" onSubmit={createUser}>
              <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_160px_auto] md:items-end">
                <label className="field">
                  <span>Email</span>
                  <input
                    required
                    type="email"
                    autoComplete="off"
                    value={userForm.email}
                    onChange={(event) => setUserForm({ ...userForm, email: event.target.value })}
                  />
                </label>
                <label className="field">
                  <span>Временный пароль</span>
                  <input
                    required
                    type="password"
                    minLength={12}
                    maxLength={128}
                    autoComplete="new-password"
                    value={userForm.password}
                    onChange={(event) => setUserForm({ ...userForm, password: event.target.value })}
                  />
                </label>
                <label className="field">
                  <span>Роль</span>
                  <select value={userForm.role} onChange={(event) => setUserForm({ ...userForm, role: event.target.value as "operator" | "viewer" })}>
                    <option value="operator">operator</option>
                    <option value="viewer">viewer</option>
                  </select>
                </label>
                <button className="btn primary" type="submit" disabled={userBusy}>
                  {userBusy ? "Создание…" : "Создать"}
                </button>
              </div>
            </form>
          ) : null}

          <AdminTableWrap>
            <AdminTable>
              <thead>
                <tr>
                  <th className="col-main">Пользователь</th>
                  <th className="col-status">Роль</th>
                  <th className="col-status">Активен</th>
                  <th className="col-status">TOTP</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id}>
                    <AdminCell label="Пользователь" priority="primary">
                      <EntityCell title={user.email} subtitle={`Создан: ${new Date(user.createdAt).toLocaleDateString("ru-RU")}`} />
                    </AdminCell>
                    <AdminCell label="Роль" className="cell-status">
                      {canManageUsers ? (
                        <select
                          value={user.role}
                          disabled={updatingUserId === user.id}
                          onChange={(event) => void updateUser(user, { role: event.target.value as SettingsRole })}
                        >
                          <option value="admin" disabled={!canAssignAdminRole(user)}>admin</option>
                          <option value="operator">operator</option>
                          <option value="viewer">viewer</option>
                        </select>
                      ) : user.role}
                    </AdminCell>
                    <AdminCell label="Активен" className="cell-status">
                      {canManageUsers ? (
                        <label className="inline-flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={user.isActive}
                            disabled={updatingUserId === user.id}
                            onChange={(event) => void updateUser(user, { isActive: event.target.checked })}
                          />
                          {user.isActive ? "Да" : "Нет"}
                        </label>
                      ) : yesNo(user.isActive)}
                    </AdminCell>
                    <AdminCell label="TOTP" className="cell-status">
                      <div className="grid gap-1">
                        <span>Настроен: {user.totpConfigured ? "да" : "нет"}</span>
                        <span>Включён: {user.totpEnabled ? "да" : "нет"}</span>
                      </div>
                    </AdminCell>
                  </tr>
                ))}
                {!users.length ? (
                  <tr>
                    <td colSpan={4} className="muted">Пользователи не найдены.</td>
                  </tr>
                ) : null}
              </tbody>
            </AdminTable>
          </AdminTableWrap>
        </AdminPanel>
      </div>
    </>
  );
}
