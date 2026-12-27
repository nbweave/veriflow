export function selectedItemsById<T extends { id: string }>(items: T[], selectedIds: string[]) {
  const selected = new Set(selectedIds);
  return items.filter((item) => selected.has(item.id));
}

export function toggleSelectedId(selectedIds: string[], id: string) {
  return selectedIds.includes(id)
    ? selectedIds.filter((value) => value !== id)
    : [...selectedIds, id];
}

export function toggleVisibleSelection(
  selectedIds: string[],
  visibleIds: string[],
  allVisibleSelected: boolean
) {
  const visible = new Set(visibleIds);
  if (allVisibleSelected) return selectedIds.filter((id) => !visible.has(id));
  return [...new Set([...selectedIds, ...visibleIds])];
}
