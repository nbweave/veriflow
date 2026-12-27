import { describe, expect, it } from "vitest";
import { mockErrors } from "../../../lib/mock-api/data";
import { parseErrorRecords } from "./records";

const row = { id: "error-a", stage: "placement", message: "synthetic failure", type: "runtime", createdAt: "2026-09-14T09:00:00.000Z" };

describe("Errors list boundary", () => {
  it("accepts the unchanged in-repository mock Errors producer", () => {
    expect(parseErrorRecords(mockErrors)).toBe(mockErrors);
  });

  it("accepts real empty lists but never defaults a malformed payload to empty", () => {
    expect(parseErrorRecords([])).toEqual([]);
    for (const value of [null, undefined, {}, { rows: [] }, "[]", [null], [row, null], [{ ...row, message: {} }], [row, row]]) {
      expect(() => parseErrorRecords(value)).toThrow("Некорректный ответ списка ошибок");
    }
  });

  it("preserves order, extra fields, optional relations and zero/false JSON without coercion", () => {
    const rows = [
      { ...row, id: "b", project: null, site: null, context: { stepIndex: 0, retryable: false }, screenshotPath: null, job: { id: "job-b" } },
      { ...row, id: "a", project: { number: "0" }, site: { domain: "synthetic.invalid" }, tracePath: "" }
    ];
    expect(parseErrorRecords(rows)).toBe(rows);
    expect("context" in rows[0] ? rows[0].context : undefined).toEqual({ stepIndex: 0, retryable: false });
    expect(parseErrorRecords([row])).toEqual([row]);
  });

  it("rejects invalid displayed fields without dumping the payload into feedback", () => {
    for (const patch of [{ project: {} }, { site: { domain: 0 } }, { logPath: {} }, { diagnosticClass: false }]) {
      expect(() => parseErrorRecords([{ ...row, ...patch, privateCanary: "DO_NOT_DISPLAY" }])).toThrow(/^Некорректный ответ списка ошибок$/);
    }
  });
});
