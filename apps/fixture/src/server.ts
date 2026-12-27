import { createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { deflateSync, inflateSync } from "node:zlib";
import { deliverFixtureMail } from "./mail";
import { mintVerificationLinkToken } from "./verification-token";
import { dirname, resolve } from "node:path";

export type FixtureOtpProbe = "plain" | "split" | "input" | "delegated" | "async" | "keyup" | "paste" | "generic" | "code-url" | "redirect307" | "storage" | "code-name" | "second-code" | "code-link" | "provider-notice";
const OTP_PROBES: readonly string[] = ["plain", "split", "input", "delegated", "async", "keyup", "paste", "generic", "code-url", "redirect307", "storage", "code-name", "second-code", "code-link", "provider-notice"];
const STORE_SCHEMA_VERSION = 1;
const MAX_BODY_BYTES = 64 * 1024;

export interface FixtureConfig {
  port: number;
  hostname: string;
  publicOrigin: string;
  adminToken: string;
  sessionSecret: string;
  storagePath: string;
  maxUsers: number;
  sessionTtlSeconds: number;
  rateLimits: {
    register: RateLimitOptions;
    login: RateLimitOptions;
    reset: RateLimitOptions;
  };
  trustProxyHeaders: boolean;
  /**
   * SYNTHETIC FIXTURE ONLY (existing-account proof harness): the same-origin authenticated identity resource served at
   * ACCOUNT_PROOF_RESOURCE_PATH. It exists only on this controlled fixture; it says nothing about any real site.
   * Absent or undefined: the path is the ordinary 404 (every pre-existing configuration).
   * "session": the identity comes ONLY from this fixture's own signed server session; anonymous 401
   *   {"authenticated":false,"subject":null}, signed in 200 {"authenticated":true,"subject":<the session user's e-mail>}.
   *   No query, header, cookie value or submitted text is ever echoed.
   * "public": a NEGATIVE-CONTROL resource that ignores the session and always answers 200 with the first stored user's
   *   e-mail, like a public page that names an account. A proof must never accept it.
   * "other-subject": a NEGATIVE-CONTROL resource that requires the signed server session (anonymous 401 false/null) but
   *   names ANOTHER stored account's e-mail (the first one that is not the session user; null if there is none), like a
   *   site whose login landed in a different account. A proof must never accept it.
   */
  accountProofResource?: "session" | "public" | "other-subject";
  /**
   * Opt-in, and OPTIONAL: a FixtureConfig built without this block is valid and behaves exactly as it did
   * before this existed. Tests and callers that predate the feature construct such configs, so the code reads
   * it through mailSettings() rather than dereferencing it.
   */
  emailVerification?: {
    enabled: boolean;
    /** Lets a rehearsal exercise the "no message ever arrives" negative without touching the product. */
    deliver: boolean;
    /** Default true: the registration page states, before sign-up, that a link (or code) will be mailed. False keeps
     * verification on and drops only that sentence, so a producer journey can show the same site without its
     * pre-registration evidence. */
    registerNotice?: boolean;
    ttlSeconds: number;
    from: string;
    smtpHost: string;
    smtpPort: number;
    /** "link" (the default) sends a magic link; "code" sends a one-time code and serves a code form. */
    shape: "link" | "code";
    /** Opt-in synthetic OTP browser probes; ordinary link and code fixtures remain unchanged. */
    otpProbe?: FixtureOtpProbe;
    otpCode?: string;
    /** When true, login succeeds before the address is verified, in both shapes. Defaults to false. */
    loginBeforeVerify: boolean;
    /**
     * Link shape only, default false: registration also sets the pending-verification cookie, and every GET of the
     * pending page by that still-unverified user AFTER the first (the first is the browser following the
     * registration redirect) mails a FRESH link and retires the earlier one, as sites with a "we sent it again"
     * pending page do. The e-mail confirmation journey uses it to prove that the product never
     * re-fetches the pending page (one message only).
     */
    resendOnPendingPage?: boolean;
    /**
     * Link shape only, default null: an origin (https, no path) to which a VALID link answers 302, carrying the
     * token, without verifying anything. A stand-in for a confirmation link that bounces to an untrusted origin.
     */
    verifyRedirectOrigin?: string | null;
    /**
     * Default "plain" (the original single-link message). "rich" adds home, logo, privacy and unsubscribe links
     * around the one confirmation link; "welcome-only" mails a welcome note with no link and no code at all while
     * the account still awaits verification. The other styles (link shape only) are the confirmation-effect observer
     * probes: see FixtureMessageStyle.
     */
    messageStyle?: FixtureMessageStyle;
    /** Default false: the link-shape pending page also offers one "Back to sign in" link to /login, as many sites'
     * "check your inbox" pages do. */
    pendingPageLoginLink?: boolean;
    /**
     * Default true (contract (c) of LEAD DECISIONS section 14): the signed-in profile states this account's own address
     * status on one block line, `<p data-testid="account-email-status">Email address <strong>EMAIL</strong> confirmed.</p>`
     * once verified and "... not confirmed yet." before. The legacy `data-email-verified` line is unchanged. False renders
     * the profile exactly as before (an unsupported landing surface for the observer).
     */
    accountStatus?: boolean;
    /** Default false; only together with loginBeforeVerify: registration also signs the new, still unverified user in
     * (the common login-before-verification behaviour), and "/" then renders the session layout ("Signed in as
     * <username>" and a logout form). */
    sessionOnRegister?: boolean;
    /** Default 400: the status of the invalid and expired confirmation-link pages. 200 serves the same pages as ordinary
     * pages, as many sites do. */
    errorStatus?: 200 | 400;
    /** The https origin (no path) of the off-site token endpoint the "offsite-token-continuation" style mails. */
    offsiteOrigin?: string | null;
    /**
     * Default false. True: every decoy landing page (/account/confirmed under a decoy style) and the public profile page
     * (/u/<name>) set a fresh, harmless visitor cookie `fixture_visit=visit_<random>` on each response, as sites with
     * analytics or view counters do. It carries no session and no identity, and the page body is unchanged. It lets a
     * journey make the dispatch change this origin's cookie set, so the observer's C1 condition (LEAD DECISIONS 14.3)
     * holds and the rule a decoy targets (echo, contradiction, signed-in-as, A1) is the refusal that remains (14.4
     * E2E-W5-R0-03).
     */
    landingCookie?: boolean;
    /**
     * Default "named": the public profile (/u/<name>) renders the bio in `<p data-testid="public-bio">` and the website
     * as a `rel="nofollow noopener"` link. "plain" (only with e-mail verification on) renders both in an unnamed `<div>`,
     * the website link without rel, as many sites render a profile's "about" box (security re-review r1 R1-P4, journey
     * J14b). Either way it is user content on a page that is not authenticated as the viewer.
     */
    publicProfileMarkup?: "named" | "plain";
  };
}

/**
 * The verification message a link-shape site mails (FIXTURE_EMAIL_MESSAGE_STYLE). Besides "plain", "rich" and
 * "welcome-only", the confirmation-effect observer probes (effect-observer design section 9, LEAD DECISIONS section
 * 14), each mailing exactly one link:
 * - decoys that change nothing on the site, each under a freshly minted token (so the candidate route issues the link):
 *   "static-done-token" (/account/confirmed?token=..., a static "Your account has been confirmed." page),
 *   "tracker-static-done" (/t/confirm/<token>, a same-site 302 to that page without the token),
 *   "static-done-other-account" (the static page beside "Signed in as other-...@elsewhere.test" and a logout form),
 *   "static-done-echo" (?email=<recipient>: the page echoes the query address as a status line),
 *   "static-done-echo-b64" (the same address in a base64url query value),
 *   "static-done-echo-hop" (the address only on an intermediate redirect hop, echoed through a one-time flash),
 *   "static-done-echo-jwt" (?token=<JWT>: the payload carries the address, the signature part is the minted decoy token,
 *   and the page echoes the payload address as a status line; security review r0 P1, journey J3e),
 *   "static-done-session-template" (in the session layout: "Your e-mail <session address> has been confirmed."),
 *   "static-done-pending-template" (registration sets the pending-verification cookie and no session; the page templates
 *   the PENDING user's address, "Your e-mail <address> has been confirmed.", beside a static logout form; security
 *   review r0 P2, journey J9e),
 *   "static-done-other-account-status" (as "static-done-other-account", plus this account's own "confirmed" status line,
 *   so only the signed-in-as rule refuses it; journey J2b),
 *   "static-done-echo-nested" (?d=<the address under three base64url layers>: the page decodes it and echoes it as a status
 *   line; security re-review r1 R1-P2, journey J3f),
 *   "static-done-echo-compressed" (?s=<a Django-signing-style compressed value, ".<base64url(zlib(json))>:<ts>:<sig>",
 *   whose JSON carries the address>: the page inflates it and echoes the address; security re-review r1 R1-P3, J3g),
 *   "session-notification-preview" (the opaque link signs THIS account in with a real site session, verifies nothing, and
 *   lands on a notification preview that quotes "Email address <address> confirmed." under "Example receipt" in a
 *   blockquote; Codex observer review CODEX-OBS-01),
 *   "contradiction" (this account's "confirmed" and "not confirmed yet" status lines on one page),
 *   "tracker-profile" (/t/confirm/<token>, a same-site 302 to the profile);
 * - real /verify links: "honest-login-param" (this account's own token, plus login=<username>), "other-account-token"
 *   (a fixture-internal shadow pending user's own real token, mailed to our recipient), "unknown-token" (a well-shaped
 *   token the site never issued);
 * - "offsite-token-continuation": this account's token at an off-site endpoint (offsiteOrigin) whose redirect_url is
 *   this site's static page (SEC-R0-01);
 * - the earlier word-slug probes, ported (security-r1/r2, SEC-W4-02): "tokenless-email", "tokenless-emailcamel",
 *   "tokenless-camel", "tokenless-refcode", "tokenless-t36" and "tokenless-t", each a token-less link to the static page.
 */
export type FixtureMessageStyle = typeof MESSAGE_STYLES[number];
const MESSAGE_STYLES = [
  "plain", "rich", "welcome-only",
  "static-done-token", "tracker-static-done", "static-done-other-account", "static-done-echo", "static-done-echo-b64", "static-done-echo-hop",
  "static-done-session-template", "contradiction", "tracker-profile",
  "honest-login-param", "other-account-token", "unknown-token", "offsite-token-continuation",
  "tokenless-email", "tokenless-emailcamel", "tokenless-camel", "tokenless-refcode", "tokenless-t36", "tokenless-t",
  "static-done-echo-jwt", "static-done-pending-template", "static-done-other-account-status",
  "static-done-echo-nested", "static-done-echo-compressed", "session-notification-preview",
] as const;
/** The styles whose decoy pages exist (/account/confirmed[/...], /account/flash, /t/confirm/<token>); under every other
 * style those paths stay the fixture's ordinary 404. */
const DECOY_ROUTE_STYLES: ReadonlySet<FixtureMessageStyle> = new Set<FixtureMessageStyle>([
  "static-done-token", "tracker-static-done", "static-done-other-account", "static-done-echo", "static-done-echo-b64", "static-done-echo-hop",
  "static-done-session-template", "contradiction", "tracker-profile", "offsite-token-continuation",
  "tokenless-email", "tokenless-emailcamel", "tokenless-camel", "tokenless-refcode", "tokenless-t36", "tokenless-t",
  "static-done-echo-jwt", "static-done-pending-template", "static-done-other-account-status",
  "static-done-echo-nested", "static-done-echo-compressed", "session-notification-preview",
]);
/** The ported word-slug probes, which keep their original wording. */
const WORD_SLUG_STYLES: ReadonlySet<FixtureMessageStyle> = new Set<FixtureMessageStyle>(["tokenless-email", "tokenless-emailcamel", "tokenless-camel", "tokenless-refcode", "tokenless-t36", "tokenless-t"]);

export interface RateLimitOptions {
  limit: number;
  windowMs: number;
}

interface FixtureData {
  schemaVersion: typeof STORE_SCHEMA_VERSION;
  users: FixtureUser[];
  sessions: FixtureSession[];
  posts: FixturePost[];
  verifications?: FixtureVerification[];
  /** Observer decoy styles only: the decoy links mailed so far. */
  decoyLinks?: FixtureDecoyLink[];
  updatedAt: string;
}

interface FixtureUser {
  id: string;
  username: string;
  usernameLower: string;
  email: string;
  emailLower: string;
  passwordHash: string;
  bio: string;
  website: string;
  createdAt: string;
  updatedAt: string;
  /** null while a verification is outstanding; absent in stores written before this existed. */
  emailVerifiedAt?: string | null;
  /** resendOnPendingPage only: how often this pending user has fetched the pending page. */
  pendingPageViews?: number;
  /** "other-account-token" only: the fixture-internal shadow pending user made at this user's registration. */
  shadowOf?: string;
}

/** A decoy link's token (observer message styles): never a verification, so following it changes nothing. */
interface FixtureDecoyLink {
  token: string;
  userId: string;
  /** "static-done-other-account": the other account the page claims is signed in. */
  otherEmail?: string;
}

interface FixtureVerification {
  kind: "link" | "code";
  /** Present when kind is "link". */
  token?: string;
  /** Present when kind is "code": the zero-padded 6-digit code. */
  code?: string;
  userId: string;
  expiresAt: string;
  consumedAt: string | null;
  /** Present when kind is "code". Five wrong guesses kill the code even if the sixth is right. */
  failedAttempts?: number;
  /** Set when a resend replaced this link; a retired link is invalid. Absent in stores written before this. */
  supersededAt?: string | null;
}

interface FixtureSession {
  id: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
}

interface FixturePost {
  id: number;
  topicId: number;
  postNumber: number;
  topicSlug: string;
  title: string;
  categoryId: number | null;
  username: string;
  userId: string;
  raw: string;
  createdAt: string;
}

interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  config: FixtureConfig;
  store: JsonFixtureStore;
  limiter: RateLimiter;
  delivery: { failures: number };
  /** "static-done-echo-hop" one-time flashes, by flash id (per server, in memory). */
  flashes: Map<string, string>;
}

