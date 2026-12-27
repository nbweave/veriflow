import { Card, CardContent } from "../ui/card";
import type { LaboratoryResponse } from "./site-laboratory-model";
import { usd } from "./site-laboratory-display";
export function SummaryCards({ data }: { data: LaboratoryResponse }) {
  const cards = [
    { label: "В каталоге (сайты)", value: data.summary.totalSites },
    { label: "Новые / исследуются", value: data.summary.newCount + data.summary.researchingCount },
    { label: "Сайты с одобренным адаптером", value: data.summary.approvedAdapterSiteCount ?? "Нет данных" },
    { label: "Этап «В работе»", value: data.summary.runningCount },
    { label: "Сайты с автономным успехом в истории", value: data.summary.autonomousVerifiedPublicCount },
    { label: "Сайты с помощью оператора в истории", value: data.summary.humanAssistedVerifiedPublicCount },
    { label: "Сайты с успехом в истории", value: data.summary.historicallyVerifiedSiteCount ?? "Нет данных" },
    { label: "Требуют внимания сейчас", value: data.summary.attentionSiteCount ?? "Нет данных" },
    { label: "Потрачено фабрикой", value: usd(data.summary.actualCostUsd) }
  ];
  return (
    <section className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-7" aria-label="Показатели площадок">
      {cards.map((card) => (
        <Card key={card.label} className="min-w-0">
          <CardContent className="flex h-full flex-col justify-between gap-3 p-4">
            <div className="min-h-10 text-sm leading-5 text-muted-foreground">{card.label}</div>
            <div className="text-2xl font-semibold tabular-nums tracking-tight">{card.value}</div>
          </CardContent>
        </Card>
      ))}
    </section>
  );
}
