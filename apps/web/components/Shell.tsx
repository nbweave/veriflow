"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  ChevronRight,
  LogOut,
  Menu,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Sun
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { apiFetch, clearToken } from "../lib/api";
import { getSessionOwner, parseSessionIdentity } from "../lib/session-generation";
import { allNavItems, navGroups, type NavGroupId } from "../lib/navigation";
import { applyTheme, isThemePreference, THEME_STORAGE_KEY, type ThemePreference } from "../lib/theme";
import { Button } from "@/components/ui/button";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut
} from "@/components/ui/command";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const SIDEBAR_STORAGE_KEY = "veriflow-sidebar-collapsed";
const SIDEBAR_GROUPS_STORAGE_KEY = "veriflow-sidebar-nav-groups-collapsed";

function isActivePath(pathname: string | null, href: string) {
  if (!pathname) return false;
  return pathname === href || (href !== "/dashboard" && pathname.startsWith(`${href}/`));
}

export function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [collapsedNavGroups, setCollapsedNavGroups] = useState<Set<NavGroupId>>(() => new Set());
  const [sidebarPreferenceReady, setSidebarPreferenceReady] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [themePreference, setThemePreference] = useState<ThemePreference | null>(null);
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);
  const commandButtonRef = useRef<HTMLButtonElement>(null);
  const isPublicHarness = pathname?.startsWith("/mvp2-harness") || pathname === "/smoke";
  const activeItem = allNavItems.find((item) => isActivePath(pathname, item.href)) ?? allNavItems[0];
  const contentWidthClass = pathname === "/settings" || pathname === "/help"
    ? "max-w-[1120px]"
    : pathname === "/dashboard" || pathname === "/projects"
      ? "max-w-[1240px]"
      : "max-w-[1440px]";
  const activeTheme = themePreference ?? "dark";
  const themeLabel = activeTheme === "light" ? "Светлая" : activeTheme === "dark" ? "Тёмная" : "Системная";
  const ThemeIcon = activeTheme === "light" ? Sun : activeTheme === "dark" ? Moon : Monitor;

  useEffect(() => {
    if (isPublicHarness) {
      setReady(true);
      return;
    }

    if (pathname === "/login") {
      setReady(true);
      return;
    }
    let cancelled = false;
    const owner = getSessionOwner();
    const observed = owner.getSnapshot().generation;
    void apiFetch<unknown>("/auth/me")
      .then((payload) => {
        if (cancelled) return;
        const identity = parseSessionIdentity(payload);
        if (identity) owner.confirm(identity, observed);
        else owner.retire("auth-invalid", observed);
        setReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        owner.retire("auth-invalid", observed);
        router.replace("/login");
      });
    return () => {
      cancelled = true;
    };
  }, [isPublicHarness, pathname, router]);

  // Read the persisted desktop preference before the first paint. Keeping the
  // transition disabled until then prevents the sidebar from visibly jumping.
  useLayoutEffect(() => {
    setCollapsed(window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "true");
    const storedGroups = window.localStorage.getItem(SIDEBAR_GROUPS_STORAGE_KEY);
    if (storedGroups) {
      try {
        const parsed = JSON.parse(storedGroups) as unknown;
        if (Array.isArray(parsed)) {
          const validIds = new Set(navGroups.map((group) => group.id));
          setCollapsedNavGroups(new Set(
            parsed.filter((value): value is NavGroupId => typeof value === "string" && validIds.has(value as NavGroupId))
          ));
        }
      } catch {
        window.localStorage.removeItem(SIDEBAR_GROUPS_STORAGE_KEY);
      }
    }
    setSidebarPreferenceReady(true);
  }, []);

  useLayoutEffect(() => {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    const preference = isThemePreference(stored) ? stored : "dark";
    setThemePreference(preference);
    applyTheme(preference);
  }, []);

  useEffect(() => {
    if (themePreference !== "system") return;

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const syncSystemTheme = () => applyTheme("system");
    media.addEventListener("change", syncSystemTheme);
    return () => media.removeEventListener("change", syncSystemTheme);
  }, [themePreference]);

  useEffect(() => {
    setMobileNavOpen(false);
  }, [pathname]);

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandOpen(true);
      }
    }

    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, []);

  const commandGroups = useMemo(
    () => navGroups.map((group) => ({ ...group, items: group.items })),
    []
  );

  if (isPublicHarness || pathname === "/login") return <>{children}</>;
  if (!ready) return null;

  function toggleSidebar() {
    setCollapsed((current) => {
      const next = !current;
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(next));
      return next;
    });
  }

  function toggleNavGroup(groupId: NavGroupId) {
    setCollapsedNavGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      window.localStorage.setItem(SIDEBAR_GROUPS_STORAGE_KEY, JSON.stringify(Array.from(next)));
      return next;
    });
  }

  async function logout() {
    getSessionOwner().retire("logout");
    setMobileNavOpen(false);
    try {
      await apiFetch<{ revoked: true }>("/auth/logout", { method: "POST" });
    } catch {
      // Local sign-out must still complete if the token is already expired or
      // the API is temporarily unavailable.
    } finally {
      clearToken();
      router.replace("/login");
    }
  }

  function selectTheme(preference: ThemePreference) {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
    setThemePreference(preference);
    applyTheme(preference);
  }

  function navigateFromCommand(href: string) {
    setCommandOpen(false);
    setMobileNavOpen(false);
    router.push(href);
  }

  function renderNavigation(compact: boolean, mobile = false) {
    return (
      <TooltipProvider delayDuration={180}>
        <nav
          className={cn(
            "flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain",
            mobile ? "gap-3 pb-3" : "gap-1 pb-2"
          )}
          aria-label="Основная навигация"
        >
          {navGroups.map((group) => {
            const groupCollapsed = !compact && collapsedNavGroups.has(group.id);
            const groupActive = group.items.some((item) => isActivePath(pathname, item.href));
            const groupLinksId = `${mobile ? "mobile" : "desktop"}-nav-group-${group.id}`;

            return (
              <section key={group.id} aria-label={group.label} data-collapsed={groupCollapsed || undefined}>
                {compact ? (
                  <div
                    data-testid="nav-group-header"
                    className="flex h-3 items-center justify-center"
                    aria-hidden="true"
                  >
                    <span data-testid="nav-group-rule" className="h-px w-6 bg-border" />
                  </div>
                ) : (
                  <button
                    type="button"
                    data-testid="nav-group-header"
                    aria-expanded={!groupCollapsed}
                    aria-controls={groupLinksId}
                    aria-label={`${groupCollapsed ? "Развернуть" : "Свернуть"} раздел «${group.label}»`}
                    onClick={() => toggleNavGroup(group.id)}
                    className={cn(
                      "group/nav-header flex w-full items-center gap-2 border-0 bg-transparent px-3 text-left text-muted-foreground outline-none transition-colors duration-150 hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-active-foreground)] focus-visible:relative focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      mobile ? "h-9" : "h-7",
                      groupActive && "text-foreground"
                    )}
                  >
                    <span
                      data-testid="nav-group-marker"
                      className="h-2.5 w-0.5 shrink-0 rounded-full bg-[var(--brand-mark)]"
                      aria-hidden="true"
                    />
                    <span className="shrink-0 text-[10px] font-semibold uppercase leading-none tracking-[0.12em]">
                      {group.label}
                    </span>
                    <ChevronRight
                      data-testid="nav-group-chevron"
                      className={cn("ml-auto size-3.5 shrink-0 transition-transform duration-200 motion-reduce:transition-none", !groupCollapsed && "rotate-90")}
                      strokeWidth={1.8}
                      aria-hidden="true"
                    />
                  </button>
                )}
                <div
                  id={groupLinksId}
                  data-testid="nav-group-links"
                  data-state={groupCollapsed ? "closed" : "open"}
                  aria-hidden={groupCollapsed || undefined}
                  inert={groupCollapsed || undefined}
                  className={cn(
                    "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
                    groupCollapsed ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100"
                  )}
                >
                  <div className="min-h-0 overflow-hidden">
                    <div className="flex flex-col">
                      {group.items.map((item) => {
                        const Icon = item.icon;
                        const active = isActivePath(pathname, item.href);
                        const link = (
                          <Link
                            key={item.href}
                            href={item.href}
                            aria-current={active ? "page" : undefined}
                            tabIndex={groupCollapsed ? -1 : undefined}
                            onClick={() => setMobileNavOpen(false)}
                            className={cn(
                              "group flex min-w-0 items-center border-y border-x-0 border-transparent text-sm font-medium text-muted-foreground outline-none transition-colors duration-150 hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-active-foreground)] focus-visible:relative focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              mobile ? "h-11" : "h-9",
                              mobile ? "gap-2.5 px-3" : "px-0",
                              active && "border-[var(--sidebar-active-border)] bg-[var(--sidebar-active)] text-[var(--sidebar-active-foreground)]",
                            )}
                          >
                            <span
                              className={cn(
                                "grid shrink-0 place-items-center",
                                mobile ? "size-[17px]" : "h-full w-[55px]"
                              )}
                            >
                              <Icon className="size-[17px]" strokeWidth={1.8} aria-hidden="true" />
                            </span>
                            <span className={cn("min-w-0 truncate pr-3", compact && "sr-only")}>{item.label}</span>
                          </Link>
                        );

                        if (!compact) return link;

                        return (
                          <Tooltip key={item.href}>
                            <TooltipTrigger asChild>{link}</TooltipTrigger>
                            <TooltipContent side="right" sideOffset={8}>{item.label}</TooltipContent>
                          </Tooltip>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </section>
            );
          })}
        </nav>
      </TooltipProvider>
    );
  }

  function renderSidebarContent(compact: boolean, mobile = false) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--panel-strong)] text-foreground">
        <div className="flex h-12 shrink-0 items-center">
          <Link
            href="/dashboard"
            onClick={() => setMobileNavOpen(false)}
            className={cn(
              "flex h-12 w-full min-w-0 items-center rounded-none border-y border-x-0 border-transparent px-0 text-foreground outline-none transition-colors duration-150 hover:bg-[var(--sidebar-hover)] active:border-[var(--sidebar-active-border)] active:bg-[var(--sidebar-active)] focus-visible:relative focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            )}
            aria-label="VeriFlow — обзор"
          >
            <span
              className={cn(
                "grid h-full shrink-0 place-items-center",
                mobile ? "w-12" : "w-[55px]"
              )}
            >
              <span
                className={cn(
                  "grid shrink-0 place-items-center rounded-lg border border-border bg-background shadow-sm",
                  compact ? "size-6" : "size-8"
                )}
              >
                <Image
                  src="/brand/veriflow-mark.png"
                  width={96}
                  height={96}
                  alt=""
                  aria-hidden="true"
                  className={cn("object-contain", compact ? "size-5" : "size-7")}
                  sizes={compact ? "20px" : "28px"}
                />
              </span>
            </span>
            <span className={cn("min-w-0 truncate pr-3", compact && "sr-only", mobile && "pr-12")}>
              <strong className="truncate text-sm font-semibold leading-4">VeriFlow</strong>
            </span>
          </Link>
        </div>

        {renderNavigation(compact, mobile)}

        <div data-testid="sidebar-footer" className="flex shrink-0 flex-col border-t border-border p-0">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                aria-label={`Тема интерфейса: ${themeLabel}`}
                className={cn(
                  "w-full justify-start rounded-none border-y border-x-0 border-transparent text-sm font-medium text-muted-foreground hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-active-foreground)] focus-visible:relative focus-visible:z-10 focus-visible:ring-inset focus-visible:ring-offset-0 data-[state=open]:border-[var(--sidebar-active-border)] data-[state=open]:bg-[var(--sidebar-active)] data-[state=open]:text-[var(--sidebar-active-foreground)]",
                  mobile ? "h-11 gap-2.5 px-3" : "h-9 gap-0 px-0"
                )}
              >
                <span
                  className={cn(
                    "grid shrink-0 place-items-center",
                    mobile ? "size-[18px]" : "h-full w-[55px]"
                  )}
                >
                  <ThemeIcon className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
                </span>
                <span className={cn("min-w-0 truncate pr-3", compact && "sr-only")}>Тема</span>
                {!compact ? <span className="ml-auto truncate pr-3 text-xs font-normal">{themeLabel}</span> : null}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side={compact ? "right" : "top"}
              align="start"
              sideOffset={8}
              className="w-48"
            >
              <DropdownMenuLabel>Тема интерфейса</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={activeTheme}
                onValueChange={(value) => {
                  if (isThemePreference(value)) selectTheme(value);
                }}
                aria-label="Тема интерфейса"
              >
                <DropdownMenuRadioItem value="light" className="gap-3">
                  <Sun className="size-4" aria-hidden="true" />
                  Светлая
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="dark" className="gap-3">
                  <Moon className="size-4" aria-hidden="true" />
                  Тёмная
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="system" className="gap-3">
                  <Monitor className="size-4" aria-hidden="true" />
                  Системная
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <TooltipProvider delayDuration={180}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={logout}
                  className={cn(
                    "w-full justify-start rounded-none border-y border-x-0 border-transparent text-sm font-medium text-muted-foreground hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-active-foreground)] focus-visible:relative focus-visible:z-10 focus-visible:ring-inset focus-visible:ring-offset-0",
                    mobile ? "h-11 gap-2.5 px-3" : "h-9 gap-0 px-0"
                  )}
                >
                  <span
                    className={cn(
                      "grid shrink-0 place-items-center",
                      mobile ? "size-[18px]" : "h-full w-[55px]"
                    )}
                  >
                    <LogOut className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
                  </span>
                  <span className={cn("min-w-0 truncate pr-3", compact && "sr-only")}>Выйти</span>
                </Button>
              </TooltipTrigger>
              {compact ? <TooltipContent side="right">Выйти</TooltipContent> : null}
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "min-h-dvh bg-background text-foreground lg:grid",
        collapsed ? "lg:grid-cols-[56px_minmax(0,1fr)]" : "lg:grid-cols-[224px_minmax(0,1fr)]",
        sidebarPreferenceReady && "transition-[grid-template-columns] duration-200 ease-out"
      )}
    >
      <aside className="sticky top-0 z-50 hidden h-dvh min-h-0 border-r border-border lg:block" aria-label="Боковая навигация">
        {renderSidebarContent(collapsed)}
        <TooltipProvider delayDuration={180}>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={toggleSidebar}
                aria-label={collapsed ? "Развернуть меню" : "Свернуть меню"}
                aria-expanded={!collapsed}
                className="absolute -right-4 top-2 z-10 size-8 rounded-lg border border-border bg-[var(--panel-strong)] text-muted-foreground shadow-sm hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-active-foreground)]"
              >
                {collapsed
                  ? <PanelLeftOpen className="size-4" aria-hidden="true" />
                  : <PanelLeftClose className="size-4" aria-hidden="true" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right" sideOffset={8}>
              {collapsed ? "Развернуть меню" : "Свернуть меню"}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </aside>

      <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <SheetContent
          side="left"
          className="w-[min(320px,calc(100vw-40px))] border-r border-border bg-[var(--panel-strong)] p-0 text-foreground sm:max-w-[320px] lg:hidden"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            mobileMenuButtonRef.current?.focus();
          }}
        >
          <SheetHeader className="sr-only">
            <SheetTitle>Навигация VeriFlow</SheetTitle>
            <SheetDescription>Переход между разделами панели оператора</SheetDescription>
          </SheetHeader>
          {renderSidebarContent(false, true)}
        </SheetContent>
      </Sheet>

      <div className="min-w-0 bg-background">
        <header className="sticky top-0 z-40 flex h-14 min-w-0 items-center justify-between gap-3 border-b border-border bg-background px-3 sm:px-4 lg:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Button
              ref={mobileMenuButtonRef}
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Открыть меню"
              aria-expanded={mobileNavOpen}
              className="size-11 shrink-0 text-muted-foreground hover:bg-accent hover:text-accent-foreground sm:size-9 lg:hidden"
            >
              <Menu className="size-[18px]" aria-hidden="true" />
            </Button>
            <div className="grid min-w-0 gap-0.5">
              <span className="hidden truncate text-[11px] leading-3 text-muted-foreground sm:block">VeriFlow / Оператор</span>
              <strong className="truncate text-sm font-medium leading-4 text-foreground">{activeItem.label}</strong>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <Button
              ref={commandButtonRef}
              type="button"
              variant="outline"
              onClick={() => setCommandOpen(true)}
              aria-label="Перейти к разделу"
              aria-expanded={commandOpen}
              className="h-11 w-11 justify-center gap-2 border-input bg-card px-0 text-muted-foreground hover:bg-accent hover:text-accent-foreground sm:h-9 sm:w-[220px] sm:justify-start sm:px-3 xl:w-[280px]"
            >
              <Search className="size-4 shrink-0" aria-hidden="true" />
              <span className="hidden min-w-0 flex-1 truncate text-left text-xs sm:inline">Перейти к разделу</span>
              <kbd className="hidden shrink-0 rounded border border-border px-1.5 py-0.5 font-sans text-[10px] font-medium text-muted-foreground md:inline">⌘K</kbd>
            </Button>

            <Button asChild className="h-11 gap-1.5 bg-[#4f6ef7] px-3 text-white hover:bg-[#607df8] sm:h-9">
              <Link href="/projects" onClick={() => setMobileNavOpen(false)}>
                <Plus className="size-4 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">Проект</span>
              </Link>
            </Button>
          </div>
        </header>

        <main className="min-w-0 px-4 py-5 sm:px-5 sm:py-6 lg:px-7 lg:py-7">
          <div className={cn("mx-auto w-full", contentWidthClass)}>{children}</div>
        </main>
      </div>

      <CommandDialog
        open={commandOpen}
        onOpenChange={setCommandOpen}
        title="Перейти к разделу"
        description="Найдите нужный раздел панели оператора"
        contentProps={{
          onCloseAutoFocus: (event) => {
            event.preventDefault();
            commandButtonRef.current?.focus();
          }
        }}
      >
        <CommandInput placeholder="Найти раздел…" autoFocus />
        <CommandList className="max-h-[min(60vh,440px)]">
          <CommandEmpty>Ничего не найдено.</CommandEmpty>
          {commandGroups.map((group) => (
            <CommandGroup key={group.label} heading={group.label}>
              {group.items.map((item) => {
                const Icon = item.icon;
                return (
                  <CommandItem
                    key={item.href}
                    value={`${item.label} ${item.description}`}
                    onSelect={() => navigateFromCommand(item.href)}
                    className="gap-3"
                  >
                    <Icon className="size-[18px] shrink-0" aria-hidden="true" />
                    <span className="grid min-w-0 flex-1 gap-0.5">
                      <span className="truncate text-sm font-medium">{item.label}</span>
                      <span className="truncate text-xs text-muted-foreground">{item.description}</span>
                    </span>
                    {isActivePath(pathname, item.href) ? <CommandShortcut>Текущий</CommandShortcut> : null}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          ))}
        </CommandList>
      </CommandDialog>
    </div>
  );
}