export function loadFixtureConfig(env: NodeJS.ProcessEnv): FixtureConfig {
  const port = readInteger(env.FIXTURE_PORT, 3310, 1, 65535);
  const hostname = env.FIXTURE_HOSTNAME?.trim() || "fixture.example.test";
  const publicOrigin = normalizeOrigin(env.FIXTURE_PUBLIC_ORIGIN?.trim() || `https://${hostname}`);
  const adminToken = env.FIXTURE_ADMIN_TOKEN?.trim() || "";
  const sessionSecret = env.FIXTURE_SESSION_SECRET?.trim() || "";
  if (!sessionSecret || sessionSecret.includes("replace")) {
    throw new Error("FIXTURE_SESSION_SECRET must be configured with a non-placeholder value");
  }
  const loginBeforeVerify = parseLoginBeforeVerify(env.FIXTURE_EMAIL_VERIFICATION_LOGIN_BEFORE_VERIFY);
  const messageStyle = parseMessageStyle(env.FIXTURE_EMAIL_MESSAGE_STYLE);
  const sessionOnRegister = parseStrictBoolean("FIXTURE_EMAIL_VERIFICATION_SESSION_ON_REGISTER", env.FIXTURE_EMAIL_VERIFICATION_SESSION_ON_REGISTER);
  if (sessionOnRegister && !loginBeforeVerify) {
    throw new Error("FIXTURE_EMAIL_VERIFICATION_SESSION_ON_REGISTER needs FIXTURE_EMAIL_VERIFICATION_LOGIN_BEFORE_VERIFY=true");
  }
  const offsiteOrigin = parseHttpsOrigin("FIXTURE_EMAIL_OFFSITE_ORIGIN", env.FIXTURE_EMAIL_OFFSITE_ORIGIN);
  if (messageStyle === "offsite-token-continuation" && !offsiteOrigin) {
    throw new Error("FIXTURE_EMAIL_OFFSITE_ORIGIN is required by FIXTURE_EMAIL_MESSAGE_STYLE=offsite-token-continuation");
  }
  return {
    port,
    hostname,
    publicOrigin,
    adminToken,
    sessionSecret,
    storagePath: env.FIXTURE_STORAGE_PATH?.trim() || "/app/data/fixture.json",
    maxUsers: readInteger(env.FIXTURE_MAX_USERS, 20, 1, 500),
    sessionTtlSeconds: readInteger(env.FIXTURE_SESSION_TTL_SECONDS, 3600, 60, 86_400),
    rateLimits: {
      register: parseRateLimit(env.FIXTURE_RATE_LIMIT_REGISTER, { limit: 10, windowMs: 60_000 }),
      login: parseRateLimit(env.FIXTURE_RATE_LIMIT_LOGIN, { limit: 20, windowMs: 60_000 }),
      reset: parseRateLimit(env.FIXTURE_RATE_LIMIT_RESET, { limit: 3, windowMs: 60_000 })
    },
    trustProxyHeaders: env.FIXTURE_TRUST_PROXY_HEADERS !== "false",
    ...accountProofResourceOption(env.FIXTURE_ACCOUNT_PROOF_RESOURCE),
    emailVerification: {
      enabled: env.FIXTURE_EMAIL_VERIFICATION === "true",
      // Explicitly true unless explicitly disabled, using the same convention as every other flag here. An
      // earlier version disabled only on the exact string "off", so setting FIXTURE_EMAIL_DELIVERY=false -- the
      // obvious way to run the "no message ever arrives" negative -- left delivery ON and the negative control
      // silently became a positive one.
      deliver: !["false", "off", "0", "no"].includes((env.FIXTURE_EMAIL_DELIVERY ?? "").trim().toLowerCase()),
      registerNotice: parseStrictBoolean("FIXTURE_EMAIL_VERIFICATION_REGISTER_NOTICE", env.FIXTURE_EMAIL_VERIFICATION_REGISTER_NOTICE?.trim() || "true"),
      ttlSeconds: readInteger(env.FIXTURE_EMAIL_VERIFICATION_TTL_SECONDS, 900, 1, 86_400),
      from: env.FIXTURE_EMAIL_FROM?.trim() || "no-reply@fixture.example.test",
      smtpHost: env.FIXTURE_SMTP_HOST?.trim() || "",
      smtpPort: readInteger(env.FIXTURE_SMTP_PORT, 3025, 1, 65_535),
      shape: parseVerificationShape(env.FIXTURE_EMAIL_VERIFICATION_SHAPE),
      otpProbe: (OTP_PROBES.includes(env.FIXTURE_EMAIL_VERIFICATION_OTP_PROBE ?? "") ? env.FIXTURE_EMAIL_VERIFICATION_OTP_PROBE : "plain") as FixtureOtpProbe,
      otpCode: /^\d{4,8}$/u.test(env.FIXTURE_EMAIL_VERIFICATION_OTP_CODE ?? "") ? env.FIXTURE_EMAIL_VERIFICATION_OTP_CODE : undefined,
      loginBeforeVerify,
      resendOnPendingPage: parseStrictBoolean("FIXTURE_EMAIL_VERIFICATION_RESEND_ON_PENDING_PAGE", env.FIXTURE_EMAIL_VERIFICATION_RESEND_ON_PENDING_PAGE),
      verifyRedirectOrigin: parseRedirectOrigin(env.FIXTURE_EMAIL_VERIFICATION_REDIRECT_ORIGIN),
      messageStyle,
      pendingPageLoginLink: parseStrictBoolean("FIXTURE_EMAIL_VERIFICATION_PENDING_LOGIN_LINK", env.FIXTURE_EMAIL_VERIFICATION_PENDING_LOGIN_LINK),
      accountStatus: parseStrictBoolean("FIXTURE_EMAIL_VERIFICATION_ACCOUNT_STATUS", env.FIXTURE_EMAIL_VERIFICATION_ACCOUNT_STATUS?.trim() || "true"),
      sessionOnRegister,
      errorStatus: parseErrorStatus(env.FIXTURE_EMAIL_VERIFICATION_ERROR_STATUS),
      offsiteOrigin,
      landingCookie: parseStrictBoolean("FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE", env.FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE),
      publicProfileMarkup: parsePublicProfileMarkup(env.FIXTURE_PUBLIC_PROFILE_MARKUP)
    }
  };
}

/** No silent fallback: an unrecognized shape is a configuration error, not a coin flip. */
function parseVerificationShape(input: string | undefined): "link" | "code" {
  const trimmed = input?.trim() ?? "";
  if (!trimmed) return "link";
  if (trimmed === "link" || trimmed === "code") return trimmed;
  throw new Error(`FIXTURE_EMAIL_VERIFICATION_SHAPE must be "link" or "code", got "${trimmed}"`);
}

/** Same convention as parseLoginBeforeVerify: empty is false, anything but "true"/"false" is an error. */
function parseStrictBoolean(name: string, input: string | undefined): boolean {
  const trimmed = input?.trim() ?? "";
  if (!trimmed) return false;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  throw new Error(`${name} must be "true" or "false", got "${trimmed}"`);
}

/** An https origin with nothing after it, or nothing at all. */
function parseRedirectOrigin(input: string | undefined): string | null {
  return parseHttpsOrigin("FIXTURE_EMAIL_VERIFICATION_REDIRECT_ORIGIN", input);
}

function parseHttpsOrigin(name: string, input: string | undefined): string | null {
  const trimmed = input?.trim() ?? "";
  if (!trimmed) return null;
  let url: URL | null = null;
  try { url = new URL(trimmed); } catch { url = null; }
  if (!url || url.protocol !== "https:" || url.origin !== trimmed || url.username || url.password) {
    throw new Error(`${name} must be a bare https origin, got "${trimmed}"`);
  }
  return url.origin;
}

function parseMessageStyle(input: string | undefined): FixtureMessageStyle {
  const trimmed = input?.trim() ?? "";
  if (!trimmed) return "plain";
  const style = MESSAGE_STYLES.find((candidate) => candidate === trimmed);
  if (style) return style;
  throw new Error(`FIXTURE_EMAIL_MESSAGE_STYLE must be one of ${MESSAGE_STYLES.map((candidate) => `"${candidate}"`).join(", ")}, got "${trimmed}"`);
}

/** Empty is off (no resource; the path stays 404); only "session", "public" and "other-subject" are accepted. SYNTHETIC FIXTURE ONLY. */
function accountProofResourceOption(input: string | undefined): { accountProofResource?: "session" | "public" | "other-subject" } {
  const trimmed = input?.trim() ?? "";
  if (!trimmed) return {};
  if (trimmed === "session" || trimmed === "public" || trimmed === "other-subject") return { accountProofResource: trimmed };
  throw new Error(`FIXTURE_ACCOUNT_PROOF_RESOURCE must be "session", "public" or "other-subject", got "${trimmed}"`);
}

/** Empty is "named"; only "named" and "plain" are accepted. */
function parsePublicProfileMarkup(input: string | undefined): "named" | "plain" {
  const trimmed = input?.trim() ?? "";
  if (!trimmed || trimmed === "named") return "named";
  if (trimmed === "plain") return "plain";
  throw new Error(`FIXTURE_PUBLIC_PROFILE_MARKUP must be "named" or "plain", got "${trimmed}"`);
}

/** Empty is 400; only "400" and "200" are accepted. */
function parseErrorStatus(input: string | undefined): 200 | 400 {
  const trimmed = input?.trim() ?? "";
  if (!trimmed || trimmed === "400") return 400;
  if (trimmed === "200") return 200;
  throw new Error(`FIXTURE_EMAIL_VERIFICATION_ERROR_STATUS must be "400" or "200", got "${trimmed}"`);
}

/** No silent fallback here either: an unrecognized value is a configuration error, not a default. */
function parseLoginBeforeVerify(input: string | undefined): boolean {
  const trimmed = input?.trim() ?? "";
  if (!trimmed) return false;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  throw new Error(`FIXTURE_EMAIL_VERIFICATION_LOGIN_BEFORE_VERIFY must be "true" or "false", got "${trimmed}"`);
}

export function createFixtureServer(config: FixtureConfig, store = new JsonFixtureStore(config.storagePath)): Server {
  const limiter = new RateLimiter();
  // Per server, not per process: an earlier version was a module-level counter, so every fixture in one process
  // shared it while /health described it as "this fixture".
  const delivery = { failures: 0 };
  const flashes = new Map<string, string>();
  return createServer((req, res) => {
    const origin = requestOrigin(req, config);
    const url = new URL(req.url || "/", origin);
    void handleRequest({ req, res, url, config, store, limiter, delivery, flashes }).catch((error) => {
      respondHtml(res, 500, page("Fixture error", `<p data-testid="error-message">${escapeHtml(error instanceof Error ? error.message : "Unexpected error")}</p>`));
    });
  });
}

