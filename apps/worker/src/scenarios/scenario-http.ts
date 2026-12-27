import { request as playwrightRequest, type APIRequestContext } from "playwright";
import type { WorkerJobPayload } from "../api-client";

export interface ScenarioHttpResponse {
  status: number;
  ok: boolean;
  url: string;
  text: string;
  headers: Record<string, string>;
  setCookieHeaders: string[];
}

export interface ScenarioHttpClient {
  requestText(url: string, options?: ScenarioHttpRequestOptions): Promise<ScenarioHttpResponse>;
  dispose(): Promise<void>;
}

export interface ScenarioHttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
  timeoutMs?: number;
}

export async function createScenarioHttpClient(job: WorkerJobPayload): Promise<ScenarioHttpClient> {
  if (!job.proxy) return new FetchScenarioHttpClient();

  const context = await playwrightRequest.newContext({
    proxy: {
      server: `${job.proxy.protocol}://${job.proxy.host}:${job.proxy.port}`,
      username: job.proxy.username,
      password: job.proxy.password
    },
    ignoreHTTPSErrors: true
  });
  return new PlaywrightScenarioHttpClient(context);
}

class FetchScenarioHttpClient implements ScenarioHttpClient {
  async requestText(url: string, options: ScenarioHttpRequestOptions = {}): Promise<ScenarioHttpResponse> {
    const response = await fetch(url, {
      method: options.method,
      headers: options.headers,
      body: options.body
    });
    return {
      status: response.status,
      ok: response.ok,
      url: response.url,
      text: await response.text(),
      headers: headersToRecord(response.headers),
      setCookieHeaders: setCookieHeadersFromFetch(response.headers)
    };
  }

  async dispose(): Promise<void> {
    return undefined;
  }
}

class PlaywrightScenarioHttpClient implements ScenarioHttpClient {
  constructor(private readonly context: APIRequestContext) {}

  async requestText(url: string, options: ScenarioHttpRequestOptions = {}): Promise<ScenarioHttpResponse> {
    const response = await this.context.fetch(url, {
      method: options.method,
      headers: options.headers,
      data: normalizePlaywrightBody(options.body),
      timeout: options.timeoutMs
    });
    return {
      status: response.status(),
      ok: response.ok(),
      url: response.url(),
      text: await response.text(),
      headers: response.headers(),
      setCookieHeaders: response
        .headersArray()
        .filter((header) => header.name.toLowerCase() === "set-cookie")
        .map((header) => header.value)
    };
  }

  async dispose(): Promise<void> {
    await this.context.dispose();
  }
}

function normalizePlaywrightBody(body: ScenarioHttpRequestOptions["body"]): string | undefined {
  if (body === undefined) return undefined;
  if (typeof body === "string") return body;
  return body.toString();
}

function headersToRecord(headers: Headers): Record<string, string> {
  const output: Record<string, string> = {};
  headers.forEach((value, key) => {
    output[key.toLowerCase()] = value;
  });
  return output;
}

function setCookieHeadersFromFetch(headers: Headers): string[] {
  const values = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  const direct = headers.get("set-cookie");
  if (direct) values.push(direct);
  return values;
}
