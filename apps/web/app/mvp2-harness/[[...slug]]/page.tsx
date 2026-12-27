"use client";

import { FormEvent, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { HarnessDescription, safeHarnessTargetHref } from "../description";

export default function Mvp2HarnessPage() {
  const search = useSearchParams();
  const [profileName, setProfileName] = useState(search.get("profile") ?? "");
  const [registered, setRegistered] = useState(search.get("registered") === "1");
  const [registrationUsername, setRegistrationUsername] = useState("");
  const [registrationPassword, setRegistrationPassword] = useState("");
  const [targetUrl, setTargetUrl] = useState(search.get("target") ?? "");
  const [anchor, setAnchor] = useState(search.get("anchor") ?? "");
  const [description, setDescription] = useState(search.get("description") ?? "");
  const [published, setPublished] = useState(search.get("placed") === "1");

  const placedHref = useMemo(() => safeHarnessTargetHref(targetUrl || search.get("target")), [search, targetUrl]);
  const placedAnchor = useMemo(() => anchor || search.get("anchor") || placedHref, [anchor, placedHref, search]);

  function publish(event: FormEvent) {
    event.preventDefault();
    if (!registered) {
      const params = new URLSearchParams({ registered: "1", user: registrationUsername || "synthetic-user" });
      window.history.pushState(null, "", `${window.location.pathname}?${params.toString()}`);
      setRegistered(true);
      return;
    }
    const params = new URLSearchParams({
      placed: "1",
      profile: profileName || "MVP2 Harness",
      target: targetUrl,
      anchor: anchor || targetUrl,
      description
    });
    window.history.pushState(null, "", `${window.location.pathname}?${params.toString()}`);
    setPublished(true);
  }

  return (
    <main className="panel harness-page">
      <h1>MVP2 Harness</h1>
      <form className="form" onSubmit={publish}>
        {!registered ? (
          <>
            <h2>Registration</h2>
            <p id="registrationStatus">Create a synthetic test account. No email or external service is contacted.</p>
            <label className="field">
              <span>Username</span>
              <input id="registerUsername" value={registrationUsername} onChange={(event) => setRegistrationUsername(event.target.value)} required />
            </label>
            <label className="field">
              <span>Password</span>
              <input id="registerPassword" type="password" value={registrationPassword} onChange={(event) => setRegistrationPassword(event.target.value)} required />
            </label>
            <button id="register" className="btn primary" type="submit">Register</button>
          </>
        ) : (
          <>
            <p id="accountCreated">Account created: {search.get("user") || registrationUsername || "synthetic-user"}</p>
            <div className="grid cols-2">
          <label className="field">
            <span>Profile</span>
            <input id="profileName" value={profileName} onChange={(event) => setProfileName(event.target.value)} />
          </label>
          <label className="field">
            <span>Target URL</span>
            <input id="targetUrl" value={targetUrl} onChange={(event) => setTargetUrl(event.target.value)} />
          </label>
            </div>
            <label className="field">
          <span>Anchor</span>
          <input id="anchor" value={anchor} onChange={(event) => setAnchor(event.target.value)} />
            </label>
            <label className="field">
          <span>Description</span>
          <textarea
            id="description"
            className="rich-editor"
            value={description}
            onChange={(event) => setDescription(event.currentTarget.value)}
          />
            </label>
            <button id="publish" className="btn primary" type="submit">Publish</button>
          </>
        )}
      </form>

      {published ? (
        <section id="result" className="result-block">
          <h2>{profileName || "MVP2 Harness Placement"}</h2>
          <HarnessDescription text={description} />
          <p>
            <a id="placedLink" href={placedHref}>
              {placedAnchor}
            </a>
          </p>
        </section>
      ) : null}
    </main>
  );
}