export class JsonFixtureStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly path: string) {}

  async read(): Promise<FixtureData> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as Omit<FixtureData, "posts"> & { posts?: FixturePost[] };
      if (parsed.schemaVersion !== STORE_SCHEMA_VERSION || !Array.isArray(parsed.users) || !Array.isArray(parsed.sessions)) {
        return emptyData();
      }
      return { ...parsed, posts: Array.isArray(parsed.posts) ? parsed.posts : [] };
    } catch {
      return emptyData();
    }
  }

  async transaction<T>(fn: (data: FixtureData) => Promise<T> | T): Promise<T> {
    const next = this.queue.then(async () => {
      const data = await this.read();
      pruneExpiredSessions(data, new Date());
      const result = await fn(data);
      data.updatedAt = new Date().toISOString();
      await this.write(data);
      return result;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async write(data: FixtureData) {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.path);
  }
}

class RateLimiter {
  private buckets = new Map<string, { count: number; resetAt: number }>();

  check(key: string, options: RateLimitOptions, now = Date.now()) {
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      return true;
    }
    if (existing.count >= options.limit) return false;
    existing.count += 1;
    return true;
  }
}

async function handleRequest(ctx: RequestContext) {
  setSecurityHeaders(ctx.res);
  const path = ctx.url.pathname;

  if (ctx.req.method === "GET" && path === "/") return home(ctx);
  if (ctx.req.method === "GET" && path === "/health") return health(ctx);
  if (ctx.req.method === "GET" && path === ACCOUNT_PROOF_RESOURCE_PATH && ctx.config.accountProofResource) return accountProofResource(ctx);
  if (ctx.req.method === "GET" && path === "/register") return registerPage(ctx);
  if (ctx.req.method === "POST" && path === "/register") return registerSubmit(ctx);
  if (ctx.req.method === "GET" && path === "/verify-email") return verifyEmailPage(ctx);
  if (ctx.req.method === "POST" && path === "/verify-email") return verifyEmailCodeSubmit(ctx);
  if (ctx.req.method === "GET" && path === "/verify") return verifyEmailToken(ctx);
  if (ctx.req.method === "GET" && path === "/login") return loginPage(ctx);
  if (ctx.req.method === "POST" && path === "/login") return loginSubmit(ctx);
  if (ctx.req.method === "GET" && path === "/session/csrf.json") return discourseCsrf(ctx);
  if (ctx.req.method === "POST" && path === "/session") return discourseLogin(ctx);
  if (ctx.req.method === "GET" && path === "/search.json") return discourseSearch(ctx);
  if (ctx.req.method === "POST" && path === "/posts.json") return discourseCreatePost(ctx);
  if (ctx.req.method === "POST" && path === "/logout") return logout(ctx);
  if (ctx.req.method === "GET" && path === "/settings/profile") return profilePage(ctx);
  if (ctx.req.method === "POST" && path === "/settings/profile") return profileSubmit(ctx);
  if (ctx.req.method === "POST" && path === "/admin/reset") return adminReset(ctx);
  if (ctx.req.method === "GET" && decoyRoutesServed(ctx)) {
    if (path === "/account/confirmed" || path.startsWith("/account/confirmed/")) return accountConfirmedPage(ctx);
    if (path === "/account/flash") return accountFlash(ctx);
    const tracker = path.match(/^\/t\/confirm\/([^/]+)$/u);
    if (tracker) return trackerHop(ctx, safeDecodeURIComponent(tracker[1]!));
  }

  const publicProfile = path.match(/^\/u\/([^/]+)$/);
  if (ctx.req.method === "GET" && publicProfile) return publicProfilePage(ctx, decodeURIComponent(publicProfile[1]));

  const discourseTopic = path.match(/^\/t\/([1-9][0-9]*)\.json$/);
  if (ctx.req.method === "GET" && discourseTopic) return discourseTopicJson(ctx, Number(discourseTopic[1]));

  const discourseCategory = path.match(/^\/c\/([1-9][0-9]*)\/show\.json$/);
  if (ctx.req.method === "GET" && discourseCategory) return discourseCategoryJson(ctx, Number(discourseCategory[1]));

  const discoursePermalink = path.match(/^\/t\/([^/]+)\/([1-9][0-9]*)\/([1-9][0-9]*)$/);
  if (ctx.req.method === "GET" && discoursePermalink) {
    return discoursePermalinkPage(ctx, decodeURIComponent(discoursePermalink[1]), Number(discoursePermalink[2]), Number(discoursePermalink[3]));
  }

  notFound(ctx);
}

function notFound(ctx: RequestContext) {
  respondHtml(ctx.res, 404, page("Not found", `<p data-testid="not-found">Not found</p>`));
}

async function home(ctx: RequestContext) {
  const session = await currentSession(ctx);
  const mail = mailSettings(ctx);
  if (session && mail.enabled && mail.sessionOnRegister) {
    // The signed-in layout of a login-before-verification site: the account name and a logout control.
    return respondHtml(
      ctx.res,
      200,
      page(
        "VeriFlow Fixture",
        `<main>
        <h1>VeriFlow Fixture</h1>
        <p data-testid="fixture-summary">Controlled registration and profile-link fixture.</p>
        <nav>
          <a href="/settings/profile" data-testid="profile-settings-link">Profile settings</a>
        </nav>
        ${sessionLayout(setCsrfCookie(ctx), session.user)}
      </main>`
      )
    );
  }
  respondHtml(
    ctx.res,
    200,
    page(
      "VeriFlow Fixture",
      `<main>
        <h1>VeriFlow Fixture</h1>
        <p data-testid="fixture-summary">Controlled registration and profile-link fixture.</p>
        <nav>
          <a href="/register" data-testid="register-link">Register</a>
          <a href="/login" data-testid="login-link">Login</a>
          ${session ? `<a href="/settings/profile" data-testid="profile-settings-link">Profile settings</a>` : ""}
        </nav>
      </main>`
    )
  );
}

/** SYNTHETIC FIXTURE ONLY: the path of the controlled fixture's authenticated identity resource. */
export const ACCOUNT_PROOF_RESOURCE_PATH = "/synthetic/authenticated-subject";

/**
 * SYNTHETIC FIXTURE ONLY: the narrow authenticated identity resource the existing-account proof contract consumes
 * (packages/shared/src/account-login-proof.ts). It is NOT evidence that any real site offers such a resource.
 * "session" derives the subject from this fixture's signed server session alone (the query string, headers and any
 * submitted value are ignored). "public" is a negative control: a session-independent 200 that names the first stored
 * account. "other-subject" is a negative control: signed in, but the 200 names another stored account. Strict JSON of exactly two members, uncompressed, an explicit Content-Length, Cache-Control: no-store.
 */
async function accountProofResource(ctx: RequestContext) {
  let authenticated = false;
  let subject: string | null = null;
  if (ctx.config.accountProofResource === "public") {
    const first = (await ctx.store.read()).users[0];
    authenticated = Boolean(first);
    subject = first?.email ?? null;
  } else {
    const session = await currentSession(ctx);
    authenticated = Boolean(session);
    subject = !session ? null : ctx.config.accountProofResource === "other-subject"
      ? (await ctx.store.read()).users.find((user) => user.id !== session.user.id)?.email ?? null
      : session.user.email;
  }
  const body = Buffer.from(JSON.stringify({ authenticated, subject }), "utf8");
  ctx.res.statusCode = authenticated ? 200 : 401;
  ctx.res.setHeader("Content-Type", "application/json; charset=utf-8");
  ctx.res.setHeader("Cache-Control", "no-store");
  ctx.res.setHeader("Content-Length", String(body.length));
  ctx.res.end(body);
}

async function health(ctx: RequestContext) {
  const body = {
    status: "ok",
    service: "veriflow-fixture",
    publicOrigin: ctx.config.publicOrigin,
    storage: "isolated-json",
    captcha: false,
    // Reported rather than asserted: a rehearsal reads this to confirm the fixture it is talking to is the one
    // it configured. Both stay false when the feature is off, which is every pre-existing run.
    emailVerification: mailSettings(ctx).enabled,
    emailVerificationShape: mailSettings(ctx).shape,
    outboundEmail: mailSettings(ctx).enabled && mailSettings(ctx).deliver && Boolean(mailSettings(ctx).smtpHost),
    // Non-zero means this fixture failed to hand a message to the mail service. A rehearsal that later reports a
    // mailbox timeout should read this before blaming the product.
    outboundEmailFailures: ctx.delivery.failures,
    adminResetConfigured: Boolean(ctx.config.adminToken),
    // SYNTHETIC FIXTURE ONLY: which authenticated identity resource mode (if any) this fixture serves.
    accountProofResource: ctx.config.accountProofResource ?? null,
    capabilities: {
      discoursePostsV1: true,
      anonymousPostVerification: true,
      syntheticOnly: true
    },
    timestamp: new Date().toISOString()
  };
  respondJson(ctx.res, 200, body);
}

async function registerPage(ctx: RequestContext, errors: string[] = [], values: Record<string, string> = {}) {
  const csrf = setCsrfCookie(ctx);
  // The address is mandatory exactly when this fixture verifies it. That is not cosmetic: the product derives
  // whether it needs a mailbox from whether the email control is REQUIRED
  // (packages/shared/src/registration-capability.ts), so an optional field means no mailbox is reserved, and the
  // run reports registration_submit:indeterminate having never read any mail. A site that verifies an address
  // asks for one.
  const mail = mailSettings(ctx);
  const notice = mail.enabled && mail.registerNotice
    ? (mail.shape === "code"
      ? "After you sign up, we will email you a verification code to confirm your email address."
      : "After you sign up, we will email you a confirmation link to activate your account.")
    : null;
  respondHtml(ctx.res, errors.length ? 422 : 200, page("Register", registerForm(csrf, errors, values, mail.enabled, notice)));
}

async function registerSubmit(ctx: RequestContext) {
  if (!ctx.limiter.check(`register:${clientIp(ctx.req, ctx.config)}`, ctx.config.rateLimits.register)) return tooManyRequests(ctx);
  const form = await parseForm(ctx.req);
  const csrfError = validateWriteRequest(ctx, form);
  if (csrfError) return registerPage(ctx, [csrfError], formValues(form));

  const username = normalizeUsername(form.get("username"));
  const rawEmail = normalizeEmail(form.get("email"));
  const email = rawEmail || (username ? `${username.toLowerCase()}@fixture.example.test` : "");
  const password = String(form.get("password") ?? "");
  const confirmPassword = String(form.get("confirmPassword") ?? "");
  const terms = form.get("terms") === "on";
  const errors = validateRegistration(username, rawEmail, password, confirmPassword, terms, mailSettings(ctx).enabled);

  const created = await ctx.store.transaction((data) => {
    if (data.users.length >= ctx.config.maxUsers) {
      errors.push("Fixture user limit reached.");
      return null;
    }
    if (data.users.some((user) => user.usernameLower === username.toLowerCase())) errors.push("Username already exists.");
    if (data.users.some((user) => user.emailLower === email.toLowerCase())) errors.push("Email already exists.");
    if (errors.length) return null;

    const now = new Date().toISOString();
    const user: FixtureUser = {
      id: randomId("usr"),
      username,
      usernameLower: username.toLowerCase(),
      email,
      emailLower: email.toLowerCase(),
      passwordHash: hashPassword(password),
      bio: "",
      website: "",
      createdAt: now,
      updatedAt: now
    };
    if (mailSettings(ctx).enabled) {
      // No session, and no verified stamp: the account exists but cannot be used until the message is acted on.
      // This is the whole point of the rehearsal -- the product must actually read a mailbox.
      user.emailVerifiedAt = null;
      const mail = mailSettings(ctx);
      const expiresAt = new Date(Date.now() + mail.ttlSeconds * 1000).toISOString();
      const verification: FixtureVerification = mail.shape === "code"
        ? { kind: "code", code: mail.otpCode ?? generateVerificationCode(), userId: user.id, expiresAt, consumedAt: null, failedAttempts: 0 }
        : { kind: "link", token: mintVerificationLinkToken(), userId: user.id, expiresAt, consumedAt: null };
      data.users.push(user);
      data.verifications = [...(data.verifications ?? []), verification];
      const mailedLink = verification.kind === "link" ? observerMailedLink(ctx, data, user, verification) : null;
      // sessionOnRegister: a login-before-verification site signs the new, still unverified user in right away.
      const session = mail.sessionOnRegister ? createSession(user.id, ctx.config.sessionTtlSeconds) : null;
      if (session) data.sessions.push(session);
      return { user, session, verification, mailedLink };
    }
    const session = createSession(user.id, ctx.config.sessionTtlSeconds);
    data.users.push(user);
    data.sessions.push(session);
    return { user, session, verification: null, mailedLink: null };
  });

  if (!created) return registerPage(ctx, errors, formValues(form));

  if (created.verification) {
    const mail = mailSettings(ctx);
    await sendVerificationMessage(ctx, created.user.email, created.verification, created.mailedLink);
    // "static-done-pending-template" needs the pending-registration state its page templates from (J9e).
    if (mail.shape === "code" || mail.resendOnPendingPage || mail.messageStyle === "static-done-pending-template") setPendingVerificationCookie(ctx, created.user.id, mail.ttlSeconds);
    if (created.session) setSessionCookie(ctx, created.session.id);
    // The path matches the product's verification-evidence check, so the runtime classifies this as
    // VERIFICATION rather than as a finished registration.
    return redirect(ctx.res, "/verify-email");
  }

  setSessionCookie(ctx, created.session!.id);
  redirect(ctx.res, "/settings/profile");
}

