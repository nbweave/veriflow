import {
  AlertTriangle,
  BarChart3,
  BookOpenText,
  BriefcaseBusiness,
  ClipboardList,
  Database,
  FileSpreadsheet,
  Mail,
  MessagesSquare,
  Network,
  Search,
  SearchCheck,
  Settings,
  Target,
  type LucideIcon
} from "lucide-react";

export type NavItem = {
  href: string;
  label: string;
  description: string;
  icon: LucideIcon;
};

export type NavGroupId = "workspace" | "discovery" | "crowd" | "control" | "system";

export type NavGroup = {
  id: NavGroupId;
  label: string;
  items: readonly NavItem[];
};

const workspaceNav: readonly NavItem[] = [
  { href: "/dashboard", label: "Обзор", description: "Прогресс и состояние системы", icon: BarChart3 },
  { href: "/projects", label: "Проекты", description: "Цели, ТЗ и запуск", icon: BriefcaseBusiness },
  { href: "/sites", label: "Площадки", description: "Подтверждённый рабочий пул", icon: Database },
  { href: "/jobs", label: "Задания", description: "Очередь выполнения", icon: ClipboardList },
  { href: "/results", label: "Результаты", description: "Успешно сохранённые размещения", icon: Target }
];

const discoveryNav: readonly NavItem[] = [
  { href: "/discovery", label: "Поиск площадок", description: "Новые кандидаты и их отбор", icon: Search }
];

const crowdNav: readonly NavItem[] = [
  { href: "/crowd-approvals", label: "Согласования", description: "Ветки, тексты и approval snapshot", icon: MessagesSquare }
];

const controlNav: readonly NavItem[] = [
  { href: "/checks", label: "Проверки", description: "Диагностика площадок", icon: SearchCheck },
  { href: "/errors", label: "Ошибки", description: "Проблемы, требующие решения", icon: AlertTriangle },
  { href: "/reports", label: "Отчёты", description: "Экспорт по проектам", icon: FileSpreadsheet }
];

const systemNav: readonly NavItem[] = [
  { href: "/proxies", label: "Прокси", description: "Сетевые подключения", icon: Network },
  { href: "/emails", label: "Почты", description: "Почтовые аккаунты", icon: Mail },
  { href: "/settings", label: "Настройки", description: "Подключения и лимиты", icon: Settings },
  { href: "/help", label: "Инструкция", description: "Порядок работы", icon: BookOpenText }
];

export const navGroups: readonly NavGroup[] = [
  { id: "workspace", label: "Работа", items: workspaceNav },
  { id: "discovery", label: "Модуль поиска", items: discoveryNav },
  { id: "crowd", label: "Крауд-модуль", items: crowdNav },
  { id: "control", label: "Контроль", items: controlNav },
  { id: "system", label: "Система", items: systemNav }
];

export const allNavItems: readonly NavItem[] = navGroups.flatMap((group) => group.items);
