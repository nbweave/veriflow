"use client";

import { useId, useMemo, useState } from "react";
import { Search } from "lucide-react";
import { StatusBadge } from "../../components/StatusBadge";
import {
  HELP_STATUS_CATALOG,
  HELP_STATUS_GROUP_ORDER,
  searchHelpStatuses,
  type HelpStatusEntry
} from "../../lib/help-status-catalog";

interface StatusDirectoryProps {
  entries?: readonly HelpStatusEntry[];
}

export function StatusDirectory({ entries = HELP_STATUS_CATALOG }: StatusDirectoryProps) {
  const searchId = useId();
  const [query, setQuery] = useState("");
  const matches = useMemo(() => searchHelpStatuses(query, entries), [entries, query]);
  const regular = matches.filter((entry) => !entry.advanced);
  const advanced = matches.filter((entry) => entry.advanced);
  const normalizedQuery = query.trim();

  return (
    <div className="grid min-w-0 gap-5">
      <div className="grid gap-2">
        <label className="text-sm font-semibold text-foreground" htmlFor={searchId}>
          Найти статус
        </label>
        <div className="relative min-w-0">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            size={18}
          />
          <input
            id={searchId}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Например: ручная проверка, dead_letter или повторить"
            autoComplete="off"
            className="h-11 w-full min-w-0 rounded-xl border border-border bg-background py-2 pl-11 pr-4 text-sm text-foreground outline-none transition placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-primary/20"
          />
        </div>
        <p className="text-xs leading-5 text-muted-foreground" aria-live="polite">
          {normalizedQuery
            ? `Найдено: ${matches.length}. Поиск учитывает русское название, исходный код и смысл статуса.`
            : `${entries.length} пользовательских статусов и индикаторов. Служебные состояния загрузки и блокировки ресурсов не включены.`}
        </p>
      </div>

      {matches.length ? (
        <>
          <StatusGroups entries={regular} />
          {advanced.length ? (
            <details
              className="group min-w-0 overflow-hidden rounded-2xl border border-border bg-card"
              open={normalizedQuery ? true : undefined}
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 px-4 py-4 font-semibold text-foreground marker:content-none sm:px-5 [&::-webkit-details-marker]:hidden">
                <span className="min-w-0">
                  Подробные статусы площадок
                  <span className="ml-2 text-xs font-normal text-muted-foreground">{advanced.length}</span>
                </span>
                <span aria-hidden="true" className="text-muted-foreground transition-transform group-open:rotate-180">⌄</span>
              </summary>
              <div className="border-t border-border p-4 sm:p-5">
                <StatusGroups entries={advanced} />
              </div>
            </details>
          ) : null}
        </>
      ) : (
        <div className="rounded-2xl border border-dashed border-border bg-muted/30 px-5 py-8 text-center">
          <strong className="block text-sm text-foreground">Статус не найден</strong>
          <span className="mt-1 block text-sm text-muted-foreground">
            Попробуйте русское название, исходный код или действие оператора.
          </span>
        </div>
      )}
    </div>
  );
}

function StatusGroups({ entries }: { entries: readonly HelpStatusEntry[] }) {
  const groups = groupEntries(entries);
  if (!groups.length) return null;

  return (
    <div className="grid min-w-0 gap-5">
      {groups.map(([group, groupEntries]) => (
        <section key={group} className="grid min-w-0 gap-3" aria-labelledby={`status-group-${slug(group)}`}>
          <div className="flex items-center gap-3">
            <span className="h-4 w-0.5 rounded-full bg-primary" aria-hidden="true" />
            <h3 id={`status-group-${slug(group)}`} className="text-sm font-semibold text-foreground">
              {group}
            </h3>
            <span className="text-xs text-muted-foreground">{groupEntries.length}</span>
          </div>
          <div className="grid min-w-0 gap-3 lg:grid-cols-2">
            {groupEntries.map((entry) => <StatusCard key={entry.key} entry={entry} />)}
          </div>
        </section>
      ))}
    </div>
  );
}

function StatusCard({ entry }: { entry: HelpStatusEntry }) {
  return (
    <article className="grid min-w-0 gap-3 rounded-xl border border-border bg-background p-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <StatusBadge status={entry.value} label={entry.labelRu} tone={entry.tone} size="sm" />
        <code className="max-w-full break-all rounded-md bg-muted px-2 py-1 text-[11px] text-muted-foreground">
          {entry.value}
        </code>
        {entry.classification !== "operator" ? (
          <span className="rounded-md border border-border px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {entry.classification === "technical" ? "Технический" : "Workflow"}
          </span>
        ) : null}
      </div>
      <p className="text-sm leading-6 text-foreground">{entry.meaning}</p>
      <div className="border-t border-border pt-3 text-sm leading-6 text-muted-foreground">
        <strong className="font-semibold text-foreground">Что делать: </strong>
        {entry.nextAction}
      </div>
    </article>
  );
}

function groupEntries(entries: readonly HelpStatusEntry[]) {
  const groups = new Map<string, HelpStatusEntry[]>();
  for (const entry of entries) {
    const current = groups.get(entry.group) ?? [];
    current.push(entry);
    groups.set(entry.group, current);
  }

  const order = new Map<string, number>(HELP_STATUS_GROUP_ORDER.map((group, index) => [group, index]));
  return [...groups.entries()].sort(([left], [right]) =>
    (order.get(left) ?? Number.MAX_SAFE_INTEGER) - (order.get(right) ?? Number.MAX_SAFE_INTEGER)
      || left.localeCompare(right, "ru-RU")
  );
}

function slug(value: string) {
  return value
    .toLocaleLowerCase("ru-RU")
    .replace(/[^a-zа-я0-9]+/gi, "-")
    .replace(/^-|-$/g, "");
}
