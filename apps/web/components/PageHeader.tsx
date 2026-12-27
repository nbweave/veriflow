import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type PageHeaderProps = {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  primaryAction?: ReactNode;
  secondaryActions?: ReactNode;
  className?: string;
};

export function PageHeader({
  title,
  subtitle,
  actions,
  primaryAction,
  secondaryActions,
  className
}: PageHeaderProps) {
  const hasActions = actions || primaryAction || secondaryActions;

  return (
    <header
      className={cn(
        "mb-6 flex min-w-0 flex-col gap-4 border-b border-border pb-5 md:flex-row md:items-start md:justify-between",
        className
      )}
    >
      <div className="min-w-0 flex-1">
        <h1 className="text-xl font-semibold leading-7 tracking-[-0.02em] text-foreground sm:text-[22px]">{title}</h1>
        {subtitle ? <p className="mt-1 max-w-3xl text-sm leading-5 text-muted-foreground">{subtitle}</p> : null}
      </div>

      {hasActions ? (
        <div className="flex w-full shrink-0 flex-wrap items-center gap-2 md:w-auto md:justify-end [&>*]:shrink-0">
          {secondaryActions}
          {actions}
          {primaryAction}
        </div>
      ) : null}
    </header>
  );
}
