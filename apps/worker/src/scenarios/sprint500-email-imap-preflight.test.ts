import { describe, expect, it, vi } from "vitest";

const imapConstructors = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("imapflow", () => ({
  ImapFlow: vi.fn().mockImplementation(function MockImapFlow(options: Record<string, unknown>) {
    imapConstructors.push(options);
    return {
      connect: vi.fn(async () => undefined),
      list: vi.fn(async () => []),
      logout: vi.fn(async () => undefined),
      on: vi.fn(),
    };
  }),
}));

import {
  checkSprint500EmailImapAccount,
  runSprint500EmailImapPreflight,
  type Sprint500EmailPreflightAccountRecord,
  type Sprint500EmailPreflightPersistInput,
  type Sprint500EmailPreflightRepository,
  type Sprint500EmailPreflightResult
} from "./sprint500-email-imap-preflight";

describe("Sprint 500 email IMAP preflight", () => {
  it("checks available email accounts, persists results, and aggregates provider/detail stats", async () => {
    const repo = repositoryFixture([
      account("email-1", "one@rambler.ru", "rambler.ru"),
      account("email-2", "two@example.test", "mail.ru")
    ]);
    const checkAccount = vi.fn(async (mailbox): Promise<Sprint500EmailPreflightResult> => {
      if (mailbox.email.endsWith("@rambler.ru")) {
        return { status: "ok", detail: "login_ok", provider: "rambler.ru", durationMs: 11 };
      }
      return { status: "failed", detail: "login_rejected", provider: "mail.ru", durationMs: 9 };
    });

    const result = await runSprint500EmailImapPreflight(repo.repository, {
      limit: 2,
      concurrency: 2,
      provider: "mail.ru",
      checkAccount
    });

    expect(repo.repository.fetchEmailPreflightCandidates).toHaveBeenCalledWith({ limit: 2, provider: "mail.ru" });
    expect(checkAccount).toHaveBeenCalledTimes(2);
    expect(repo.persisted).toHaveLength(2);
    expect(repo.persisted.map((item) => item.emailAccount.id).sort()).toEqual(["email-1", "email-2"]);
    expect(result).toMatchObject({
      checked: 2,
      ok: 1,
      failed: 1,
      byProvider: {
        "rambler.ru": { ok: 1, failed: 0 },
        "mail.ru": { ok: 0, failed: 1 }
      },
      byDetail: {
        login_ok: 1,
        login_rejected: 1
      }
    });
  });

  it("does not reserve or persist anything when the email feed is empty", async () => {
    const repo = repositoryFixture([]);

    const result = await runSprint500EmailImapPreflight(repo.repository, { limit: 10, concurrency: 5 });

    expect(repo.repository.fetchEmailPreflightCandidates).toHaveBeenCalledWith({ limit: 10 });
    expect(repo.repository.persistEmailPreflightResult).not.toHaveBeenCalled();
    expect(result).toMatchObject({ checked: 0, ok: 0, failed: 0 });
  });

  it("uses the Timeweb catch-all IMAP endpoint", async () => {
    imapConstructors.length = 0;

    await expect(checkSprint500EmailImapAccount({ email: "probe@mail.example.test", password: "mailbox-password", provider: "timeweb" }, 5_000))
      .resolves.toMatchObject({ status: "ok", provider: "timeweb" });

    expect(imapConstructors.at(-1)).toMatchObject({ host: "imap.timeweb.ru", port: 993, secure: true });
  });

  it("logs into catch-all IMAP with the configured inbox username", async () => {
    imapConstructors.length = 0;

    await expect(checkSprint500EmailImapAccount({ email: "probe@mail.example.test", imapUsername: "inbox@mail.example.test", password: "mailbox-password", provider: "timeweb" }, 5_000))
      .resolves.toMatchObject({ status: "ok", provider: "timeweb" });

    expect(imapConstructors.at(-1)).toMatchObject({
      host: "imap.timeweb.ru",
      auth: { user: "inbox@mail.example.test", pass: "mailbox-password" },
    });
  });

  it("uses the current Microsoft Outlook IMAP endpoint", async () => {
    imapConstructors.length = 0;

    await expect(checkSprint500EmailImapAccount({ email: "operator@outlook.com", password: "mailbox-password", provider: "outlook.com" }, 5_000))
      .resolves.toMatchObject({ status: "ok", provider: "outlook.com" });

    expect(imapConstructors.at(-1)).toMatchObject({ host: "outlook.office365.com", port: 993, secure: true });
  });
});

function repositoryFixture(accounts: Sprint500EmailPreflightAccountRecord[]) {
  const persisted: Sprint500EmailPreflightPersistInput[] = [];
  const repository: Sprint500EmailPreflightRepository = {
    fetchEmailPreflightCandidates: vi.fn(async () => accounts),
    persistEmailPreflightResult: vi.fn(async (input) => {
      persisted.push(input);
    })
  };
  return { repository, persisted };
}

function account(id: string, email: string, provider: string): Sprint500EmailPreflightAccountRecord {
  return {
    id,
    email,
    provider,
    account: {
      email,
      password: "mailbox-password",
      provider
    }
  };
}
