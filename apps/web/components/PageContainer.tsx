import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type PageContainerWidth = "content" | "standard" | "wide";

const WIDTHS: Record<PageContainerWidth, string> = {
  content: "max-w-[1120px]",
  standard: "max-w-[1240px]",
  wide: "max-w-[1440px]"
};

export function PageContainer({
  children,
  className,
  width = "standard"
}: {
  children: ReactNode;
  className?: string;
  width?: PageContainerWidth;
}) {
  return <div className={cn("mx-auto w-full min-w-0", WIDTHS[width], className)}>{children}</div>;
}
