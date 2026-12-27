import { redirect } from "next/navigation";
import type { ReactNode } from "react";

/**
 * This legacy interface was retired from the operator workspace.  Keep old
 * bookmarks harmless by returning the operator to the current workflow.
 */
export default function CmsRolloutsLayout({ children: _children }: { children: ReactNode }) {
  redirect("/dashboard");
}