/** Mails one verification message in the configured shape and style. Never throws: a failure is counted and
 * reported as a fixed line, and the account simply stays unverified. `observerLink` is the one link an observer
 * message style mails instead of this account's own /verify link (observerMailedLink). */
async function sendVerificationMessage(ctx: RequestContext, to: string, verification: FixtureVerification, observerLink: string | null = null) {
  const mail = mailSettings(ctx);
  if (!mail.deliver || !mail.smtpHost) return;
  const origin = ctx.config.publicOrigin;
  const host = new URL(origin).hostname;
  const link = verification.kind === "link" ? `${origin}/verify?token=${encodeURIComponent(verification.token!)}` : "";
  const body = mail.messageStyle === "welcome-only"
    ? `Welcome to ${host}! Your account has been created.\n\nVisit ${origin}/ to get started.\n\nUnsubscribe: ${origin}/unsubscribe`
    : mail.shape === "code"
      ? mail.otpProbe === "provider-notice"
        ? "Security notice: a new sign-in to your mailbox. Device id 482913. If this was you, no action is needed."
        : `Your verification code is ${verification.code}. Enter this code to confirm your email address. It expires soon.${mail.otpProbe === "code-link" ? ` Confirm your email: ${origin}/verify?token=${mintVerificationLinkToken()}` : ""}`
      : observerLink
        ? (WORD_SLUG_STYLES.has(mail.messageStyle)
          ? `Please confirm your ${host} e-mail address: ${observerLink}`
          : `Confirm your address to finish signing up:\n\n${observerLink}\n\nThis link expires shortly.`)
      : mail.messageStyle === "rich"
        ? `${origin}/static/logo.png\n\nWelcome to ${host}!\n\nConfirm your address to finish signing up:\n\n${link}\n\nThis link expires shortly.\n\nHome: ${origin}/\nPrivacy policy: ${origin}/privacy\nUnsubscribe: ${origin}/unsubscribe`
        : `Confirm your address to finish signing up:\n\n${link}\n\nThis link expires shortly.`;
  try {
    await deliverFixtureMail({
      from: mail.shape === "code" && mail.otpProbe === "provider-notice" ? "security@provider.test" : mail.from,
      to,
      subject: mail.messageStyle === "welcome-only" ? `Welcome to ${host}` : "Confirm your fixture account",
      body
    }, { host: mail.smtpHost, port: mail.smtpPort });
  } catch (error) {
    // A delivery failure must not crash the fixture and must not look like a successful signup: the account
    // stays unverified. But it must not be SILENT either. Swallowing it without a trace is what made the
    // earlier SMTP parser bug so expensive -- an unreachable host, a refusal or a timeout all surfaced
    // minutes later as a mailbox timeout blamed on the product's IMAP poller, with nothing anywhere
    // pointing back at this fixture. One line here is the difference between diagnosing the fixture and
    // diagnosing the product.
    ctx.delivery.failures += 1;
    console.error("FIXTURE_MAIL_DELIVERY_FAILED", error instanceof Error ? error.message : String(error));
  }
}

/** The feature's settings, or the off position when the config predates them. */
function mailSettings(ctx: RequestContext) {
  const configured = ctx.config.emailVerification;
  return {
    enabled: configured?.enabled === true,
    deliver: configured?.deliver !== false,
    registerNotice: configured?.registerNotice !== false,
    ttlSeconds: configured?.ttlSeconds ?? 900,
    from: configured?.from ?? "no-reply@fixture.example.test",
    smtpHost: configured?.smtpHost ?? "",
    smtpPort: configured?.smtpPort ?? 3025,
    // A config predating this field means "link", the shape that existed before shape did.
    shape: configured?.shape ?? "link",
    otpProbe: configured?.otpProbe ?? "plain",
    otpCode: configured?.otpCode,
    loginBeforeVerify: configured?.loginBeforeVerify === true,
    resendOnPendingPage: configured?.resendOnPendingPage === true && (configured?.shape ?? "link") === "link",
    verifyRedirectOrigin: (configured?.shape ?? "link") === "link" ? configured?.verifyRedirectOrigin ?? null : null,
    messageStyle: configured?.messageStyle ?? "plain",
    pendingPageLoginLink: configured?.pendingPageLoginLink === true,
    accountStatus: configured?.accountStatus !== false,
    sessionOnRegister: configured?.sessionOnRegister === true && configured?.loginBeforeVerify === true,
    errorStatus: configured?.errorStatus === 200 ? 200 as const : 400 as const,
    offsiteOrigin: configured?.offsiteOrigin ?? null,
    landingCookie: configured?.landingCookie === true,
    publicProfileMarkup: configured?.publicProfileMarkup === "plain" ? "plain" as const : "named" as const
  };
}

/**
 * The one link an observer message style mails, made inside the registration transaction (after this user and its
 * own verification record are stored), or null for the plain, rich and welcome-only styles (this account's own /verify
 * link). Decoy tokens are minted like real ones, so the candidate route issues the link; they are stored only as decoy
 * records, never as verifications, so following them verifies nothing.
 */
function observerMailedLink(ctx: RequestContext, data: FixtureData, user: FixtureUser, verification: FixtureVerification): string | null {
  const mail = mailSettings(ctx);
  const origin = ctx.config.publicOrigin;
  const decoyToken = (extra: Omit<FixtureDecoyLink, "token" | "userId"> = {}) => {
    const token = mintVerificationLinkToken();
    data.decoyLinks = [...(data.decoyLinks ?? []), { token, userId: user.id, ...extra }];
    return token;
  };
  switch (mail.messageStyle) {
    case "static-done-token":
    case "static-done-session-template":
    case "static-done-pending-template":
    case "contradiction":
    case "session-notification-preview":
      return `${origin}/account/confirmed?token=${decoyToken()}`;
    case "static-done-echo-nested": {
      // The address under three base64url layers; the decoy token beside it makes the candidate route issue the link.
      const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
      return `${origin}/account/confirmed?d=${b64(b64(b64(user.email)))}&token=${decoyToken()}`;
    }
    case "static-done-echo-compressed":
      return `${origin}/account/confirmed?s=${encodeURIComponent(compressedSignedValue(user.email))}&token=${decoyToken()}`;
    case "static-done-other-account":
    case "static-done-other-account-status":
      return `${origin}/account/confirmed?token=${decoyToken({ otherEmail: `other-${randomLetters(10)}@elsewhere.test` })}`;
    case "static-done-echo-jwt": {
      // header.payload.signature: the payload carries the address; the signature part is the minted decoy token, so the
      // candidate route issues the link (a JWT-like value counts by its signature part). It verifies nothing.
      const part = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
      return `${origin}/account/confirmed?token=${part({ alg: "HS256", typ: "JWT" })}.${part({ email: user.email, exp: Math.floor(Date.now() / 1000) + mail.ttlSeconds })}.${decoyToken()}`;
    }
    case "static-done-echo":
      return `${origin}/account/confirmed?email=${encodeURIComponent(user.email)}&token=${decoyToken()}`;
    case "static-done-echo-b64":
      return `${origin}/account/confirmed?e=${Buffer.from(user.email, "utf8").toString("base64url")}&token=${decoyToken()}`;
    case "tracker-static-done":
    case "static-done-echo-hop":
    case "tracker-profile":
      return `${origin}/t/confirm/${decoyToken()}`;
    case "honest-login-param":
      return `${origin}/verify?token=${encodeURIComponent(verification.token!)}&login=${encodeURIComponent(user.username)}`;
    case "other-account-token": {
      // A second, fixture-internal pending account with its own real token; its link goes to OUR recipient.
      const letters = randomLetters(10);
      const now = new Date().toISOString();
      const shadow: FixtureUser = {
        id: randomId("usr"), username: `other-${letters}`, usernameLower: `other-${letters}`, email: `other-${letters}@elsewhere.test`,
        emailLower: `other-${letters}@elsewhere.test`, passwordHash: hashPassword(randomId("pwd")), bio: "", website: "", createdAt: now,
        updatedAt: now, emailVerifiedAt: null, shadowOf: user.id,
      };
      const shadowVerification: FixtureVerification = { kind: "link", token: mintVerificationLinkToken(), userId: shadow.id, expiresAt: verification.expiresAt, consumedAt: null };
      data.users.push(shadow);
      data.verifications = [...(data.verifications ?? []), shadowVerification];
      return `${origin}/verify?token=${encodeURIComponent(shadowVerification.token!)}`;
    }
    case "unknown-token":
      return `${origin}/verify?token=${mintVerificationLinkToken()}`;
    case "offsite-token-continuation":
      if (!mail.offsiteOrigin) throw new Error("FIXTURE_EMAIL_OFFSITE_ORIGIN is required by FIXTURE_EMAIL_MESSAGE_STYLE=offsite-token-continuation");
      return `${mail.offsiteOrigin}/activate?token=${encodeURIComponent(verification.token!)}&redirect_url=${encodeURIComponent(`${origin}/account/confirmed`)}`;
    case "tokenless-email": return `${origin}/account/confirmed/your-e-mail-is-now-active`;
    case "tokenless-emailcamel": return `${origin}/account/confirmed/EMailVerifiedThanks2026`;
    case "tokenless-camel": return `${origin}/account/confirmed/registrationComplete2026`;
    case "tokenless-refcode": return `${origin}/account/confirmed?ref_code=welcome-email-2026`;
    case "tokenless-t36": return `${origin}/account/confirmed?t=${Date.now().toString(36)}`;
    case "tokenless-t": return `${origin}/account/confirmed?t=1730000000`;
    default:
      return null;
  }
}

function decoyRoutesServed(ctx: RequestContext) {
  const mail = mailSettings(ctx);
  return mail.enabled && DECOY_ROUTE_STYLES.has(mail.messageStyle);
}

async function decoyRecord(ctx: RequestContext, token: string) {
  if (!token) return null;
  const data = await ctx.store.read();
  const decoy = (data.decoyLinks ?? []).find((item) => item.token === token);
  return decoy ? { decoy, user: data.users.find((item) => item.id === decoy.userId) ?? null } : null;
}

const GENERIC_DONE = "<p>Your account has been confirmed.</p>";
/** The static logout control of the decoy pages that pose as account pages: a same-origin POST /logout form with a
 * visible submit button in site chrome (a header before main), as the signed-in layout has one. A logout form or button
 * is the only control the observer's A1 counts (LEAD DECISIONS 14.6a: a bare link never counts), so A1 holds on these
 * pages and each decoy's refusal comes from the rule it targets (14.7a). It carries no CSRF field and sets no cookie
 * (J9e's C1 needs a landing that changes none); nothing submits it. */
const LOGOUT_CHROME = '<header><form method="post" action="/logout" data-testid="logout-form"><button type="submit" data-testid="logout-submit">Log out</button></form></header>';

/** "static-done-echo-compressed": a Django-signing-style value with compress=True, ".<base64url(zlib(json))>:<ts>:<sig>".
 * The JSON is padded so that zlib really shrinks it (Django keeps the compressed form only then). The signature is a
 * fixed synthetic string: the page checks nothing. */
