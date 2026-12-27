/** @deprecated Legacy scenario payload shape retained only by isolated scenario utilities pending final source cleanup. */
export interface WorkerJobPayload {
  id: string;
  executorType: "playwright" | "cms_api" | "legacy" | "manual";
  purpose?:
    | "production_placement"
    | "scenario_smoke"
    | "site_check"
    | "candidate_test"
    | "learning"
    | "registration_probe"
    | "authenticated_mapping"
    | "authenticated_placement"
    | "cms_publication_canary"
    | "crowd_forum_placement";
  fallbackAction: "none" | "plain_url" | "skip_site" | "manual_review";
  attempt: number;
  maxAttempts: number;
  timeoutSeconds: number;
  project: {
    id: string;
    number: string;
    targetUrl: string;
  };
  site: {
    id: string;
    domain: string;
    url: string;
    supportsAnchor: boolean;
    supportsDescription: boolean;
    requiresEmail?: boolean;
    requiresProxy?: boolean;
    requiresCaptcha?: boolean;
    scenarios?: Array<{
      id: string;
      version: number;
      status: string;
      schema: unknown;
    }>;
  };
  targetLink?: {
    url: string;
    anchor?: string | null;
    description?: string | null;
    linkFormat: string;
  } | null;
  proxy?: {
    id: string;
    protocol: string;
    host: string;
    port: number;
    username?: string;
    password?: string;
  } | null;
  email?: {
    id: string;
    email: string;
    provider?: string | null;
    password?: string;
  } | null;
  siteAccount?: {
    password: string;
  } | null;
  registrationIdentity?: {
    username?: string;
  } | null;
  cms?: {
    credentialId: string;
    version: number;
    family: "wordpress";
    apiBaseUrl: string;
    auth: {
      kind: "wordpress_application_password";
      username: string;
      applicationPassword: string;
    };
  } | null;
  crowd?: {
    mode: "submit" | "reconcile_only";
    outboxId: string;
    approvalId: string;
    adapterKey: "discourse-posts-v1";
    action: "reply_existing" | "create_topic";
    operation: "reply_topic" | "create_topic";
    endpointUrl: string;
    contextUrl: string;
    title?: string;
    body: string;
    targetUrl: string;
    identityRef: string;
    snapshotHash: string;
    dedupeKey: string;
    termsPolicyHash: string;
  } | null;
}
