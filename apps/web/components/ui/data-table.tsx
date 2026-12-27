"use client";

import * as React from "react";
import {
  type ColumnDef,
  type Row,
  type RowSelectionState,
  type SortingState,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable
} from "@tanstack/react-table";
import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon, ChevronLeftIcon, ChevronRightIcon, SearchIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export interface DataTableProps<TData, TValue> {
  columns: ColumnDef<TData, TValue>[];
  data: TData[];
  className?: string;
  emptyMessage?: string;
  getRowId?: (row: TData, index: number) => string;
  initialPageSize?: number;
  mobileRenderer?: (row: Row<TData>) => React.ReactNode;
  onRowSelectionChange?: (rows: TData[]) => void;
  pageSizeOptions?: number[];
  searchColumn?: string;
  searchPlaceholder?: string;
  selectable?: boolean;
  toolbar?: React.ReactNode;
}

export function DataTable<TData, TValue>({
  columns,
  data,
  className,
  emptyMessage = "Нет данных",
  getRowId,
  initialPageSize = 25,
  mobileRenderer,
  onRowSelectionChange,
  pageSizeOptions = [25, 50, 100],
  searchColumn,
  searchPlaceholder = "Поиск",
  selectable = false,
  toolbar
}: DataTableProps<TData, TValue>) {
  const [sorting, setSorting] = React.useState<SortingState>([]);
  const [rowSelection, setRowSelection] = React.useState<RowSelectionState>({});

  const resolvedColumns = React.useMemo<ColumnDef<TData, TValue>[]>(() => {
    if (!selectable) return columns;

    const selectionColumn: ColumnDef<TData, TValue> = {
      id: "select",
      enableHiding: false,
      enableSorting: false,
      header: ({ table }) => (
        <Checkbox
          aria-label="Выбрать текущую страницу"
          checked={table.getIsAllPageRowsSelected() || (table.getIsSomePageRowsSelected() && "indeterminate")}
          onCheckedChange={(value) => table.toggleAllPageRowsSelected(Boolean(value))}
        />
      ),
      cell: ({ row }) => <Checkbox aria-label="Выбрать строку" checked={row.getIsSelected()} onCheckedChange={(value) => row.toggleSelected(Boolean(value))} />
    };

    return [selectionColumn, ...columns];
  }, [columns, selectable]);

  const table = useReactTable({
    data,
    columns: resolvedColumns,
    getRowId,
    state: { sorting, rowSelection },
    initialState: { pagination: { pageIndex: 0, pageSize: initialPageSize } },
    enableRowSelection: selectable,
    onSortingChange: setSorting,
    onRowSelectionChange: setRowSelection,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel()
  });

  React.useEffect(() => {
    onRowSelectionChange?.(table.getSelectedRowModel().flatRows.map((row) => row.original));
  }, [onRowSelectionChange, rowSelection, table]);

  const currentFilter = searchColumn ? String(table.getColumn(searchColumn)?.getFilterValue() ?? "") : table.getState().globalFilter ?? "";
  const setFilter = (value: string) => {
    table.setPageIndex(0);
    if (searchColumn) table.getColumn(searchColumn)?.setFilterValue(value);
    else table.setGlobalFilter(value);
  };

  return (
    <div data-slot="data-table" className={cn("space-y-3", className)}>
      {(searchColumn || toolbar) ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          {searchColumn ? (
            <div className="relative w-full sm:max-w-sm">
              <SearchIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input value={currentFilter} onChange={(event) => setFilter(event.target.value)} placeholder={searchPlaceholder} className="pl-9" />
            </div>
          ) : <span />}
          {toolbar ? <div className="flex flex-wrap items-center gap-2">{toolbar}</div> : null}
        </div>
      ) : null}

      <div className="!hidden overflow-hidden rounded-2xl border border-border bg-card md:!block">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((headerGroup) => (
              <TableRow key={headerGroup.id}>
                {headerGroup.headers.map((header) => {
                  const sorted = header.column.getIsSorted();
                  const content = header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext());
                  return (
                    <TableHead key={header.id} style={{ width: header.getSize() }}>
                      {header.column.getCanSort() ? (
                        <button type="button" className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-lg px-1 text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40" onClick={header.column.getToggleSortingHandler()}>
                          <span className="truncate">{content}</span>
                          {sorted === "asc" ? <ArrowUpIcon className="size-3.5 shrink-0" /> : sorted === "desc" ? <ArrowDownIcon className="size-3.5 shrink-0" /> : <ArrowUpDownIcon className="size-3.5 shrink-0 opacity-60" />}
                        </button>
                      ) : content}
                    </TableHead>
                  );
                })}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows.length ? table.getRowModel().rows.map((row) => (
              <TableRow key={row.id} data-state={row.getIsSelected() ? "selected" : undefined}>
                {row.getVisibleCells().map((cell) => <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>)}
              </TableRow>
            )) : (
              <TableRow>
                <TableCell colSpan={resolvedColumns.length} className="h-28 text-center text-muted-foreground">{emptyMessage}</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      <div className="!grid gap-2 md:!hidden">
        {table.getRowModel().rows.length ? table.getRowModel().rows.map((row) => (
          <div key={row.id} data-state={row.getIsSelected() ? "selected" : undefined} className="rounded-2xl border border-border bg-card p-4 data-[state=selected]:bg-muted/60">
            {selectable ? (
              <div className="mb-3 flex justify-end">
                <Checkbox aria-label="Выбрать строку" checked={row.getIsSelected()} onCheckedChange={(value) => row.toggleSelected(Boolean(value))} />
              </div>
            ) : null}
            {mobileRenderer ? mobileRenderer(row) : (
              <dl className="grid gap-3">
                {row.getVisibleCells().filter((cell) => cell.column.id !== "select").map((cell) => (
                  <div key={cell.id} className="grid gap-1">
                    <dt className="text-xs font-medium text-muted-foreground">{typeof cell.column.columnDef.header === "string" ? cell.column.columnDef.header : cell.column.id}</dt>
                    <dd className="min-w-0 text-sm text-foreground">{flexRender(cell.column.columnDef.cell, cell.getContext())}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        )) : <div className="rounded-2xl border border-border bg-card px-4 py-12 text-center text-sm text-muted-foreground">{emptyMessage}</div>}
      </div>

      <div className="flex flex-col gap-3 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
        <div>
          {selectable && table.getFilteredSelectedRowModel().rows.length ? `Выбрано: ${table.getFilteredSelectedRowModel().rows.length}. ` : null}
          {table.getFilteredRowModel().rows.length ? `${table.getState().pagination.pageIndex * table.getState().pagination.pageSize + 1}–${Math.min((table.getState().pagination.pageIndex + 1) * table.getState().pagination.pageSize, table.getFilteredRowModel().rows.length)} из ${table.getFilteredRowModel().rows.length}` : "0 записей"}
        </div>
        <div className="flex items-center justify-between gap-2 sm:justify-end">
          <Select value={String(table.getState().pagination.pageSize)} onValueChange={(value) => table.setPageSize(Number(value))}>
            <SelectTrigger size="sm" aria-label="Строк на странице" className="w-[92px]"><SelectValue /></SelectTrigger>
            <SelectContent>{pageSizeOptions.map((size) => <SelectItem key={size} value={String(size)}>{size} строк</SelectItem>)}</SelectContent>
          </Select>
          <Button variant="outline" size="icon-sm" aria-label="Предыдущая страница" disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()}><ChevronLeftIcon /></Button>
          <span className="min-w-16 text-center tabular-nums">{table.getPageCount() ? table.getState().pagination.pageIndex + 1 : 0} / {table.getPageCount()}</span>
          <Button variant="outline" size="icon-sm" aria-label="Следующая страница" disabled={!table.getCanNextPage()} onClick={() => table.nextPage()}><ChevronRightIcon /></Button>
        </div>
      </div>
    </div>
  );
}
