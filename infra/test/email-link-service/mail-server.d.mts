// Types for mail-server.mjs (synthetic test mail server; not a product module).
export declare const ORACLE_SCHEMA: "veriflow-synthetic-mail-oracle/v1";
export declare const SCENARIOS: readonly ["normal", "drop", "wrong-recipient", "backdate", "duplicate-distinct"];
export declare const BACKDATE_MS: number;
export type SyntheticMailbox = { address: string; username?: string; password: string; aliases?: string[] };
export type ImapUserCounts = { sessions: number; loginOk: number; loginFailed: number; list: number; selects: number; searches: number; fetchCommands: number; messagesFetched: number; logouts: number };
export type MailOracle = {
  schema: typeof ORACLE_SCHEMA;
  synthetic: true;
  scenario: (typeof SCENARIOS)[number];
  startedAt: string;
  updatedAt: string | null;
  connectionsRefused: number;
  scenarioApplied: number;
  scenarioMisses: number;
  smtp: { connections: number; messagesAccepted: number; messagesDropped: number; recipientsRejected: number; sizeRejected: number; mailboxFull: number; protocolErrors: number; lineTooLong: number; deliveriesPerRecipient: Record<string, number> };
  imap: { connections: number; tlsFailures: number; protocolErrors: number; lineTooLong: number; literalTooLarge: number; loginsFailedUnknownUser: number; perUser: Record<string, ImapUserCounts> };
  mailboxes: Record<string, { messages: number }>;
};
export type MailServerLimits = Partial<{ maxConnections: number; smtpLineBytes: number; smtpMessageBytes: number; smtpRecipients: number; imapLineBytes: number; imapLiteralBytes: number; imapCommandsPerSession: number; authFailuresPerSession: number; messagesPerMailbox: number; idleTimeoutMs: number; sessionMaxMs: number }>;
export type SyntheticMailServer = { readonly smtpPort: number; readonly imapPort: number; oracle(): MailOracle; close(): Promise<void> };
export declare function oracleKey(value: string): string;
export declare function loadUsersFile(path: string): SyntheticMailbox[];
export declare function startSyntheticMailServer(options: {
  host?: string;
  smtpPort?: number;
  imapPort?: number;
  tls: { key: string; cert: string };
  mailboxes: SyntheticMailbox[];
  oracleFile?: string | null;
  scenario?: (typeof SCENARIOS)[number];
  limits?: MailServerLimits;
}): Promise<SyntheticMailServer>;
export declare function forgeDuplicateToken(token: string): string | null;
export declare function applyScenario(scenario: (typeof SCENARIOS)[number], raw: Buffer, receivedAt: Date): Buffer[] | null;
