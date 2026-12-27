import type { ManagedCmsFamily } from "./authorized-site-onboarding-registry";

export type SafeProbeMethod = "GET" | "HEAD" | "OPTIONS";

export interface ManagedCmsAdapterManifest {
  family: ManagedCmsFamily;
  adapterId: string;
  authMethod: string;
  probeRequests: Array<{
    method: SafeProbeMethod;
    path: string;
    purpose: "discovery" | "identity" | "route" | "capability";
  }>;
  publishRequest: {
    method: "POST";
    path: string;
    contentType: string;
  };
  publishCapabilityRule: "wordpress_capabilities" | "ghost_integration_contract" | "discourse_response_flag" | "owner_acl_attestation";
  requiresTargetConfig: boolean;
}

export const MANAGED_CMS_ADAPTERS: Record<ManagedCmsFamily, ManagedCmsAdapterManifest> = {
  wordpress: {
    family: "wordpress",
    adapterId: "wordpress_rest",
    authMethod: "application_password",
    probeRequests: [
      { method: "GET", path: "/wp-json/", purpose: "discovery" },
      { method: "GET", path: "/wp-json/wp/v2/users/me?context=edit", purpose: "identity" },
      { method: "GET", path: "/wp-json/wp/v2/types/post?context=edit", purpose: "capability" },
      { method: "OPTIONS", path: "/wp-json/wp/v2/posts", purpose: "route" }
    ],
    publishRequest: { method: "POST", path: "/wp-json/wp/v2/posts", contentType: "application/json" },
    publishCapabilityRule: "wordpress_capabilities",
    requiresTargetConfig: false
  },
  ghost: {
    family: "ghost",
    adapterId: "ghost_admin",
    authMethod: "admin_api_key",
    probeRequests: [
      { method: "GET", path: "/ghost/api/admin/site/", purpose: "identity" },
      { method: "GET", path: "/ghost/api/admin/posts/?limit=1&fields=id,status,updated_at", purpose: "route" }
    ],
    publishRequest: { method: "POST", path: "/ghost/api/admin/posts/?source=html", contentType: "application/json" },
    publishCapabilityRule: "ghost_integration_contract",
    requiresTargetConfig: false
  },
  discourse: {
    family: "discourse",
    adapterId: "discourse_rest",
    authMethod: "api_key",
    probeRequests: [
      { method: "GET", path: "/u/{apiUsername}.json", purpose: "identity" },
      { method: "GET", path: "/categories.json", purpose: "capability" },
      { method: "GET", path: "/c/{categorySlug}/{categoryId}.json", purpose: "capability" }
    ],
    publishRequest: { method: "POST", path: "/posts.json", contentType: "application/json" },
    publishCapabilityRule: "discourse_response_flag",
    requiresTargetConfig: true
  },
  joomla: {
    family: "joomla",
    adapterId: "joomla_webservices",
    authMethod: "api_token",
    probeRequests: [
      { method: "GET", path: "/api/index.php/v1/content/articles", purpose: "route" },
      { method: "GET", path: "/api/index.php/v1/content/categories", purpose: "capability" }
    ],
    publishRequest: { method: "POST", path: "/api/index.php/v1/content/articles", contentType: "application/json" },
    publishCapabilityRule: "owner_acl_attestation",
    requiresTargetConfig: true
  },
  drupal: {
    family: "drupal",
    adapterId: "drupal_jsonapi",
    authMethod: "basic_auth",
    probeRequests: [
      { method: "GET", path: "/jsonapi", purpose: "discovery" },
      { method: "GET", path: "/jsonapi/node/{bundle}?page[limit]=1", purpose: "route" }
    ],
    publishRequest: { method: "POST", path: "/jsonapi/node/{bundle}", contentType: "application/vnd.api+json" },
    publishCapabilityRule: "owner_acl_attestation",
    requiresTargetConfig: true
  }
};

export function getManagedCmsAdapter(family: ManagedCmsFamily) {
  return MANAGED_CMS_ADAPTERS[family];
}

export function assertSafeCmsProbeManifest(manifest: ManagedCmsAdapterManifest) {
  const unsafe = manifest.probeRequests.find((request) => !(["GET", "HEAD", "OPTIONS"] as const).includes(request.method));
  if (unsafe) throw new Error(`${manifest.adapterId} contains an unsafe probe method`);
  return manifest;
}
