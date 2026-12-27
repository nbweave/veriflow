import type { BrowserContext } from "playwright";

/**
 * Installs pre-navigation observation of real vendor initialization APIs. Only
 * public challenge arguments and exact callback references stay in the page
 * realm; no DOM, cookie, HTML, credential or provider solution is retained.
 */
export async function installExtendedCaptchaInitInstrumentation(context: BrowserContext) {
  await context.addInitScript(() => {
    type PublicRecord = Record<string, unknown> & { id: string; family: string; containerSelector?: string };
    const stateKey = Symbol.for("veriflow.extendedCaptcha.init.v1");
    const browserWindow = window as typeof window & Record<PropertyKey, unknown>;
    if (browserWindow[stateKey]) return;
    const records: PublicRecord[] = [];
    const callbacks = new Map<string, (payload: unknown) => unknown>();
    let sequence = 0;
    const nextId = () => `captcha-init-${++sequence}`;
    const publicString = (value: unknown, max = 2_000_000) =>
      typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0") ? value : undefined;
    const exactContainerSelector = (value: unknown) => {
      const supplied = publicString(value, 1_024);
      if (supplied) return supplied;
      if (!(value instanceof Element)) return undefined;
      const id = value.id;
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(id)) return undefined;
      try {
        return document.querySelectorAll(`#${id}`).length === 1 ? `#${id}` : undefined;
      } catch {
        return undefined;
      }
    };
    const primitiveRecord = (value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
      const result: Record<string, string | number | boolean> = {};
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length > 64) return undefined;
      for (const [key, child] of entries) {
        if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(key) || !["string", "number", "boolean"].includes(typeof child)) return undefined;
        if (typeof child === "string" && child.length > 8_192) return undefined;
        if (typeof child === "number" && !Number.isFinite(child)) return undefined;
        result[key] = child as string | number | boolean;
      }
      return result;
    };
    const rememberCallback = (id: string, callback: unknown) => {
      if (typeof callback === "function") callbacks.set(id, callback as (payload: unknown) => unknown);
    };
    Object.defineProperty(browserWindow, stateKey, {
      value: Object.freeze({
        read: () => records.map((record) => ({ ...record })),
        complete: (id: string, payload: unknown) => {
          const callback = callbacks.get(id);
          if (!callback) return false;
          callback(payload);
          return true;
        }
      }),
      configurable: false,
      enumerable: false,
      writable: false
    });

    // GeeTest v3 invalidates the challenge that initialized the visible
    // widget. Keep only enough information to replay the exact same-origin
    // GET which produced that public gt/challenge pair. The response body is
    // never retained, and unsupported/ambiguous shapes remain fail closed.
    const findGeeTestV3Pair = (value: unknown) => {
      const matches: Array<{ gt: string; challenge: string; gtPath: string[]; challengePath: string[] }> = [];
      let visited = 0;
      const visit = (node: unknown, path: string[], depth: number) => {
        if (visited++ > 512 || depth > 6 || !node || typeof node !== "object" || Array.isArray(node)) return;
        const record = node as Record<string, unknown>;
        const gt = publicString(record.gt, 8_192);
        const challenge = publicString(record.challenge, 32_768);
        if (gt && challenge) {
          matches.push({ gt, challenge, gtPath: [...path, "gt"], challengePath: [...path, "challenge"] });
        }
        for (const [key, child] of Object.entries(record)) {
          if (!["__proto__", "prototype", "constructor"].includes(key) && key.length <= 128) {
            visit(child, [...path, key], depth + 1);
          }
        }
      };
      visit(value, [], 0);
      return matches.length === 1 ? matches[0] : undefined;
    };
    const observeGeeTestV3Refresh = async (request: Request, response: Response) => {
      try {
        if (request.method !== "GET" || !response.ok || response.redirected || response.url !== request.url) return;
        const url = new URL(request.url);
        if (url.origin !== window.location.origin || url.username || url.password || url.hash) return;
        if (!/\b(?:application|text)\/(?:[A-Za-z0-9.+-]*\+)?json\b/i.test(response.headers.get("content-type") ?? "")) return;
        const body = await response.text();
        if (!body || body.length > 1_000_000) return;
        const pair = findGeeTestV3Pair(JSON.parse(body) as unknown);
        if (!pair || records.length >= 16) return;
        records.push({
          id: nextId(),
          family: "geetest_v3_refresh",
          refreshUrl: url.toString(),
          gt: pair.gt,
          challenge: pair.challenge,
          gtPath: pair.gtPath,
          challengePath: pair.challengePath
        });
      } catch {
        // A response that cannot prove a replayable fresh challenge is ignored.
      }
    };
    try {
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        let request: Request | undefined;
        try { request = new Request(input, init); } catch { request = undefined; }
        const response = await nativeFetch(input, init);
        if (request) void observeGeeTestV3Refresh(request, response.clone());
        return response;
      };
    } catch {
      // Pages without an instrumentable fetch remain unsupported for v3 refresh.
    }

    let turnstileTarget: Record<PropertyKey, unknown> | undefined;
    let turnstileProxy: Record<PropertyKey, unknown> | undefined;
    try {
      Object.defineProperty(window, "turnstile", {
        configurable: true,
        get: () => turnstileProxy ?? turnstileTarget,
        set: (value: unknown) => {
          if (!value || (typeof value !== "object" && typeof value !== "function")) return;
          turnstileTarget = value as Record<PropertyKey, unknown>;
          turnstileProxy = new Proxy(turnstileTarget, {
            get(target, property, receiver) {
              const original = Reflect.get(target, property, receiver) as unknown;
              if (property !== "render" || typeof original !== "function") return original;
              return (container: unknown, options: unknown) => {
                const settings = options && typeof options === "object" ? options as Record<string, unknown> : {};
                const id = nextId();
                const waitingRoom = document.title.trim().toLowerCase() === "waiting room powered by cloudflare";
                const record: PublicRecord = {
                  id,
                  family: waitingRoom ? "cloudflare_waiting_room" : "cloudflare_token",
                  ...(exactContainerSelector(container) ? { containerSelector: exactContainerSelector(container) } : {}),
                  ...(publicString(settings.sitekey, 8_192) ? { websiteKey: publicString(settings.sitekey, 8_192) } : {}),
                  ...(publicString(settings.action, 1_024) ? { pageAction: publicString(settings.action, 1_024) } : {}),
                  ...(publicString(settings.cData ?? settings.cdata) ? { data: publicString(settings.cData ?? settings.cdata) } : {}),
                  ...(publicString(settings.chlPageData ?? settings.chl_page_data) ? { pageData: publicString(settings.chlPageData ?? settings.chl_page_data) } : {})
                };
                rememberCallback(id, settings.callback);
                records.push(record);
                return Reflect.apply(original, target, [container, options]);
              };
            }
          });
        }
      });
    } catch {
      // A non-configurable global leaves this family on the fail-closed DOM path.
    }

    const wrapGeetestInstance = (instance: unknown, record: PublicRecord, id: string) => {
      if (!instance || (typeof instance !== "object" && typeof instance !== "function")) return instance;
      return new Proxy(instance as Record<PropertyKey, unknown>, {
        get(target, property, receiver) {
          const original = Reflect.get(target, property, receiver) as unknown;
          if (property === "appendTo" && typeof original === "function") {
            return (selector: unknown, ...rest: unknown[]) => {
              const normalized = publicString(selector, 1_024);
              if (normalized) record.containerSelector = normalized;
              return Reflect.apply(original, target, [selector, ...rest]);
            };
          }
          if (property === "onSuccess" && typeof original === "function") {
            return (callback: unknown, ...rest: unknown[]) => {
              rememberCallback(id, callback);
              return Reflect.apply(original, target, [callback, ...rest]);
            };
          }
          return original;
        }
      });
    };
    const instrumentGeetest = (globalName: "initGeetest" | "initGeetest4", family: "geetest_v3" | "geetest_v4") => {
      let target: ((...args: unknown[]) => unknown) | undefined;
      const wrapper = function (this: unknown, config: unknown, ready: unknown) {
        const settings = config && typeof config === "object" ? config as Record<string, unknown> : {};
        const id = nextId();
        const record: PublicRecord = {
          id,
          family,
          ...(family === "geetest_v3" && publicString(settings.gt, 8_192) ? { gt: publicString(settings.gt, 8_192) } : {}),
          ...(family === "geetest_v3" && publicString(settings.challenge, 32_768) ? { challenge: publicString(settings.challenge, 32_768) } : {}),
          ...(family === "geetest_v3" && publicString(settings.api_server ?? settings.apiServer, 1_024) ? { apiServer: publicString(settings.api_server ?? settings.apiServer, 1_024) } : {}),
          ...(family === "geetest_v4" && publicString(settings.captchaId ?? settings.captcha_id, 8_192) ? { gt: publicString(settings.captchaId ?? settings.captcha_id, 8_192) } : {}),
          ...(family === "geetest_v4" && publicString(settings.getLib, 8_192) ? { getLib: publicString(settings.getLib, 8_192) } : {}),
          ...(family === "geetest_v4" && primitiveRecord(settings) ? { initParameters: primitiveRecord(settings) } : {})
        };
        records.push(record);
        const wrappedReady = typeof ready === "function"
          ? (instance: unknown) => (ready as (value: unknown) => unknown)(wrapGeetestInstance(instance, record, id))
          : ready;
        return target ? Reflect.apply(target, this, [config, wrappedReady]) : undefined;
      };
      try {
        Object.defineProperty(window, globalName, {
          configurable: true,
          get: () => wrapper,
          set: (value: unknown) => { target = typeof value === "function" ? value as (...args: unknown[]) => unknown : undefined; }
        });
      } catch {
        // A non-configurable global leaves this family unsupported on the page.
      }
    };
    instrumentGeetest("initGeetest", "geetest_v3");
    instrumentGeetest("initGeetest4", "geetest_v4");

    const instrumentArkoseConstructor = (globalName: "ArkoseEnforcement" | "FunCaptcha") => {
      let target: Function | undefined;
      const recordArkose = (raw: unknown) => {
        const options = raw && typeof raw === "object" ? { ...(raw as Record<string, unknown>) } : {};
        const id = nextId();
        const dataObject = options.data && typeof options.data === "object" ? options.data as Record<string, unknown> : undefined;
        const blob = publicString(options.blob ?? dataObject?.blob);
        records.push({
          id,
          family: "funcaptcha",
          ...(publicString(options.publicKey ?? options.pkey, 8_192) ? { websitePublicKey: publicString(options.publicKey ?? options.pkey, 8_192) } : {}),
          ...(publicString(options.selector ?? options.container, 1_024) ? { containerSelector: publicString(options.selector ?? options.container, 1_024) } : {}),
          ...(publicString(options.apiSubdomain ?? options.api_subdomain, 1_024) ? { apiSubdomain: publicString(options.apiSubdomain ?? options.api_subdomain, 1_024) } : {}),
          ...(blob ? { data: JSON.stringify({ blob }) } : {})
        });
        rememberCallback(id, options.onCompleted ?? options.callback);
        return options;
      };
      const wrapper = new Proxy(function () {}, {
        apply(_unused, thisArg, args: unknown[]) {
          const options = recordArkose(args[0]);
          return target ? Reflect.apply(target, thisArg, args.map((arg, index) => index === 0 ? options : arg)) : undefined;
        },
        construct(_unused, args: unknown[]) {
          const options = recordArkose(args[0]);
          return target ? Reflect.construct(target, args.map((arg, index) => index === 0 ? options : arg), target) : {};
        }
      });
      try {
        Object.defineProperty(window, globalName, {
          configurable: true,
          get: () => wrapper,
          set: (value: unknown) => { target = typeof value === "function" ? value as Function : undefined; }
        });
      } catch {
        // A non-configurable global leaves this family unsupported on the page.
      }
    };
    instrumentArkoseConstructor("ArkoseEnforcement");
    instrumentArkoseConstructor("FunCaptcha");
  });
}