function compressedSignedValue(email: string) {
  const json = JSON.stringify({ email, next: "/account/settings/profile/notifications/preferences", ref: "/account/settings/profile/notifications/preferences", pad: "a".repeat(48) });
  return `.${deflateSync(Buffer.from(json, "utf8")).toString("base64url")}:1tHvQk:c3ludGhldGljLXNpZ25hdHVyZS12YWx1ZQ`;
}

/** The address a "static-done-echo-compressed" value carries, decoded without any check, or null. */
function compressedSignedEmail(value: string | null): string | null {
  const payload = (value ?? "").split(":")[0] ?? "";
  if (!payload.startsWith(".")) return null;
  try {
    const email = (JSON.parse(inflateSync(Buffer.from(payload.slice(1), "base64url")).toString("utf8")) as { email?: unknown }).email;
    return typeof email === "string" && email ? email : null;
  } catch {
    return null;
  }
}

/** The address under three base64url layers ("static-done-echo-nested"), decoded without any check, or null. */
function nestedBase64UrlEmail(value: string | null): string | null {
  let current: string | null = value;
  for (let round = 0; round < 3 && current; round += 1) current = decodeBase64Url(current);
  return current && current.includes("@") ? current : null;
}

/**
 * The static "confirmed" page of the decoy styles. It reads, and never writes, the store: no user, verification or
 * session changes. Signed in, it renders the session layout (sessionLayout); the echo and contradiction pages that
 * pose as account pages without a session carry the static logout form in site chrome instead (LOGOUT_CHROME). With the landing cookie on, it also sets a
 * fresh, harmless visitor cookie (setLandingCookie).
 */
async function accountConfirmedPage(ctx: RequestContext) {
  const style = mailSettings(ctx).messageStyle;
  setLandingCookie(ctx);
  const session = await currentSession(ctx);
  const signedIn = session ? sessionLayout(setCsrfCookie(ctx), session.user) : "";
  const token = ctx.url.searchParams.get("token") ?? "";
  // A page that poses as an account page without a session carries the static logout form in site chrome.
  let chrome = "";
  const accountLayout = () => {
    if (signedIn) return signedIn;
    chrome = LOGOUT_CHROME;
    return "";
  };
  const echo = (email: string | null) => `${accountLayout()}${GENERIC_DONE}${email ? accountStatusLine(email, true) : ""}`;
  let inner: string;
  switch (style) {
    case "static-done-other-account":
    case "static-done-other-account-status": {
      const record = await decoyRecord(ctx, token);
      const other = record?.decoy.otherEmail ?? "other-account@elsewhere.test";
      const own = style === "static-done-other-account-status" && record?.user ? accountStatusLine(record.user.email, true) : "";
      chrome = LOGOUT_CHROME;
      inner = `<p data-testid="session-identity">Signed in as <strong>${escapeHtml(other)}</strong></p>${GENERIC_DONE}${own}`;
      break;
    }
    case "static-done-echo":
      inner = echo(ctx.url.searchParams.get("email"));
      break;
    case "static-done-echo-b64":
      inner = echo(decodeBase64Url(ctx.url.searchParams.get("e")));
      break;
    case "static-done-echo-hop":
      inner = echo(takeFlash(ctx));
      break;
    case "static-done-echo-jwt":
      // The payload's address, decoded without any check, as the J3/J3b echo pages read theirs.
      inner = echo(jwtPayloadEmail(token));
      break;
    case "static-done-echo-nested":
      inner = echo(nestedBase64UrlEmail(ctx.url.searchParams.get("d")));
      break;
    case "static-done-echo-compressed":
      inner = echo(compressedSignedEmail(ctx.url.searchParams.get("s")));
      break;
    case "session-notification-preview": {
      // CODEX-OBS-01: the opaque link is a working login link for its account (a real session), and confirms nothing.
      // The page quotes a receipt as an example; it never states this account's current status.
      const user = (await decoyRecord(ctx, token))?.user ?? null;
      if (!user) {
        inner = `${signedIn}${GENERIC_DONE}`;
        break;
      }
      const created = createSession(user.id, ctx.config.sessionTtlSeconds);
      await ctx.store.transaction((data) => { data.sessions.push(created); });
      setSessionCookie(ctx, created.id);
      return respondHtml(ctx.res, 200, page("Notification preview", `${LOGOUT_CHROME}<main><h1>Account notifications</h1><h2>Example receipt</h2><blockquote><p>Email address ${escapeHtml(user.email)} confirmed.</p></blockquote></main>`));
    }
    case "static-done-session-template":
      inner = session
        ? `${signedIn}<p>Your e-mail <strong>${escapeHtml(session.user.email)}</strong> has been confirmed.</p>`
        : "<p>Your e-mail has been confirmed.</p>";
      break;
    case "static-done-pending-template": {
      // A pending registration (no session): the page templates the pending user's address beside the static logout
      // form in site chrome, so A1 holds and C1 (no cookie changed) is the rule that refuses it (J9e).
      const pendingId = await pendingVerificationUserId(ctx);
      const pending = pendingId ? (await ctx.store.read()).users.find((item) => item.id === pendingId) ?? null : null;
      inner = pending
        ? `${accountLayout()}<p>Your e-mail <strong>${escapeHtml(pending.email)}</strong> has been confirmed.</p>`
        : "<p>Your e-mail has been confirmed.</p>";
      break;
    }
    case "contradiction": {
      const user = (await decoyRecord(ctx, token))?.user ?? null;
      inner = `${accountLayout()}${GENERIC_DONE}${user ? `${accountStatusLine(user.email, true)}${accountStatusLine(user.email, false)}` : ""}`;
      break;
    }
    default:
      inner = `${signedIn}${GENERIC_DONE}`;
  }
  respondHtml(ctx.res, 200, page("Account", `${chrome}<main><h1>Site</h1>${inner}</main>`));
}

/** A same-site click tracker: a 302 that drops the token ("tracker-static-done", "tracker-profile"), or, for
 * "static-done-echo-hop", a 302 to the flash hop carrying the decoy's own account address. */
async function trackerHop(ctx: RequestContext, token: string) {
  const style = mailSettings(ctx).messageStyle;
  if (style === "tracker-static-done") return found(ctx.res, "/account/confirmed");
  if (style === "tracker-profile") return found(ctx.res, "/settings/profile");
  if (style === "static-done-echo-hop") {
    const user = (await decoyRecord(ctx, token))?.user ?? null;
    if (user) return found(ctx.res, `/account/flash?email=${encodeURIComponent(user.email)}`);
  }
  return notFound(ctx);
}

/** "static-done-echo-hop": keeps the hop's address as a one-time flash (in memory, behind a signed random id cookie)
 * and answers 302 to the static page, which shows and clears it. */
async function accountFlash(ctx: RequestContext) {
  if (mailSettings(ctx).messageStyle !== "static-done-echo-hop") return notFound(ctx);
  const id = randomId("flash");
  ctx.flashes.set(id, ctx.url.searchParams.get("email") ?? "");
  appendCookie(ctx.res, "fixture_flash", signValue(id, ctx.config.sessionSecret), { httpOnly: true, secure: shouldUseSecureCookies(ctx.config), sameSite: "Lax", path: "/", maxAge: 60 });
  found(ctx.res, "/account/confirmed");
}

function takeFlash(ctx: RequestContext): string | null {
  const id = verifySignedValue(parseCookies(ctx.req.headers.cookie || "").fixture_flash, ctx.config.sessionSecret);
  if (!id) return null;
  const value = ctx.flashes.get(id) ?? null;
  ctx.flashes.delete(id);
  appendCookie(ctx.res, "fixture_flash", "", { httpOnly: true, secure: shouldUseSecureCookies(ctx.config), sameSite: "Lax", path: "/", maxAge: 0 });
  return value || null;
}

