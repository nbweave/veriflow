export function DateStack({ value, className = "" }: { value?: string | null; className?: string }) {
  const { date, time } = formatDateParts(value);
  return (
    <span className={`date-stack ${className}`.trim()}>
      <span>{date}</span>
      {time ? <span>{time}</span> : null}
    </span>
  );
}

export function formatDateParts(value?: string | null) {
  if (!value) return { date: "-", time: "" };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { date: "-", time: "" };

  return {
    date: date.toLocaleDateString("ru-RU"),
    time: date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })
  };
}
