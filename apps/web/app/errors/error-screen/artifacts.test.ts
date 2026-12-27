import { afterEach, describe, expect, it, vi } from "vitest";
import { artifactKey, createArtifactSaver, requestArtifact, type ArtifactKind } from "./artifacts";
import { createDiagnosisRegistry } from "./diagnosis-registry";
import { createErrorsRequests, ERROR_ARTIFACT_TIMEOUT_MS } from "./requests";
import { createSessionOwner } from "../../../lib/session-generation";

// Only the auth-token boundary is mocked. requestArtifact uses the actual
// fixed URL builder and a correctly typed fetch mock, not a generic apiFetch cast.
vi.mock("../../../lib/api", () => ({ getToken: () => "synthetic-token" }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("Errors artifact read", () => {
  it.each(["screenshot", "trace", "log"] as const)("preserves the %s GET route, token and cancellation signal", async (kind) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response("synthetic artifact"));
    vi.stubGlobal("fetch", transport);
    const controller = new AbortController();
    const result = await requestArtifact("error-a", kind, controller.signal);
    expect(transport).toHaveBeenCalledExactlyOnceWith(`/api/errors/error-a/artifacts/${kind}`, {
      headers: { authorization: "Bearer synthetic-token" }, signal: controller.signal
    });
    expect("blob" in result).toBe(true);
    expect(artifactKey("error-a", kind)).toBe(`${kind}:error-a`);
  });

  it("reports status only and does not read an HTTP error body", async () => {
    const response = new Response("DO_NOT_DISPLAY", { status: 403 });
    const blob = vi.spyOn(response, "blob");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(response));
    expect(await requestArtifact("a", "log", new AbortController().signal)).toEqual({ error: "Не удалось скачать артефакт: 403" });
    expect(blob).not.toHaveBeenCalled();
  });

  it("exposes fetch and body rejections to the page's guarded catch", async () => {
    const failure = new Error("synthetic transport failure");
    const transport = vi.fn<typeof fetch>().mockRejectedValue(failure);
    vi.stubGlobal("fetch", transport);
    await expect(requestArtifact("a", "log", new AbortController().signal)).rejects.toBe(failure);
    const response = new Response("synthetic");
    vi.spyOn(response, "blob").mockRejectedValue(failure);
    transport.mockResolvedValue(response);
    await expect(requestArtifact("a", "log", new AbortController().signal)).rejects.toBe(failure);
  });

  it("does not start fetch for an already retired acquisition", async () => {
    const transport = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", transport);
    const controller = new AbortController();
    controller.abort();
    await expect(requestArtifact("a", "log", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(transport).not.toHaveBeenCalled();
  });
});

function browserBoundary() {
  const link = { href: "", download: "", hidden: false, click: vi.fn(), remove: vi.fn() };
  const append = vi.fn();
  vi.stubGlobal("document", { createElement: vi.fn(() => link), body: { append } });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:synthetic");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  return { link, append, create, revoke };
}

describe("Errors bounded artifact acquisition uses the actual request owner, transport helper and saver", () => {
  for (const stage of ["fetch", "blob"] as const) {
    it.each(["success", "rejection"] as const)(`expires never-settling ${stage}; late %s cannot click or release a retry`, async (outcome) => {
      vi.useFakeTimers();
      const dom = browserBoundary();
      const owner = createErrorsRequests();
      const saver = createArtifactSaver();
      const sessionOwner = createSessionOwner();
      sessionOwner.confirm({ sub: "user-1", jti: "jti-1" }, 0);
      const registry = createDiagnosisRegistry(sessionOwner);
      const expired = vi.fn();
      const response = new Response("synthetic");
      const fetchWait = deferred<Response>();
      const bodyWait = deferred<Blob>();
      const body = vi.spyOn(response, "blob").mockImplementation(() => bodyWait.promise);
      const transport = vi.fn<typeof fetch>().mockReturnValueOnce(stage === "fetch" ? fetchWait.promise : Promise.resolve(response));
      vi.stubGlobal("fetch", transport);
      const old = owner.beginDownload("log:a", expired)!;
      const diagnosis = registry.begin("a")!;
      // No copied request implementation: an obsolete successful result would
      // reach the actual saver and be recorded as an anchor click here.
      const completion = requestArtifact("a", "log", old.signal).then((result) => {
        if ("blob" in result) saver.save(result.blob, "a", "log");
      }, () => {}).finally(old.finish);
      await Promise.resolve();
      await Promise.resolve();
      expect(body).toHaveBeenCalledTimes(stage === "blob" ? 1 : 0);
      vi.advanceTimersByTime(ERROR_ARTIFACT_TIMEOUT_MS - 1);
      expect(expired).not.toHaveBeenCalled();
      expect(old.isCurrent()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(expired).toHaveBeenCalledOnce();
      expect(old.signal.aborted).toBe(true);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(dom.create).not.toHaveBeenCalled();
      const retry = owner.beginDownload("log:a")!;
      const otherKind = owner.beginDownload("trace:a")!;
      const otherRecord = owner.beginDownload("log:b")!;
      owner.beginList()!.finish();
      if (stage === "fetch") {
        if (outcome === "success") fetchWait.resolve(response);
        else fetchWait.reject(new Error("late fetch failure"));
      } else if (outcome === "success") bodyWait.resolve(new Blob(["obsolete"]));
      else bodyWait.reject(new Error("late body failure"));
      await completion;
      expect(body).toHaveBeenCalledTimes(stage === "blob" ? 1 : 0);
      expect(dom.link.click).not.toHaveBeenCalled();
      expect(dom.create).not.toHaveBeenCalled();
      expect(retry.isCurrent()).toBe(true);
      expect(owner.beginDownload("log:a")).toBeUndefined();
      expect(otherKind.isCurrent()).toBe(true);
      expect(otherRecord.isCurrent()).toBe(true);
      expect(diagnosis.isCurrent()).toBe(true);
      expect(registry.getPending().has("a")).toBe(true);
      expect(expired).toHaveBeenCalledOnce();
      const recovered = new Response("recovered");
      vi.spyOn(recovered, "blob").mockResolvedValue(new Blob(["recovered"]));
      transport.mockResolvedValueOnce(recovered);
      await requestArtifact("a", "log", retry.signal).then((result) => {
        if ("blob" in result) saver.save(result.blob, "a", "log");
      }).finally(retry.finish);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(dom.link.click).toHaveBeenCalledOnce();
      expect(dom.link.download).toBe("log-a.log");
      expect(retry.isCurrent()).toBe(false);
      owner.close();
      saver.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });
  }
});

describe("Errors artifact object URL ownership", () => {
  it.each<[ArtifactKind, string]>([["screenshot", ".png"], ["trace", ".zip"], ["log", ".log"]])("preserves %s filename and defers revocation", (kind, extension) => {
    vi.useFakeTimers();
    const dom = browserBoundary();
    const saver = createArtifactSaver();
    saver.save(new Blob(["synthetic"]), "error-a", kind);
    expect(dom.link.download).toBe(`${kind}-error-a${extension}`);
    expect(dom.append).toHaveBeenCalledWith(dom.link);
    expect(dom.link.click).toHaveBeenCalledOnce();
    expect(dom.link.remove).toHaveBeenCalledOnce();
    expect(dom.revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(dom.revoke).toHaveBeenCalledExactlyOnceWith("blob:synthetic");
    saver.dispose();
    expect(dom.revoke).toHaveBeenCalledOnce();
  });

  it("immediately cleans up a failed click", () => {
    vi.useFakeTimers();
    const dom = browserBoundary();
    dom.link.click.mockImplementation(() => { throw new Error("synthetic click failure"); });
    const saver = createArtifactSaver();
    expect(() => saver.save(new Blob(), "a", "log")).toThrow("synthetic click failure");
    expect(dom.link.remove).toHaveBeenCalledOnce();
    expect(dom.revoke).toHaveBeenCalledExactlyOnceWith("blob:synthetic");
    expect(vi.getTimerCount()).toBe(0);
    saver.dispose();
  });

  it("owns all pending revocations at unmount and cannot save after disposal", () => {
    vi.useFakeTimers();
    const dom = browserBoundary();
    dom.create.mockReturnValueOnce("blob:a").mockReturnValueOnce("blob:b");
    const saver = createArtifactSaver();
    saver.save(new Blob(), "a", "log");
    saver.save(new Blob(), "b", "trace");
    saver.dispose();
    expect(dom.revoke.mock.calls).toEqual([["blob:a"], ["blob:b"]]);
    expect(vi.getTimerCount()).toBe(0);
    saver.save(new Blob(), "c", "log");
    saver.dispose();
    expect(dom.create).toHaveBeenCalledTimes(2);
    expect(dom.revoke).toHaveBeenCalledTimes(2);
  });

  it("fault injection: remove and revoke failures cannot replace the primary click failure", () => {
    vi.useFakeTimers();
    const dom = browserBoundary();
    const primary = new Error("primary click failure");
    dom.link.click.mockImplementation(() => { throw primary; });
    dom.link.remove.mockImplementation(() => { throw new Error("remove failure"); });
    dom.revoke.mockImplementation(() => { throw new Error("revoke failure"); });
    const saver = createArtifactSaver();
    expect(() => saver.save(new Blob(), "a", "log")).toThrow(primary);
    expect(dom.link.remove).toHaveBeenCalledOnce();
    expect(dom.revoke).toHaveBeenCalledExactlyOnceWith("blob:synthetic");
    expect(() => saver.dispose()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fault injection: successful handoff survives remove failure and timer cleanup failure", () => {
    vi.useFakeTimers();
    const dom = browserBoundary();
    dom.link.remove.mockImplementation(() => { throw new Error("remove failure"); });
    dom.revoke.mockImplementation(() => { throw new Error("revoke failure"); });
    const saver = createArtifactSaver();
    expect(() => saver.save(new Blob(), "a", "log")).not.toThrow();
    expect(dom.link.click).toHaveBeenCalledOnce();
    expect(dom.revoke).not.toHaveBeenCalled();
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    expect(dom.revoke).toHaveBeenCalledOnce();
    saver.dispose();
    expect(dom.revoke).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fault injection: one failed revoke cannot prevent another URL's disposal", () => {
    vi.useFakeTimers();
    const dom = browserBoundary();
    dom.create.mockReturnValueOnce("blob:a").mockReturnValueOnce("blob:b");
    dom.revoke.mockImplementationOnce(() => { throw new Error("first revoke failure"); });
    const saver = createArtifactSaver();
    saver.save(new Blob(), "a", "log");
    saver.save(new Blob(), "b", "trace");
    expect(() => saver.dispose()).not.toThrow();
    expect(dom.revoke.mock.calls).toEqual([["blob:a"], ["blob:b"]]);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    saver.dispose();
    expect(dom.revoke).toHaveBeenCalledTimes(2);
  });
});
