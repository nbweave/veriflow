/**
 * Public-registration discovery deliberately spends a fixed provider budget:
 * eight waves of fifteen queries.  Every wave contains the same adapter
 * families, only the language/form wording changes.  This avoids a familiar
 * failure mode where one run is almost entirely forums and the next is made
 * up of generic /register pages that no exact contract adapter can use.
 *
 * Each `inurl:` route below is accepted by `gatePublicRegistrationIntakeRoute`
 * before it can become a candidate.  The engine marker is equally important:
 * it prevents a generic route signature from being mistaken for an adapter
 * family merely because a page happens to mention registration.
 */
const NON_REGISTRATION_RESULT_NOISE =
  "-docs -tutorial -download -template -module -product -blog -article -help -thread -topic -demo";

const registrationQuery = (footprint: string) => `${footprint} ${NON_REGISTRATION_RESULT_NOISE}`;

type ExactAdapterFamily =
  | "wordpress_login"
  | "wordpress_signup"
  | "buddypress"
  | "phpbb"
  | "phpbb_profile"
  | "mybb"
  | "discuz"
  | "xenforo"
  | "smf"
  | "dle"
  | "discourse"
  | "drupal"
  | "elgg"
  | "ossn"
  | "socialengine";

/**
 * Fifteen exact adapter/route pairings per wave.  phpBB has two supported
 * exact registration routes, which is the only deliberate second slot: it
 * gives the fixed budget one robust route variant without admitting a generic
 * unsupported family.
 */
const EXACT_ADAPTER_ROUTE_FOOTPRINTS: ReadonlyArray<Readonly<{ family: ExactAdapterFamily; footprint: string }>> = [
  { family: "wordpress_login", footprint: 'inurl:wp-login.php?action=register "Powered by WordPress"' },
  { family: "wordpress_signup", footprint: 'inurl:wp-signup.php "Powered by WordPress"' },
  { family: "buddypress", footprint: 'inurl:register "BuddyPress"' },
  { family: "phpbb", footprint: 'inurl:ucp.php?mode=register "Powered by phpBB"' },
  { family: "phpbb_profile", footprint: 'inurl:profile.php?mode=register "Powered by phpBB"' },
  { family: "mybb", footprint: 'inurl:member.php?action=register "Powered By MyBB"' },
  { family: "discuz", footprint: 'inurl:member.php?mod=register "Discuz!"' },
  { family: "xenforo", footprint: 'inurl:register "XenForo"' },
  { family: "smf", footprint: 'inurl:index.php?action=register "Simple Machines Forum"' },
  // DLE's reusable contract begins at the front-controller registration
  // route.  A bare `inurl:register` was returning unrelated DLE-branded
  // articles and generic account pages; neither can enter the exact adapter.
  { family: "dle", footprint: 'inurl:index.php?do=register "DataLife Engine"' },
  { family: "discourse", footprint: 'inurl:signup "Powered by Discourse"' },
  { family: "drupal", footprint: 'inurl:user/register "Drupal"' },
  { family: "elgg", footprint: 'inurl:account/register "Elgg"' },
  { family: "ossn", footprint: 'inurl:register "Open Source Social Network"' },
  { family: "socialengine", footprint: 'inurl:signup "SocialEngine"' }
] as const;

/**
 * Each signal is intentionally short.  Longer, field-heavy search strings
 * substantially reduce recall on localized installations.  The eight values
 * create non-overlapping, language-aware result sets while preserving the
 * same family balance in every recurring wave.
 */
const REGISTRATION_VARIANT_SIGNALS = [
  '"Email" "Username"',
  '"Email address" "Password"',
  '"Registration" "Confirm password"',
  '"Registrieren" "E-Mail"',
  '"Registrarse" "E-mail"',
  '"Inscription" "Adresse e-mail"',
  '"Регистрация" "Электронная почта"',
  '"Rejestracja" "E-mail"'
] as const;

export const PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS = REGISTRATION_VARIANT_SIGNALS.map((signal) =>
  EXACT_ADAPTER_ROUTE_FOOTPRINTS.map(({ footprint }) => registrationQuery(`${footprint} ${signal}`))
);

export function publicRegistrationDiscoveryQueries(runIndex: number) {
  const normalized = Number.isInteger(runIndex) && runIndex >= 0 ? runIndex : 0;
  return [...PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS[normalized % PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS.length]];
}
