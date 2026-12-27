# VeriFlow UI E2E

The suite starts the web app on an isolated local port with
`NEXT_PUBLIC_VERIFLOW_MOCK_API=1`. It does not call the API, publish content, or
write production data.

Run from the repository root:

```bash
pnpm exec playwright test -c apps/web/playwright.config.ts
```

Useful variants:

```bash
pnpm exec playwright test -c apps/web/playwright.config.ts --list
PWUI_HEADED=true pnpm exec playwright test -c apps/web/playwright.config.ts
VERIFLOW_UI_E2E_BASE_URL=http://localhost:3000 pnpm exec playwright test -c apps/web/playwright.config.ts
```

Failure screenshots, video, traces, and the HTML report stay under
`apps/web/output/playwright/` and are ignored by Git.
