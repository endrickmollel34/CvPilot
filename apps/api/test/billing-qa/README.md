# §67 isolated verification fixtures

These are explicit, opt-in local scripts, separate from the normal application and Jest suite. They never import `AppModule`, load the normal application's data source, start background workers, or use its database. The only database target is the disposable PostgreSQL container at `127.0.0.1:55467`, database `cvpilot_billing_qa_20261117`, role `cvpilot_billing_qa`. Database identity is checked on each connection. No `synchronize` is used.

The HTTP workers run the compiled production billing controller, coordinator, webhook provider and service against real PostgreSQL. Clerk authentication and non-billing services are replaced by QA fixtures; this does **not** verify production authentication or the dashboard. Workers bind to loopback and use random ports; checkout requires an ephemeral QA header. Webhooks use the production signature verifier in sandbox mode. No fixture-only routes or authentication changes were added to production code.

Run from the repository root after building the API:

```powershell
npm run build --workspace=@cvpilot/api
node apps/api/test/billing-qa/migrate.cjs
node apps/api/test/billing-qa/migrate.cjs --apply
node apps/api/test/billing-qa/run.cjs
```

`migrate.cjs` lists pending migrations; `--apply` executes them only in the hardcoded QA database. `run.cjs` starts two independent Nest processes and a shared HTTP Stripe double. Its ten scenarios cover concurrent checkout, restart, request failure, lost response, actual PostgreSQL rollback, forced process termination, expiry, abandoned attempts, delayed/repeated/conflicting activations and unmatched-subscription update/cancel/payment-failure events. It deliberately retains labelled synthetic database rows; another run adds a fresh set. It exits nonzero on a failed assertion. The processes and mock HTTP server stop afterwards.

## Scope of the committed fixtures

The committed, repeatable fixtures are `common.cjs`, `migrate.cjs`, `run.cjs` and `worker.cjs`. The worker refuses to run without the harness IPC channel, an explicit QA key and test environment. Mock-provider requests must target loopback. Optional sandbox mode refuses non-test credentials. Its authentication override exists only in this test module, never in the real application.

One-off sandbox provisioning, browser automation, resource inventory and account-specific replay helpers remain local and uncommitted. They depend on retained temporary state and are not maintained regression tests. No credentials, logs, screenshots, browser profiles, inventories or account-specific sandbox identifiers are needed by these committed fixtures.

See [the sanitized verification report](../../../../docs/billing-checkout-verification.md) for actual results and [the full application smoke-test plan](../../../../docs/billing-smoke-test.md) for the next check. The private local notebook retains the resource inventory. No production test or full billing-launch approval is implied.