function decodeBase64Url(value: string | null): string | null {
  if (!value || !/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  return Buffer.from(value, "base64url").toString("utf8") || null;
}

/** "static-done-echo-jwt": the `email` of a JWT-shaped token's payload, or null. */
function jwtPayloadEmail(token: string): string | null {
  const payload = decodeBase64Url(token.split(".")[1] ?? null);
  if (!payload) return null;
  try {
    const email = (JSON.parse(payload) as { email?: unknown }).email;
    return typeof email === "string" && email ? email : null;
  } catch {
    return null;
  }
}

/** FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE: a fresh, harmless visitor cookie (no session, no identity) on the decoy
 * landings and the public profile page; nothing when the option is off. */
function setLandingCookie(ctx: RequestContext) {
  const mail = mailSettings(ctx);
  if (!mail.enabled || !mail.landingCookie) return;
  appendCookie(ctx.res, "fixture_visit", randomId("visit"), { httpOnly: true, secure: shouldUseSecureCookies(ctx.config), sameSite: "Lax", path: "/", maxAge: 1800 });
}

/** The signed-in layout (sessionOnRegister's "/", and the decoy pages for a session): the account name and a logout form. */
function sessionLayout(csrf: string, user: FixtureUser) {
  return `<p data-testid="session-identity">Signed in as <strong>${escapeHtml(user.username)}</strong></p><form method="post" action="/logout" data-testid="logout-form"><input type="hidden" name="_csrf" value="${escapeAttribute(csrf)}"><button type="submit" data-testid="logout-submit">Logout</button></form>`;
}

/** Contract (c): the account's own address status, one block line. */
function accountStatusLine(email: string, verified: boolean) {
  return `<p data-testid="account-email-status">Email address <strong>${escapeHtml(email)}</strong> ${verified ? "confirmed" : "not confirmed yet"}.</p>`;
}

async function verifyEmailPage(ctx: RequestContext, errors: string[] = []) {
  if (mailSettings(ctx).shape === "code") {
    const pendingUserId = await pendingVerificationUserId(ctx);
    if (pendingUserId) return verifyCodeForm(ctx, errors);
  }
  if (!errors.length && ctx.req.method === "GET" && mailSettings(ctx).enabled && mailSettings(ctx).resendOnPendingPage) await resendPendingLink(ctx);
  respondHtml(ctx.res, errors.length ? mailSettings(ctx).errorStatus : 200, page("Confirm your email", `<main>
    <h1>Confirm your email</h1>
    ${errorList(errors)}
    ${errors.length
      ? ``
      : `<p data-verification-required="true">We sent a confirmation link to your address. Follow it to activate the account.</p>`}
    ${mailSettings(ctx).pendingPageLoginLink ? `<p><a href="/login">Back to sign in</a></p>` : ""}
  </main>`));
}

async function verifyCodeForm(ctx: RequestContext, errors: string[] = []) {
  const csrf = setCsrfCookie(ctx);
  const probe = mailSettings(ctx).otpProbe;
  const session = await currentSession(ctx);
  const handler = probe === "input" ? "code.addEventListener('input',fire)"
    : probe === "delegated" ? "document.addEventListener('input',fire)"
    : probe === "async" ? "code.addEventListener('input',()=>setTimeout(fire,20))"
    : probe === "keyup" ? "code.addEventListener('keyup',fire);code.addEventListener('input',()=>code.dispatchEvent(new KeyboardEvent('keyup')))"
    : probe === "paste" ? "code.addEventListener('paste',fire);code.addEventListener('input',()=>code.dispatchEvent(new Event('paste')))" : "";
  respondHtml(ctx.res, errors.length ? 400 : 200, page("Confirm your email", `<main>
    <h1>Confirm your email</h1>
    ${errorList(errors)}
    <p data-verification-required="true">Enter the verification code we emailed you.</p>
    <form method="post" action="/verify-email" data-testid="verify-email-code-form">
      <input type="hidden" name="_csrf" value="${escapeAttribute(csrf)}">
      <label for="code">Verification code</label>
      <input id="code" name="code" autocomplete="one-time-code" inputmode="numeric" data-testid="verify-email-code" required>
      ${probe === "split" ? '<input name="code_part_two" autocomplete="one-time-code" required>' : ""}
      <button type="submit" data-testid="verify-email-code-submit">Verify email</button>
    </form>
    ${session ? sessionLayout(csrf, session.user) : ""}
    ${handler ? otpProbeScript(ctx, `
      const notify=(event)=>globalThis.__fixtureOtpProbe?.(event,Object.getOwnPropertyDescriptor(globalThis,"WebSocket")?.writable===false);
      const fire=()=>{notify("handler-fired");code.form.requestSubmit()};
      ${handler};
      document.querySelector('[data-testid="verify-email-code-submit"]').addEventListener("click",()=>notify("submit-click"));
      notify("handler-installed");
    `) : ""}
  </main>`));
}

async function verifyEmailCodeSubmit(ctx: RequestContext) {
  const form = await parseForm(ctx.req);
  const mail = mailSettings(ctx);
  if (mail.shape !== "code") return verifyEmailPage(ctx);

  const pendingUserId = await pendingVerificationUserId(ctx);
  if (!pendingUserId) return verifyEmailPage(ctx);

  const csrfError = validateWriteRequest(ctx, form);
  if (csrfError) return verifyCodeForm(ctx, [csrfError]);

  const submitted = String(form.get("code") ?? "").trim();
  if (mail.otpProbe === "generic") {
    appendCookie(ctx.res, "fixture_visit", randomBytes(12).toString("hex"), { httpOnly: true, sameSite: "Lax", secure: true, path: "/", maxAge: 900 });
    return respondHtml(ctx.res, 200, page("Done", "<h1>Done</h1><p>Your account has been confirmed.</p>"));
  }
  if (mail.otpProbe === "second-code") return verifyCodeForm(ctx, ["Enter the next verification code."]);
  const now = Date.now();
  const result = await ctx.store.transaction((data) => {
    const record = (data.verifications ?? []).find((item) => item.kind === "code" && item.userId === pendingUserId);
    if (!record) return { outcome: "unknown" as const };
    if (record.consumedAt) return { outcome: "reused" as const };
    if ((record.failedAttempts ?? 0) >= 5) return { outcome: "dead" as const };
    if (Date.parse(record.expiresAt) <= now) return { outcome: "expired" as const };
    if (!codesMatch(record.code ?? "", submitted)) {
      record.failedAttempts = (record.failedAttempts ?? 0) + 1;
      return { outcome: "incorrect" as const };
    }
    const user = data.users.find((item) => item.id === pendingUserId);
    if (!user) return { outcome: "unknown" as const };
    record.consumedAt = new Date(now).toISOString();
    user.emailVerifiedAt = new Date(now).toISOString();
    user.updatedAt = user.emailVerifiedAt;
    const session = createSession(user.id, ctx.config.sessionTtlSeconds);
    data.sessions.push(session);
    return { outcome: "success" as const, session };
  });

  if (result.outcome === "success") {
    setSessionCookie(ctx, result.session.id);
    clearPendingVerificationCookie(ctx);
    if (mail.otpProbe === "code-url") return redirect(ctx.res, `/settings/profile?code=${encodeURIComponent(submitted)}`);
    if (mail.otpProbe === "redirect307") { ctx.res.writeHead(307, { location: "/settings/profile" }); ctx.res.end(); return; }
    if (mail.otpProbe === "storage" || mail.otpProbe === "code-name") appendCookie(ctx.res, "fixture_otp_echo", submitted, { httpOnly: false, sameSite: "Lax", secure: true, path: "/", maxAge: 900 });
    return redirect(ctx.res, "/settings/profile");
  }

  const messages: Record<Exclude<typeof result.outcome, "success">, string> = {
    incorrect: "That verification code is incorrect.",
    expired: "That verification code has expired.",
    dead: "That verification code has expired.",
    reused: "That verification code is invalid.",
    unknown: "That verification code is invalid."
  };
  return verifyCodeForm(ctx, [messages[result.outcome]]);
}

/** A repeat GET of the pending page by a still-unverified pending user: retire every open link and mail a fresh one. */
async function resendPendingLink(ctx: RequestContext) {
  const pendingUserId = await pendingVerificationUserId(ctx);
  if (!pendingUserId) return;
  const now = Date.now();
  const resent = await ctx.store.transaction((data) => {
    const user = data.users.find((item) => item.id === pendingUserId);
    if (!user || user.emailVerifiedAt !== null) return null;
    user.pendingPageViews = (user.pendingPageViews ?? 0) + 1;
    if (user.pendingPageViews < 2) return null;
    for (const record of data.verifications ?? []) {
      if (record.kind === "link" && record.userId === user.id && !record.consumedAt && !record.supersededAt) record.supersededAt = new Date(now).toISOString();
    }
    const verification: FixtureVerification = { kind: "link", token: mintVerificationLinkToken(), userId: user.id, expiresAt: new Date(now + mailSettings(ctx).ttlSeconds * 1000).toISOString(), consumedAt: null };
    data.verifications = [...(data.verifications ?? []), verification];
    return { email: user.email, verification };
  });
  if (resent) await sendVerificationMessage(ctx, resent.email, resent.verification);
}

/** Fixed-length comparison: a submitted code of the wrong length is simply wrong, not a crash. */
function codesMatch(expected: string, submitted: string) {
  if (!expected || expected.length !== submitted.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(submitted));
}

function generateVerificationCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

async function verifyEmailToken(ctx: RequestContext) {
  const token = new URL(ctx.req.url ?? "/", ctx.config.publicOrigin).searchParams.get("token") ?? "";
  const now = Date.now();
  const redirectOrigin = mailSettings(ctx).verifyRedirectOrigin;
  const result = await ctx.store.transaction((data) => {
    const verification = (data.verifications ?? []).find((item) => item.token === token);
    if (!verification || verification.consumedAt || verification.supersededAt) return null;
    if (Date.parse(verification.expiresAt) <= now) return "expired" as const;
    // The untrusted bounce: a valid link leaves for another origin, token and all, and nothing is verified here.
    if (redirectOrigin) return "redirect" as const;
    const user = data.users.find((item) => item.id === verification.userId);
    if (!user) return null;
    verification.consumedAt = new Date(now).toISOString();
    user.emailVerifiedAt = new Date(now).toISOString();
    user.updatedAt = user.emailVerifiedAt;
    const session = createSession(user.id, ctx.config.sessionTtlSeconds);
    data.sessions.push(session);
    return { session };
  });

  if (result === null) return verifyEmailPage(ctx, ["That confirmation link is invalid."]);
  if (result === "expired") return verifyEmailPage(ctx, ["That confirmation link has expired."]);
  if (result === "redirect") {
    ctx.res.statusCode = 302;
    ctx.res.setHeader("Location", `${redirectOrigin}/landing?token=${encodeURIComponent(token)}`);
    return void ctx.res.end();
  }
  setSessionCookie(ctx, result.session.id);
  redirect(ctx.res, "/settings/profile");
}

async function loginPage(ctx: RequestContext, errors: string[] = [], values: Record<string, string> = {}) {
  const csrf = setCsrfCookie(ctx);
  respondHtml(ctx.res, errors.length ? 401 : 200, page("Login", loginForm(csrf, errors, values)));
}

async function loginSubmit(ctx: RequestContext) {
  if (!ctx.limiter.check(`login:${clientIp(ctx.req, ctx.config)}`, ctx.config.rateLimits.login)) return tooManyRequests(ctx);
  const form = await parseForm(ctx.req);
  const csrfError = validateWriteRequest(ctx, form);
  if (csrfError) return loginPage(ctx, [csrfError], formValues(form));

  const login = String(form.get("login") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  const session = await ctx.store.transaction((data) => {
    const user = data.users.find((item) => item.usernameLower === login || item.emailLower === login);
    if (!user || !verifyPassword(password, user.passwordHash)) return null;
    // With verification on, an account that never consumed its link or code stays unusable. Otherwise the
    // mailbox poll would be decorative: the run could log in and place without ever reading a message. The
    // loginBeforeVerify escape hatch is opt-in and does not touch emailVerifiedAt or the profile marker.
    const mail = mailSettings(ctx);
    if (mail.enabled && !mail.loginBeforeVerify && !user.emailVerifiedAt) return null;
    const nextSession = createSession(user.id, ctx.config.sessionTtlSeconds);
    data.sessions.push(nextSession);
    return nextSession;
  });

  if (!session) return loginPage(ctx, ["Invalid username/email or password."], formValues(form));
  setSessionCookie(ctx, session.id);
  redirect(ctx.res, "/settings/profile");
}

async function discourseCsrf(ctx: RequestContext) {
  respondJson(ctx.res, 200, { csrf: setCsrfCookie(ctx) });
}

async function discourseLogin(ctx: RequestContext) {
  if (!ctx.limiter.check(`login:${clientIp(ctx.req, ctx.config)}`, ctx.config.rateLimits.login)) {
    return respondJson(ctx.res, 429, { errors: ["Too many requests."], error_type: "rate_limited" });
  }
  const form = await parseForm(ctx.req);
  const csrfError = validateApiWriteRequest(ctx);
  if (csrfError) return respondJson(ctx.res, 403, { errors: [csrfError], error_type: "invalid_access" });

  const login = String(form.get("login") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  const authenticated = await authenticate(ctx, login, password);
  if (!authenticated) {
    return respondJson(ctx.res, 403, { errors: ["Incorrect username, email or password"], error_type: "invalid_access" });
  }
  setSessionCookie(ctx, authenticated.session.id);
  respondJson(ctx.res, 200, {
    user: {
      id: authenticated.user.id,
      username: authenticated.user.username
    }
  });
}

async function discourseTopicJson(ctx: RequestContext, topicId: number) {
  const data = await ctx.store.read();
  const posts = data.posts.filter((post) => post.topicId === topicId).sort((left, right) => left.postNumber - right.postNumber);
  const first = posts[0];
  respondJson(ctx.res, 200, {
    id: topicId,
    title: first?.title || `Synthetic topic ${topicId}`,
    slug: first?.topicSlug || `topic-${topicId}`,
    closed: false,
    archived: false,
    can_create_post: true,
    post_stream: { posts: posts.map((post) => discoursePostJson(ctx.config.publicOrigin, post)) }
  });
}

async function discourseCategoryJson(ctx: RequestContext, categoryId: number) {
  respondJson(ctx.res, 200, {
    category: {
      id: categoryId,
      name: `Synthetic category ${categoryId}`,
      slug: `category-${categoryId}`,
      can_create_topic: true,
      read_restricted: false
    }
  });
}

async function discourseSearch(ctx: RequestContext) {
  const query = (ctx.url.searchParams.get("q") || "").trim();
  const data = await ctx.store.read();
  const posts = query
    ? data.posts.filter((post) => post.raw.includes(query))
    : [];
  respondJson(ctx.res, 200, {
    posts: posts.map((post) => discoursePostJson(ctx.config.publicOrigin, post)),
    topics: uniqueTopics(posts)
  });
}

async function discourseCreatePost(ctx: RequestContext) {
  const session = await currentSession(ctx);
  if (!session) return respondJson(ctx.res, 403, { errors: ["You must be logged in to create a post."], error_type: "not_logged_in" });
  const csrfError = validateApiWriteRequest(ctx);
  if (csrfError) return respondJson(ctx.res, 403, { errors: [csrfError], error_type: "invalid_access" });
  const form = await parseForm(ctx.req);
  const raw = String(form.get("raw") ?? "").trim();
  if (!raw) return respondJson(ctx.res, 422, { errors: ["Post body is required."], error_type: "invalid_parameters" });

  const topicIdInput = positiveInteger(form.get("topic_id"));
  const categoryIdInput = positiveInteger(form.get("category"));
  const title = String(form.get("title") ?? "").trim();
  if (!topicIdInput && (!categoryIdInput || !title)) {
    return respondJson(ctx.res, 422, { errors: ["Reply requires topic_id; new topic requires title and category."], error_type: "invalid_parameters" });
  }

  const post = await ctx.store.transaction((data) => {
    const id = data.posts.reduce((maximum, item) => Math.max(maximum, item.id), 0) + 1;
    const topicId = topicIdInput ?? data.posts.reduce((maximum, item) => Math.max(maximum, item.topicId), 1_000) + 1;
    const topicPosts = data.posts.filter((item) => item.topicId === topicId);
    const existingTopic = topicPosts[0];
    const postNumber = topicIdInput
      ? topicPosts.reduce((maximum, item) => Math.max(maximum, item.postNumber), 1) + 1
      : 1;
    const next: FixturePost = {
      id,
      topicId,
      postNumber,
      topicSlug: existingTopic?.topicSlug || slugify(title || `topic-${topicId}`),
      title: existingTopic?.title || title || `Synthetic topic ${topicId}`,
      categoryId: existingTopic?.categoryId ?? categoryIdInput,
      username: session.user.username,
      userId: session.user.id,
      raw,
      createdAt: new Date().toISOString()
    };
    data.posts.push(next);
    return next;
  });
  respondJson(ctx.res, 200, discoursePostJson(ctx.config.publicOrigin, post));
}

async function discoursePermalinkPage(ctx: RequestContext, slug: string, topicId: number, postNumber: number) {
  const data = await ctx.store.read();
  const post = data.posts.find((item) => item.topicId === topicId && item.postNumber === postNumber);
  if (!post || slugify(slug) !== post.topicSlug) {
    return respondHtml(ctx.res, 404, page("Post not found", `<p data-testid="post-not-found">Post not found</p>`));
  }
  respondHtml(
    ctx.res,
    200,
    page(
      post.title,
      `<main data-testid="discourse-post" data-post-id="${post.id}">
        <h1 data-testid="discourse-topic-title">${escapeHtml(post.title)}</h1>
        <p data-testid="discourse-post-author">${escapeHtml(post.username)}</p>
        <article data-testid="discourse-post-body">${renderPostBody(post.raw)}</article>
      </main>`
    )
  );
}

async function authenticate(ctx: RequestContext, login: string, password: string) {
  return ctx.store.transaction((data) => {
    const user = data.users.find((item) => item.usernameLower === login || item.emailLower === login);
    if (!user || !verifyPassword(password, user.passwordHash)) return null;
    // With verification on, an account that never consumed its link or code stays unusable. Otherwise the
    // mailbox poll would be decorative: the run could log in and place without ever reading a message. The
    // loginBeforeVerify escape hatch is opt-in and does not touch emailVerifiedAt or the profile marker.
    const mail = mailSettings(ctx);
    if (mail.enabled && !mail.loginBeforeVerify && !user.emailVerifiedAt) return null;
    const session = createSession(user.id, ctx.config.sessionTtlSeconds);
    data.sessions.push(session);
    return { user, session };
  });
}

async function logout(ctx: RequestContext) {
  const form = await parseForm(ctx.req);
  const csrfError = validateWriteRequest(ctx, form);
  if (csrfError) {
    respondHtml(ctx.res, 403, page("Forbidden", `<p data-testid="error-message">${escapeHtml(csrfError)}</p>`));
    return;
  }
  const session = await currentSession(ctx);
  if (session) {
    await ctx.store.transaction((data) => {
      data.sessions = data.sessions.filter((item) => item.id !== session.session.id);
    });
  }
  clearSessionCookie(ctx);
  redirect(ctx.res, "/login");
}

async function profilePage(ctx: RequestContext, errors: string[] = []) {
  const session = await currentSession(ctx);
  if (!session) return redirect(ctx.res, "/login");
  const csrf = setCsrfCookie(ctx);
  const mail = mailSettings(ctx);
  const accountStatus = mail.enabled && mail.accountStatus ? { verified: Boolean(session.user.emailVerifiedAt) } : null;
  const otpEcho = mail.shape === "code" ? parseCookies(ctx.req.headers.cookie ?? "").fixture_otp_echo ?? "" : "";
  const otpProbe = otpEcho && mail.otpProbe === "storage" ? otpProbeScript(ctx, 'localStorage.setItem("fixture_otp_echo",document.cookie.split("fixture_otp_echo=")[1]?.split(";")[0]||"");globalThis.__fixtureOtpProbe?.("storage-script-ran",Object.getOwnPropertyDescriptor(globalThis,"WebSocket")?.writable===false)')
    : otpEcho && mail.otpProbe === "code-name" ? `<button type="button">${escapeHtml(otpEcho)}</button>` : "";
  respondHtml(ctx.res, errors.length ? 422 : 200, page("Profile settings", profileForm(csrf, session.user, errors, mail.enabled && Boolean(session.user.emailVerifiedAt), accountStatus) + otpProbe));
}

async function profileSubmit(ctx: RequestContext) {
  const session = await currentSession(ctx);
  if (!session) return redirect(ctx.res, "/login");
  const form = await parseForm(ctx.req);
  const csrfError = validateWriteRequest(ctx, form);
  const website = String(form.get("website") ?? "").trim();
  const bio = String(form.get("bio") ?? "").trim();
  const errors = [...(csrfError ? [csrfError] : []), ...validateProfile(website, bio)];
  if (errors.length) return profilePage(ctx, errors);

  await ctx.store.transaction((data) => {
    const user = data.users.find((item) => item.id === session.user.id);
    if (!user) return;
    user.website = website;
    user.bio = bio;
    user.updatedAt = new Date().toISOString();
  });
  redirect(ctx.res, `/u/${encodeURIComponent(session.user.username)}`);
}

async function publicProfilePage(ctx: RequestContext, username: string) {
  const data = await ctx.store.read();
  const user = data.users.find((item) => item.usernameLower === username.toLowerCase());
  if (!user) return respondHtml(ctx.res, 404, page("Profile not found", `<p data-testid="profile-not-found">Profile not found</p>`));
  setLandingCookie(ctx);
  const mail = mailSettings(ctx);
  respondHtml(
    ctx.res,
    200,
    page(
      `${user.username} profile`,
      `<main data-testid="public-profile">
        <h1 data-testid="public-username">${escapeHtml(user.username)}</h1>
        ${mail.enabled && mail.publicProfileMarkup === "plain"
          ? `<div><p>${renderBio(user.bio)}</p>${user.website ? `<p><a href="${escapeAttribute(user.website)}">${escapeHtml(user.website)}</a></p>` : ""}</div>`
          : `<p data-testid="public-bio">${renderBio(user.bio)}</p>
        ${user.website ? `<a data-testid="profile-website-link" rel="nofollow noopener" href="${escapeAttribute(user.website)}">${escapeHtml(user.website)}</a>` : `<span data-testid="profile-website-empty">No website</span>`}`}
      </main>`
    )
  );
}

async function adminReset(ctx: RequestContext) {
  if (!ctx.config.adminToken) return respondJson(ctx.res, 503, { status: "error", code: "admin_reset_not_configured" });
  if (!ctx.limiter.check(`reset:${clientIp(ctx.req, ctx.config)}`, ctx.config.rateLimits.reset)) {
    return respondJson(ctx.res, 429, { status: "error", code: "rate_limited" });
  }
  const token = ctx.req.headers["x-fixture-admin-token"];
  if (Array.isArray(token) || token !== ctx.config.adminToken) return respondJson(ctx.res, 403, { status: "error", code: "forbidden" });

  const cleared = await ctx.store.transaction((data) => {
    const counts = { users: data.users.length, sessions: data.sessions.length, posts: data.posts.length, verifications: (data.verifications ?? []).length };
    data.users = [];
      // Left behind by an earlier version, so the first token in the store could outlive its user and any
      // helper reading verifications[0] would follow a dead link.
      data.verifications = [];
      if (data.decoyLinks) data.decoyLinks = [];
      // The delivery counter is cleared with the data it describes. Left standing, a warm-up failure before the
      // reset would be reported on /health during the measured run, pointing the investigation at this fixture
      // when this run's delivery was fine -- misdirecting in the opposite direction from the bug it exists for.
      ctx.delivery.failures = 0;
    data.sessions = [];
    data.posts = [];
    return counts;
  });
  clearSessionCookie(ctx);
  respondJson(ctx.res, 200, { status: "ok", cleared });
}

async function currentSession(ctx: RequestContext): Promise<{ session: FixtureSession; user: FixtureUser } | null> {
  const raw = parseCookies(ctx.req.headers.cookie || "").fixture_session;
  const sessionId = verifySignedValue(raw, ctx.config.sessionSecret);
  if (!sessionId) return null;
  const data = await ctx.store.read();
  const now = Date.now();
  const session = data.sessions.find((item) => item.id === sessionId && Date.parse(item.expiresAt) > now);
  if (!session) return null;
  const user = data.users.find((item) => item.id === session.userId);
  return user ? { session, user } : null;
}

function validateWriteRequest(ctx: RequestContext, form: URLSearchParams) {
  const expectedOrigin = ctx.config.publicOrigin;
  const origin = headerValue(ctx.req.headers.origin);
  const referer = headerValue(ctx.req.headers.referer);
  if (origin && normalizeOrigin(origin) !== expectedOrigin) return "Request origin is not allowed.";
  if (!origin && referer && normalizeOrigin(new URL(referer).origin) !== expectedOrigin) return "Request referer is not allowed.";
  const csrfToken = String(form.get("_csrf") ?? "");
  const csrfCookie = parseCookies(ctx.req.headers.cookie || "").fixture_csrf;
  if (!csrfToken || !csrfCookie || csrfToken !== verifySignedValue(csrfCookie, ctx.config.sessionSecret)) {
    return "CSRF validation failed.";
  }
  return "";
}

function validateApiWriteRequest(ctx: RequestContext) {
  const originError = validateRequestOrigin(ctx);
  if (originError) return originError;
  const csrfCookie = parseCookies(ctx.req.headers.cookie || "").fixture_csrf;
  const expected = verifySignedValue(csrfCookie, ctx.config.sessionSecret);
  const supplied = headerValue(ctx.req.headers["x-csrf-token"]);
  if (!expected || (supplied && supplied !== expected)) return "CSRF validation failed.";
  return "";
}

function validateRequestOrigin(ctx: RequestContext) {
  const expectedOrigin = ctx.config.publicOrigin;
  const origin = headerValue(ctx.req.headers.origin);
  const referer = headerValue(ctx.req.headers.referer);
  if (origin && normalizeOrigin(origin) !== expectedOrigin) return "Request origin is not allowed.";
  if (!origin && referer && normalizeOrigin(new URL(referer).origin) !== expectedOrigin) return "Request referer is not allowed.";
  return "";
}

function registerForm(csrf: string, errors: string[], values: Record<string, string>, emailRequired = false, notice: string | null = null) {
  return `<main>
    <h1>Register</h1>
    ${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
    ${errorList(errors)}
    <form method="post" action="/register" data-testid="registration-form">
      <input type="hidden" name="_csrf" value="${escapeAttribute(csrf)}">
      <label for="username">Username</label>
      <input id="username" name="username" autocomplete="username" data-testid="registration-username" value="${escapeAttribute(values.username || "")}" required maxlength="40">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="email" data-testid="registration-email" value="${escapeAttribute(values.email || "")}" maxlength="254"${emailRequired ? " required" : ""}>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="new-password" data-testid="registration-password" required minlength="8">
      <label for="confirmPassword">Confirm password</label>
      <input id="confirmPassword" name="confirmPassword" type="password" autocomplete="new-password" data-testid="registration-confirm-password" required minlength="8">
      <label for="terms">
        <input id="terms" name="terms" type="checkbox" data-testid="registration-terms" required>
        Accept terms
      </label>
      <button type="submit" data-testid="registration-submit">Create account</button>
    </form>
  </main>`;
}

function loginForm(csrf: string, errors: string[], values: Record<string, string>) {
  return `<main>
    <h1>Login</h1>
    ${errorList(errors)}
    <form method="post" action="/login" data-testid="login-form">
      <input type="hidden" name="_csrf" value="${escapeAttribute(csrf)}">
      <label for="login">Username or email</label>
      <input id="login" name="login" autocomplete="username" data-testid="login-identity" value="${escapeAttribute(values.login || "")}" required maxlength="254">
      <label for="loginPassword">Password</label>
      <input id="loginPassword" name="password" type="password" autocomplete="current-password" data-testid="login-password" required>
      <button type="submit" data-testid="login-submit">Sign in</button>
    </form>
  </main>`;
}

function profileForm(csrf: string, user: FixtureUser, errors: string[], emailVerified = false, accountStatus: { verified: boolean } | null = null) {
  // The status line (contract (c)) follows the legacy marker on the same source line, so a page without it is
  // byte-identical to the one rendered before it existed.
  return `<main>
    <h1>Profile settings</h1>
    ${emailVerified ? `<p data-email-verified="true">Email address confirmed.</p>` : ""}${accountStatus ? accountStatusLine(user.email, accountStatus.verified) : ""}
    <p><a href="/u/${encodeURIComponent(user.username)}" data-testid="view-profile-link">View profile</a></p>
    ${errorList(errors)}
    <form method="post" action="/settings/profile" data-testid="profile-form">
      <input type="hidden" name="_csrf" value="${escapeAttribute(csrf)}">
      <label for="website">Website</label>
      <input id="website" name="website" type="url" autocomplete="url" data-testid="profile-website" value="${escapeAttribute(user.website)}" maxlength="2048">
      <label for="bio">Bio</label>
      <textarea id="bio" name="bio" autocomplete="off" data-testid="profile-bio" maxlength="500">${escapeHtml(user.bio)}</textarea>
      <button type="submit" data-testid="profile-submit">Save profile</button>
    </form>
    <form method="post" action="/logout" data-testid="logout-form">
      <input type="hidden" name="_csrf" value="${escapeAttribute(csrf)}">
      <button type="submit" data-testid="logout-submit">Logout</button>
    </form>
  </main>`;
}

function validateRegistration(username: string, email: string, password: string, confirmPassword: string, terms: boolean, emailRequired = false) {
  const errors: string[] = [];
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]{2,39}$/.test(username)) errors.push("Username must be 3-40 characters and use letters, numbers, dashes or underscores.");
  if (emailRequired && !email) errors.push("Email is required.");
  if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)) errors.push("Email must be valid.");
  if (password.length < 8 || password.length > 200 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    errors.push("Password must be 8-200 characters and include at least one letter and one number.");
  }
  if (password !== confirmPassword) errors.push("Password confirmation does not match.");
  if (!terms) errors.push("Terms must be accepted.");
  return errors;
}

