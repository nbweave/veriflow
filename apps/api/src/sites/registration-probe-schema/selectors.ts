export const REGISTRATION_PROBE_TARGET_URL = "https://registration-probe.invalid/";

export const CAPTCHA_OR_BOT_CHALLENGE_SELECTOR = [
  "iframe[src*='captcha']",
  "iframe[src*='challenges.cloudflare.com']",
  ".captcha",
  ".cf-turnstile",
  "[class*='captcha' i]",
  "[id*='captcha' i]",
  "input[name='cf-turnstile-response']",
  "*:text-is('Performing security verification')",
  "*:text-is('Verify you are human')",
  "*:text-is('Checking your browser')",
  "*:text-is('Just a moment')"
].join(", ");

// This intentionally excludes hCaptcha itself. It is used only after a typed
// hCaptcha contract tied the widget to the current registration form. Any
// other token challenge or bot wall still stops before a provider task or
// registration submit.
export const UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR = [
  "iframe[src*='challenges.cloudflare.com']",
  ".cf-turnstile",
  "input[name='cf-turnstile-response']",
  "iframe[src*='recaptcha']",
  ".g-recaptcha",
  "textarea[name='g-recaptcha-response']",
  "*:text-is('Performing security verification')",
  "*:text-is('Verify you are human')",
  "*:text-is('Checking your browser')",
  "*:text-is('Just a moment')"
].join(", ");

// phpBB3's own visual-confirmation image uses common `captcha` class and URL
// fragments, so the general CAPTCHA selector would incorrectly block it. This
// narrower guard still fails closed for every token challenge or bot wall that
// cannot be answered by the image-to-text provider.
export const PHPBB3_IMAGE_CAPTCHA_UNSUPPORTED_SELECTOR = [
  "iframe[src*='challenges.cloudflare.com']",
  ".cf-turnstile",
  "input[name='cf-turnstile-response']",
  "iframe[src*='recaptcha']",
  ".g-recaptcha",
  "textarea[name='g-recaptcha-response']",
  "iframe[src*='hcaptcha']",
  ".h-captcha",
  "textarea[name='h-captcha-response']",
  "[data-sitekey]",
  "*:text-is('Performing security verification')",
  "*:text-is('Verify you are human')",
  "*:text-is('Checking your browser')",
  "*:text-is('Just a moment')"
].join(", ");
