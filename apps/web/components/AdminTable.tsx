"use client";

import { Check, ChevronDown, Copy } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { CellText } from "./CellText";
import { shortUrl } from "../lib/format";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog";

type CellPriority = "primary" | "secondary" | "tertiary" | "actions";

export function AdminPanel({
  title,
  subtitle,
  toolbar,
  children,
  className = ""
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  toolbar?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`admin-panel ${className}`.trim()}>
      {(title || subtitle || toolbar) ? (
        <div className="admin-panel-head">
          <div className="admin-panel-title-block">
            {title ? <h3>{title}</h3> : null}
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          {toolbar ? <AdminToolbar>{toolbar}</AdminToolbar> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function AdminToolbar({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`admin-toolbar ${className}`.trim()}>{children}</div>;
}

export function AdminFilterBar({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`admin-filter-bar ${className}`.trim()}>{children}</div>;
}

export function AdminTableWrap({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`table-wrap admin-table-wrap ${className}`.trim()}>{children}</div>;
}

export function AdminTable({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <table className={`table-dense admin-table ${className}`.trim()}>{children}</table>;
}

export function AdminCell({
  label,
  priority = "secondary",
  className = "",
  children
}: {
  label: string;
  priority?: CellPriority;
  className?: string;
  children: ReactNode;
}) {
  return (
    <td className={className} data-label={label} data-priority={priority}>
      {children}
    </td>
  );
}

export function CopyValueButton({ value, label = "Скопировать" }: { value?: string | null; label?: string }) {
  const [copied, setCopied] = useState(false);
  if (!value) return null;

  async function copy() {
    if (!value) return;
    await navigator.clipboard?.writeText(value);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  }

  return (
    <button className="icon-btn copy-value-btn" type="button" onClick={copy} aria-label={label} title={label}>
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

export function UrlValue({ value, copy = false }: { value?: string | null; copy?: boolean }) {
  if (!value) return <CellText value="-" />;
  return (
    <span className="value-with-copy">
      <CellText value={shortUrl(value)} title={value} />
      {copy ? <CopyValueButton value={value} /> : null}
    </span>
  );
}

export function EntityCell({
  title,
  subtitle,
  meta
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <div className="entity-cell">
      <div className="entity-title">{title}</div>
      {subtitle ? <div className="entity-subtitle">{subtitle}</div> : null}
      {meta ? <div className="entity-meta">{meta}</div> : null}
    </div>
  );
}

export function MetaList({ items }: { items: Array<{ label: string; value?: ReactNode; hidden?: boolean }> }) {
  const visibleItems = items.filter((item) => !item.hidden && item.value !== null && item.value !== undefined && item.value !== "");
  if (!visibleItems.length) return null;

  return (
    <dl className="meta-list">
      {visibleItems.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function DetailsBlock({ summary = "Подробнее", title, children }: { summary?: ReactNode; title?: string; children: ReactNode }) {
  return <RowDetails summary={summary} title={title}>{children}</RowDetails>;
}

export function RowDetails({ summary = "Подробнее", title, children }: { summary?: ReactNode; title?: string; children: ReactNode }) {
  const dialogTitle = title ?? (typeof summary === "string" ? summary : "Детали");
  const triggerLabel = typeof summary === "string" ? undefined : dialogTitle;

  return (
    <Dialog>
      <div className="row-details">
        <DialogTrigger asChild>
          <button className="row-details-trigger" type="button" aria-label={triggerLabel} title={triggerLabel}>
            <span>{summary}</span>
            <ChevronDown className="row-details-icon" size={14} aria-hidden="true" />
          </button>
        </DialogTrigger>
      </div>
      <DialogContent className="grid max-h-[min(720px,calc(100dvh-32px))] max-w-[min(780px,calc(100vw-32px))] grid-rows-[auto_minmax(0,1fr)] overflow-hidden border-border bg-card p-0 text-card-foreground sm:rounded-2xl">
        <DialogHeader className="border-b border-border px-5 py-4 text-left">
          <DialogTitle>{dialogTitle}</DialogTitle>
          <DialogDescription className="sr-only">Подробная информация по выбранной строке</DialogDescription>
        </DialogHeader>
        <div className="row-details-modal-body min-h-0 overflow-y-auto overscroll-contain">{children}</div>
      </DialogContent>
    </Dialog>
  );
}