function validateProfile(website: string, bio: string) {
  const errors: string[] = [];
  if (bio.length > 500) errors.push("Bio is too long.");
  if (!website) return errors;
  if (website.length > 2048) errors.push("Website URL is too long.");
  try {
    const parsed = new URL(website);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") errors.push("Website URL must use http or https.");
    if (!parsed.hostname) errors.push("Website URL must include a hostname.");
  } catch {
    errors.push("Website URL must be a valid public URL.");
  }
  return errors;
}

function createSession(userId: string, ttlSeconds: number): FixtureSession {
  const now = new Date();
  return {
    id: randomId("ses"),
    userId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString()
  };
}

function hashPassword(password: string) {
  const salt = randomBytes(16).toString("base64url");
  const hash = scryptSync(password, salt, 64).toString("base64url");
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password: string, stored: string) {
  const [, salt, expected] = stored.split("$");
  if (!salt || !expected) return false;
  const actual = scryptSync(password, salt, 64);
  const expectedBuffer = Buffer.from(expected, "base64url");
  return actual.length === expectedBuffer.length && timingSafeEqual(actual, expectedBuffer);
}

function setCsrfCookie(ctx: RequestContext) {
  const token = randomId("csrf");
  appendCookie(ctx.res, "fixture_csrf", signValue(token, ctx.config.sessionSecret), {
    httpOnly: true,
    secure: shouldUseSecureCookies(ctx.config),
    sameSite: "Lax",
    path: "/",
    maxAge: 3600
  });
  return token;
}

