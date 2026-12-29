# @hyper/react

Official React 19 integration for Hyper:

- `createIsomorphicClient<App>()` — in-process `app.fetch` on the server, HTTP `fetch` in the browser (Next.js App Router, TanStack Start, Bun SSR)
- `unwrapResult()` — unwrap Hyper `Result<T, E>` promises for React 19 `use()` and `<ErrorBoundary>`
- `@hyper/react/server` — `renderStream()` (React 19 Suspense streaming with abort binding and error redaction), `renderHtml()`, `renderMarkup()` (React Email), `serializeState()`, and `hydrationScript()` (XSS-safe JSON serialization)

For TanStack Query v5 (`createHyperQuery`, `<HyperQueryProvider>`, `useHyper`), install `@hyper/tanstack-query` (`hyper add tanstack-query`).
