"use client";

import { PageHeader } from "../../components/PageHeader";
import { SiteLaboratoryDashboard } from "../../components/platform/SiteLaboratoryDashboard";

export default function SitesPage() {
  return (
    <>
      <PageHeader
        title="Площадки"
        subtitle="Подготовка площадок, адаптеры и размещения — в одном рабочем потоке"
      />
      <SiteLaboratoryDashboard />
    </>
  );
}