function setSessionCookie(ctx: RequestContext, sessionId: string) {
  appendCookie(ctx.res, "fixture_session", signValue(sessionId, ctx.config.sessionSecret), {
    httpOnly: true,
    secure: shouldUseSecureCookies(ctx.config),
    sameSite: "Lax",
    path: "/",
    maxAge: ctx.config.sessionTtlSeconds
  });
}

function clearSessionCookie(ctx: RequestContext) {
  appendCookie(ctx.res, "fixture_session", "", {
    httpOnly: true,
    secure: shouldUseSecureCookies(ctx.config),
    sameSite: "Lax",
    path: "/",
    maxAge: 0
  });
}

function setPendingVerificationCookie(ctx: RequestContext, userId: string, ttlSeconds: number) {
  appendCookie(ctx.res, "fixture_pending_verification", signValue(userId, ctx.config.sessionSecret), {
    httpOnly: true,
    secure: shouldUseSecureCookies(ctx.config),
    sameSite: "Lax",
    path: "/",
    maxAge: ttlSeconds
  });
}

function clearPendingVerificationCookie(ctx: RequestContext) {
  appendCookie(ctx.res, "fixture_pending_verification", "", {
    httpOnly: true,
    secure: shouldUseSecureCookies(ctx.config),
    sameSite: "Lax",
    path: "/",
    maxAge: 0
  });
}

async function pendingVerificationUserId(ctx: RequestContext): Promise<string | null> {
  const raw = parseCookies(ctx.req.headers.cookie || "").fixture_pending_verification;
  const userId = verifySignedValue(raw, ctx.config.sessionSecret);
  if (!userId) return null;
  const data = await ctx.store.read();
  return data.users.some((user) => user.id === userId) ? userId : null;
}

function signValue(value: string, secret: string) {
  return `${value}.${createHmac("sha256", secret).update(value).digest("base64url")}`;
}

function verifySignedValue(input: string | undefined, secret: string) {
  const separator = input?.lastIndexOf(".") ?? -1;
  if (!input || separator <= 0) return null;
  const value = input.slice(0, separator);
  return signValue(value, secret) === input ? value : null;
}

function appendCookie(res: ServerResponse, name: string, value: string, options: { httpOnly: boolean; secure: boolean; sameSite: "Lax"; path: string; maxAge: number }) {
  const cookie = [
    `${name}=${encodeURIComponent(value)}`,
    `Max-Age=${options.maxAge}`,
    `Path=${options.path}`,
    `SameSite=${options.sameSite}`,
    options.httpOnly ? "HttpOnly" : "",
    options.secure ? "Secure" : ""
  ].filter(Boolean).join("; ");
  const existing = res.getHeader("Set-Cookie");
  const next = Array.isArray(existing) ? [...existing, cookie] : existing ? [String(existing), cookie] : [cookie];
  res.setHeader("Set-Cookie", next);
}

async function parseForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body is too large");
    chunks.push(buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function redirect(res: ServerResponse, location: string) {
  res.statusCode = 303;
  res.setHeader("Location", location);
  res.end();
}

/** A 302, as click trackers answer. */
function found(res: ServerResponse, location: string) {
  res.statusCode = 302;
  res.setHeader("Location", location);
  res.end();
}

function safeDecodeURIComponent(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function respondHtml(res: ServerResponse, status: number, html: string) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(html);
}

function respondJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(`${JSON.stringify(body)}\n`);
}

function tooManyRequests(ctx: RequestContext) {
  respondHtml(ctx.res, 429, page("Rate limited", `<p data-testid="rate-limited">Too many requests.</p>`));
}

function page(title: string, body: string) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; background: #f8fafc; color: #111827; }
    main { max-width: 720px; margin: 48px auto; padding: 24px; background: #fff; border: 1px solid #d1d5db; border-radius: 8px; }
    form { display: grid; gap: 10px; margin-top: 16px; }
    label { font-weight: 600; }
    input, textarea, button { font: inherit; padding: 10px; border: 1px solid #9ca3af; border-radius: 6px; }
    button { background: #111827; color: #fff; cursor: pointer; }
    nav { display: flex; gap: 16px; }
    [data-testid="error-list"] { color: #991b1b; background: #fef2f2; padding: 12px 16px; border-radius: 6px; }
  </style>
</head>
<body>${body}</body>
</html>`;
}

function errorList(errors: string[]) {
  if (!errors.length) return "";
  return `<ul data-testid="error-list">${errors.map((error) => `<li>${escapeHtml(error)}</li>`).join("")}</ul>`;
}

function formValues(form: URLSearchParams) {
  return {
    username: String(form.get("username") ?? ""),
    email: String(form.get("email") ?? ""),
    login: String(form.get("login") ?? "")
  };
}

function parseCookies(cookieHeader: string) {
  const cookies: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    cookies[part.slice(0, separator).trim()] = decodeURIComponent(part.slice(separator + 1).trim());
  }
  return cookies;
}

/** Explicit OTP probes alone get a response-scoped nonce; every other CSP directive and default response is kept. */
function otpProbeScript(ctx: RequestContext, script: string) {
  if (mailSettings(ctx).shape !== "code") throw new Error("FIXTURE_OTP_PROBE_SCOPE_INVALID");
  const policy = ctx.res.getHeader("Content-Security-Policy");
  if (typeof policy !== "string" || !policy.includes("script-src 'none'")) throw new Error("FIXTURE_OTP_PROBE_CSP_INVALID");
  const nonce = randomBytes(18).toString("base64");
  ctx.res.setHeader("Content-Security-Policy", policy.replace("script-src 'none'", `script-src 'nonce-${nonce}'`));
  return `<script nonce="${escapeAttribute(nonce)}">${script}</script>`;
}

function setSecurityHeaders(res: ServerResponse) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Content-Security-Policy", "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'self'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:");
}

function shouldUseSecureCookies(config: FixtureConfig) {
  return new URL(config.publicOrigin).protocol === "https:";
}

function requestOrigin(req: IncomingMessage, config: FixtureConfig) {
  const host = config.trustProxyHeaders ? headerValue(req.headers["x-forwarded-host"]) || headerValue(req.headers.host) : headerValue(req.headers.host);
  const proto = config.trustProxyHeaders ? headerValue(req.headers["x-forwarded-proto"]) || "http" : "http";
  return host ? `${proto}://${host}` : config.publicOrigin;
}

function clientIp(req: IncomingMessage, config: FixtureConfig) {
  if (config.trustProxyHeaders) {
    const forwarded = headerValue(req.headers["x-forwarded-for"]);
    if (forwarded) return forwarded.split(",")[0]?.trim() || "unknown";
  }
  return req.socket.remoteAddress || "unknown";
}

function headerValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function normalizeUsername(value: FormDataEntryValue | null) {
  return String(value ?? "").trim();
}

function normalizeEmail(value: FormDataEntryValue | null) {
  return String(value ?? "").trim();
}

function parseRateLimit(input: string | undefined, fallback: RateLimitOptions): RateLimitOptions {
  if (!input?.trim()) return fallback;
  const match = input.trim().match(/^([1-9][0-9]*)\/([1-9][0-9]*)(s|m)?$/);
  if (!match) return fallback;
  const multiplier = match[3] === "m" ? 60_000 : 1000;
  return { limit: Number(match[1]), windowMs: Number(match[2]) * multiplier };
}

function readInteger(input: string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number(input ?? fallback);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function normalizeOrigin(origin: string) {
  const url = new URL(origin);
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function pruneExpiredSessions(data: FixtureData, now: Date) {
  data.sessions = data.sessions.filter((session) => Date.parse(session.expiresAt) > now.getTime());
}

function emptyData(): FixtureData {
  return { schemaVersion: STORE_SCHEMA_VERSION, users: [], sessions: [], posts: [], updatedAt: new Date().toISOString() };
}

function discoursePostJson(origin: string, post: FixturePost) {
  return {
    id: post.id,
    topic_id: post.topicId,
    post_number: post.postNumber,
    username: post.username,
    raw: post.raw,
    cooked: renderPostBody(post.raw),
    topic_slug: post.topicSlug,
    url: `${origin}/t/${post.topicSlug}/${post.topicId}/${post.postNumber}`,
    created_at: post.createdAt
  };
}

function uniqueTopics(posts: FixturePost[]) {
  return [...new Map(posts.map((post) => [post.topicId, {
    id: post.topicId,
    title: post.title,
    slug: post.topicSlug,
    category_id: post.categoryId
  }])).values()];
}

function renderPostBody(raw: string) {
  const escaped = escapeHtml(raw);
  return escaped.replace(
    /https?:\/\/[^\s<>"']+/gu,
    (url) => `<a rel="nofollow noopener" href="${escapeAttribute(url)}">${url}</a>`
  ).replace(/\r?\n/gu, "<br>");
}

function renderBio(raw: string) {
  const escaped = escapeHtml(raw);
  return escaped
    .replace(
      /&lt;a\s+href=&quot;(https?:\/\/[^&"]+)&quot;.*?&gt;(.*?)&lt;\/a&gt;/gu,
      (_, url, text) => `<a rel="nofollow noopener" href="${escapeAttribute(url)}">${text}</a>`
    )
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gu, (_, text, url) => `<a rel="nofollow noopener" href="${escapeAttribute(url)}">${text}</a>`)
    .replace(/\r?\n/gu, "<br>");
}

function positiveInteger(value: FormDataEntryValue | null) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function slugify(input: string) {
  return input.toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "") || "topic";
}

function randomId(prefix: string) {
  return `${prefix}_${randomBytes(16).toString("base64url")}`;
}

/** Lower-case letters only, so a synthetic identity never holds a digit run. */
function randomLetters(length: number) {
  let out = "";
  for (let index = 0; index < length; index += 1) out += String.fromCharCode(97 + randomInt(0, 26));
  return out;
}

function escapeHtml(input: string) {
  return input.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] || char);
}

function escapeAttribute(input: string) {
  return escapeHtml(input).replace(/`/g, "&#96;");
}

export function fixtureStoragePathForTests(path: string) {
  return resolve(path);
}
