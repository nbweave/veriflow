"use client";

import { useRef } from "react";
import type { DiscoveryTab } from "../discovery-view-model";

const TABS: Array<[DiscoveryTab, string]> = [
  ["candidates", "Кандидаты"], ["runs", "Запуски"], ["exclusions", "Минус-список"]
];

export function DiscoveryTabs({ value, onChange }: { value: DiscoveryTab; onChange: (tab: DiscoveryTab) => void }) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  return <div className="discovery-tabs" role="tablist" aria-label="Разделы Discovery">
    {TABS.map(([tab, label], index) => <button
      key={tab}
      ref={(button) => { buttons.current[index] = button; }}
      id={`discovery-tab-${tab}`}
      aria-controls={`discovery-panel-${tab}`}
      type="button"
      role="tab"
      aria-selected={value === tab}
      tabIndex={value === tab ? 0 : -1}
      className={value === tab ? "is-active" : ""}
      onClick={() => onChange(tab)}
      onKeyDown={(event) => {
        const next = event.key === "ArrowRight" ? (index + 1) % TABS.length
          : event.key === "ArrowLeft" ? (index + TABS.length - 1) % TABS.length
          : event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : null;
        if (next === null) return;
        event.preventDefault();
        onChange(TABS[next][0]);
        buttons.current[next]?.focus();
      }}
    >{label}</button>)}
  </div>;
}
