# Agent notes

## Prove a change works

Run `pnpm ci:check` before calling a change done. CI and the pre-push hook run the same
command (about 35 s, no secrets, port 4173 free). A fresh machine may need
`pnpm exec e2e-web install chromium` first; add `--with-deps` on Linux.

It does not cover real OAuth, a ChatGPT host, or Cloudflare's own D1, R2 and Durable Object
runtime, including hibernation. Report those as unverified.

## Conventions

Before adding a custom script, prefer native commands, declarative config, maintained
plugins or the existing Vitest runner. A repository-specific script must begin with
why native tooling cannot cover it, have a runner test, and quote that justification
in its PR.

Use the existing libraries for their domains: Excalidraw canvas UI/scene operations,
TanStack Query server state, dagre graph layout, Zod + Hono's validator for HTTP input.

After changing bindings in `cloudflare.config.ts`, run `pnpm cf-typegen`. Never point
preview bindings at production.

## Canvas UI

Before adding canvas chrome, inspect Excalidraw's exports in
`node_modules/@excalidraw/excalidraw/dist/types/excalidraw/index.d.ts` and the adjacent
`types.d.ts` (`ExcalidrawProps`, `ExcalidrawImperativeAPI`, `AppState`).

- Render UI through Excalidraw children/slots so CSS tokens are inside `.excalidraw`.
  Use its theme tokens and existing classes such as `sidebar-trigger`.
- Excalidraw's `Footer` is desktop-only; every footer action also needs a `MainMenu`
  item for mobile.
- The exported `Footer` is `FooterCenter` with no leading margin. Add a `0.6em` gap
  from the undo/redo buttons.

## Tests

Before adding a test, state the behavior protected, a credible mistake it should catch, and an independently justified expected result. Test contracts, not internals; don't repeat implementation logic in assertions or mocks. Never delete or weaken a failing test to make the suite pass.
