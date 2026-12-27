import type { ReactNode } from "react";

type CellTextVariant = "truncate" | "clamp" | "clamp-3" | "wrap";

export function CellText({
  value,
  children,
  title,
  variant = "truncate"
}: {
  value?: string | number | null;
  children?: ReactNode;
  title?: string;
  variant?: CellTextVariant;
}) {
  const content = children ?? (value ?? "-");
  const tooltip =
    title ??
    (typeof value === "string" || typeof value === "number"
      ? String(value)
      : typeof children === "string" || typeof children === "number"
        ? String(children)
        : undefined);

  return (
    <span className={`cell-text cell-text--${variant}`} title={tooltip}>
      {content}
    </span>
  );
}
