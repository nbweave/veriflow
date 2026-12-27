# Visual mock API ownership

`../mock-api.ts` remains the public entrypoint (`mockApiFetch`, `mockApiUpload`). Read `queries.ts` for GET routing and `mutations.ts` for simulated writes; both share the in-memory bindings in `data.ts`. The dependency direction is facade → queries → mutations → data, with no imports of real API services, queues or providers.

These handlers are UI fixtures, not a second implementation of server authorization, acceptance or execution policy. Their permissive fallback routes are not evidence that production supports an operation. Preserve intentionally shared list references and intentionally cloned detail/project responses when editing fixtures; the characterization tests cover that distinction.

Unchanged routes and declarations can be compared to the exact main snapshot without embedding a second implementation in the tests:

```sh
VERIFLOW_BASELINE_ROOT=/path/to/read-only-main-checkout \
  node --test tests/post-pr6-safe-hardening-20260911/mock-api-differential.test.cjs
```

Run from the repository root with the repository's already installed TypeScript package resolvable. The baseline check requires main blob `31f5be1761a60eecef0b4f2466f6869d0c71f135`. This isolated source check does not replace the web typecheck, Vitest or Playwright suites.

`site-laboratory.ts` owns the corrected read-only Sites fixture and its paging/filtering. It uses explicit facts for the existing three visual rows, not a duplicate of server execution policy. `mock-readiness.test.cjs` exercises its real presenter consumer; the differential check excludes only this deliberately corrected GET route. The earlier structural-only commit `418a2599407639d86e2e4002a8f420a97816fdc3` passed the complete comparison before that correction.

The public mock flag is accepted by `api.ts` only in `development` or `test`. `next.config.mjs` rejects it in `production`. Playwright’s existing local server uses `next dev`; do not work around the production guard by adding another bypass flag. `mock-configuration.test.cjs` checks native configuration evaluation and isolated client dispatch, not a Next build.
