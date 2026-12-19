# Profile onboarding implementation plan

## Goal
Add repeatable Microsoft 365 license and Copilot Harness onboarding to `proxyctl`, preserving existing profiles, licenses and the installed production app.

## Implementation
1. Resolve profile credentials' email to a verified Microsoft Graph tenant/user ID. Reject cross-tenant users; never infer identity from the profile name. Keep administrative credentials separate from worker credentials.
2. Use `m365`/Graph with a dedicated automation identity. Grant only required user/license-read, LicenseAssignment.ReadWrite.All and group-management permissions. Do not persist admin tokens in profiles.
3. Create a tenant-local Copilot Harness Users security group. The administrator selects this group for both Publish and Deploy on the existing agent in M365 admin center. Keep dev deployment in a separate group.
4. Ensure the user's usageLocation is present; do not guess geography. Assign only missing SKU CCIBOTS_PRIVPREV_VIRAL (606b54a9-78d8-4298-ad8b-df6ef4481c80), after checking available enabled seats. Never remove existing licenses or claim reassignment renews a trial.
5. Add the user to the group idempotently. Record assignment and membership separately from agent installation. Surface first-use Workspace Tools consent as a manual requirement.
6. Store resumable onboarding state under the ignored private probe/runtime directory initially, then the proxyctl state directory. Run provisioning asynchronously; profile creation returns a visible pending state rather than blocking the interactive command for half an hour.
7. After probes pass, integrate the operations into proxyctl's profile-add path and a resume/status command. States: pending license, directory provisioned, pending deployment, pending consent, service verified, failed/timeout. Preserve ato-only startup and run any live test worker sequentially.

## Probe and verification gates
- License probe: testuser10, initially unlicensed. Capture baseline and POST acceptance time; poll user assignedLicenses/licenseAssignmentStates plus licenseDetails service plans. All enabled user-scoped plans must be Success, with no assignment errors. Poll every 60 seconds, maximum 45 minutes; record every observation and support read-only resume. A deadline is pending/timeout, not success; never repeat POST merely because provisioning is slow.
- Unit tests: missing assignment, pending plans, disabled plans, empty plan list, assignment errors, completion and deadline. No live calls in tests.
- Deployment probe: testuser1, already licensed. Create/find group, add membership and read it back. This proves group operations only. Actual deployment waits for the administrator's Publish/Deploy audience configuration.
- Service verification: after directory provisioning and agent deployment, authenticate the target account, resolve its actual installed agent ID, and execute one real Opus 4.8 included read/result loop. Follow turn-budget prevention; stop immediately on throttling. No model calls in the directory polling loop.
- Record n=1 results and elapsed times. Do not equate Graph provisioning with Copilot entitlement, trial renewal, app installation or consent. Do not upload/rebuild production or modify existing premium profiles during probes.

## Initial probe results (2026-12-19)
- License assignment on testuser10 succeeded; all three user service plans reported Success about 3.1 seconds after acceptance (n=1). Re-running found the existing assignment and did not assign again. Copilot service readiness is not measured yet.
- Created Copilot Harness Users, group ID `ba2233f5-47fd-43ee-a39e-a429ac0d8457`; added testuser1 and verified membership. Re-running reused the group and membership. Actual agent deployment is gated on manual Publish/Deploy audience selection.
- Probe commands: `node scripts/profile-onboarding-probe.mjs --mode license --user testuser10@secadvbot.onmicrosoft.com --apply` and `node scripts/profile-onboarding-probe.mjs --mode deployment --user testuser1@secadvbot.onmicrosoft.com --create-group --apply`. Without `--apply`, license mode is a read-only resumable watch. Use `--timeout-seconds 0` for one observation. JSONL observations append under `.probe-runtime/profile-onboarding`; no admin tokens are stored.
- Verification: syntax check and ten targeted unit tests passed; both live mutations and idempotent reruns passed. Existing license assignments, ato runtime and installed apps were not changed.

## Manual boundary
One-time agent audience selection and any prompted first-use Allow consent remain manual. Trial extension remains manual until a supported API is established. Different tenants require separate administrative identity, group and agent deployment.
