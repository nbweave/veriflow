"use client";

import { formatApiErrorMessage } from "./api-error-message";
export type { ApiErrorPayload } from "./api-error-message";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "/api";
const MOCK_API_ENABLED = (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test")
  && process.env.NEXT_PUBLIC_VERIFLOW_MOCK_API === "1";

export function getToken() {
  if (typeof window === "undefined") return null;
  if (MOCK_API_ENABLED) return window.localStorage.getItem("veriflow_token") ?? "mock-visual-token";
  return null;
}

export function setToken(token: string) {
  if (MOCK_API_ENABLED) window.localStorage.setItem("veriflow_token", token);
}

export function clearToken() {
  window.localStorage.removeItem("veriflow_token");
}

export async function apiFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  if (MOCK_API_ENABLED) {
    const { mockApiFetch } = await import("./mock-api");
    return mockApiFetch<T>(path, options);
  }

  const token = getToken();
  const headers = new Headers(options.headers);
  const isFormData = typeof FormData !== "undefined" && options.body instanceof FormData;
  if (!isFormData) {
    headers.set("content-type", headers.get("content-type") ?? "application/json");
  }
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (isMutation(options.method) && !headers.has("x-csrf-token")) {
    const csrf = getCsrfCookie();
    if (csrf) headers.set("x-csrf-token", csrf);
  }

  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers,
    credentials: "include"
  });

  return await readApiResponse<T>(response);
}

export async function apiUpload<T>(path: string, formData: FormData): Promise<T> {
  if (MOCK_API_ENABLED) {
    const { mockApiUpload } = await import("./mock-api");
    return mockApiUpload<T>(path, formData);
  }

  const token = getToken();
  const headers = new Headers();
  if (token) headers.set("authorization", `Bearer ${token}`);
  const csrf = getCsrfCookie();
  if (csrf) headers.set("x-csrf-token", csrf);

  const response = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers,
    body: formData,
    credentials: "include"
  });

  return await readApiResponse<T>(response);
}

function isMutation(method: string | undefined) {
  return !["GET", "HEAD", "OPTIONS"].includes((method ?? "GET").toUpperCase());
}

function getCsrfCookie() {
  if (typeof document === "undefined") return null;
  for (const name of ["__Host-veriflow_csrf", "veriflow_csrf"]) {
    const prefix = `${name}=`;
    const part = document.cookie.split(";").map((item) => item.trim()).find((item) => item.startsWith(prefix));
    if (part) return decodeURIComponent(part.slice(prefix.length));
  }
  return null;
}

async function readApiResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const message = formatApiErrorMessage(payload);
    if (response.status === 401 && typeof window !== "undefined") {
      clearToken();
      if (window.location.pathname !== "/login") window.location.assign("/login");
    }
    throw new Error(message || `Запрос завершился ошибкой ${response.status}`);
  }

  return (await response.json()) as T;
}
