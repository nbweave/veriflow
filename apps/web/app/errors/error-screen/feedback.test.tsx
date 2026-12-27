import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OperationFeedback } from "./feedback";

describe("Errors operation feedback component", () => {
  it("renders nothing before an explicit operation", () => {
    expect(renderToStaticMarkup(<OperationFeedback label="diagnosis a" />)).toBe("");
  });

  it("keeps independent row labels and success/error announcements", () => {
    const html = renderToStaticMarkup(<>
      <OperationFeedback label="diagnosis a" state={{ status: "success", message: "Диагностика обновлена" }} />
      <OperationFeedback label="log b" state={{ status: "error", message: "Не удалось скачать артефакт" }} />
    </>);
    expect(html).toContain('role="status" aria-label="diagnosis a"');
    expect(html).toContain('role="alert" aria-label="log b"');
    expect(html).toContain("Диагностика обновлена");
    expect(html).toContain("Не удалось скачать артефакт");
  });

  it("renders feedback as escaped text, never as server-supplied markup", () => {
    const html = renderToStaticMarkup(<OperationFeedback label="diagnosis a" state={{ status: "error", message: '<script>synthetic</script>' }} />);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;synthetic&lt;/script&gt;");
  });
});
