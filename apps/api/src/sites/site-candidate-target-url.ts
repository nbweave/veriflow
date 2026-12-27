const RESERVED_EXAMPLE_HOSTS = new Set(["example.com", "www.example.com", "example.org", "www.example.org", "example.net", "www.example.net"]);

export const RESERVED_EXAMPLE_TARGET_ERROR =
  "targetUrl must not use reserved example.com/example.org/example.net placeholders; provide an owned smoke target URL";

export function isReservedExampleTargetUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return RESERVED_EXAMPLE_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}
