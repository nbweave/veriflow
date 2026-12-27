"use client";

import { useRouter } from "next/navigation";
import { FormEvent, useState } from "react";
import { LogIn } from "lucide-react";
import { apiFetch, setToken } from "../../lib/api";
import { getSessionOwner } from "../../lib/session-generation";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      const result = await apiFetch<{ accessToken?: string }>("/auth/login", {
        method: "POST",
        body: JSON.stringify({
          email,
          password,
          ...(totpCode.trim() ? { totpCode: totpCode.trim() } : {})
        })
      });
      if (result.accessToken) setToken(result.accessToken);
      getSessionOwner().retire("login");
      router.replace("/dashboard");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось войти");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="login-page">
      <form className="login-card form" onSubmit={submit}>
        <h1>VeriFlow</h1>
        <div className="field">
          <label>Email</label>
          <input autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} />
        </div>
        <div className="field">
          <label>Пароль</label>
          <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
        </div>
        <div className="field">
          <label>TOTP</label>
          <input inputMode="numeric" value={totpCode} onChange={(event) => setTotpCode(event.target.value)} />
        </div>
        {error ? <div className="error-text">{error}</div> : null}
        <button className="btn primary" type="submit" disabled={loading}>
          <LogIn size={17} />
          Войти
        </button>
      </form>
    </div>
  );
}
