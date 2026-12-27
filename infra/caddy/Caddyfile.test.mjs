import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const config = readFileSync(fileURLToPath(new URL("./Caddyfile", import.meta.url)), "utf8");

test("production app blocks the retired harness before the web reverse proxy", () => {
  const appBlock = config.slice(config.indexOf("{$APP_DOMAIN}"), config.indexOf("{$FIXTURE_HOSTNAME"));
  const matcher = appBlock.indexOf("@mvp2_harness path /mvp2-harness /mvp2-harness/*");
  const deny = appBlock.indexOf("respond 404", matcher);
  const webProxy = appBlock.indexOf("reverse_proxy web:3000");
  assert.ok(matcher > 0 && deny > matcher && webProxy > deny);
});

test("Caddy does not weaken script CSP or override the app nonce policy", () => {
  const scriptDirectives = [...config.matchAll(/script-src[^;"]*/g)].map((match) => match[0]);
  assert.equal(scriptDirectives.length, 1, "only the script-free fixture should define CSP at Caddy");
  for (const directive of scriptDirectives) assert.doesNotMatch(directive, /unsafe-inline/);
  const appBlock = config.slice(config.indexOf("{$APP_DOMAIN}"), config.indexOf("{$FIXTURE_HOSTNAME"));
  assert.doesNotMatch(appBlock, /Content-Security-Policy/, "Next.js proxy owns the per-request nonce CSP");
});
