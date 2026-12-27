import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "VeriFlow Technical Verification",
  description: "Public technical target used to verify authorized VeriFlow placement workflows."
};

export default function SmokeTargetPage() {
  return (
    <main className="smoke-target" data-smoke-target-version="1">
      <article className="smoke-target-card">
        <div className="smoke-target-mark" aria-hidden="true">
          A
        </div>
        <p className="smoke-target-eyebrow">VeriFlow Platform</p>
        <h1>Technical verification page</h1>
        <p>
          This public page is used as a neutral destination when an authorized placement workflow is tested. It confirms that a URL can be
          published and retrieved without advertising a customer project.
        </p>
        <dl>
          <div>
            <dt>Purpose</dt>
            <dd>Controlled placement verification</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>Available</dd>
          </div>
        </dl>
      </article>
    </main>
  );
}
