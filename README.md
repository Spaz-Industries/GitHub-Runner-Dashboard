# GitHub Runner Dashboard

A small, read-only, cross-platform Node.js dashboard for the VM that hosts GitHub
Actions runners. It has no third-party runtime dependencies, requires no GitHub
token, stores no credentials, and makes no network calls to GitHub. Local execution observations
are stored in SQLite using Node.js built-in SQLite support.

## Bare OS setup (Windows or Ubuntu)

The dashboard needs Git and a machine-wide Node.js installation (Node.js 22.13+;
use a supported LTS major rather than an end-of-life version). npm ships with
the official Node.js installers and Linux binaries; **do not install npm
separately or run npm install for this project**. CI currently tests Node.js 22.
The one-time automated deployment bootstrap also requires a registered local
GitHub Actions runner service. If this is a new runner VM, set up the runner
using [GitHub's self-hosted runner instructions](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners)
before running the bootstrap.

### Windows 11 / Windows Server

1. Open **Windows PowerShell as Administrator**. Install Git and Node.js LTS
   for all users with [WinGet](https://learn.microsoft.com/en-us/windows/package-manager/winget/).
   The Node.js MSI includes npm.

   ```powershell
   winget install --id Git.Git --exact --source winget --scope machine
   winget install --id OpenJS.NodeJS.LTS --exact --source winget --scope machine
   ```

   If WinGet is not installed or cannot find a machine-wide installer,
   download the Windows installers directly from
   [Git for Windows](https://git-scm.com/download/win) and
   [Node.js LTS](https://nodejs.org/en/download). Run the installers as
   Administrator; keep npm and the option to add Node.js to PATH enabled.
   Use the machine-wide Node.js installation, normally
   `C:\Program Files\nodejs\node.exe`, not a per-user version manager:
   the dashboard's NETWORK SERVICE account must be able to execute Node.

2. Close and reopen PowerShell to pick up PATH changes. Verify:

   ```powershell
   git --version
   node --version
   npm.cmd --version
   (Get-Command node.exe).Source
   ```

   If PowerShell blocks `npm.ps1`, use `npm.cmd` instead. There is no
   need to change the machine execution policy. Verify that Node reports
   a supported version of at least 22.13 and is located outside the
   current user's profile.

### Ubuntu Linux (x64 or ARM64, systemd)

Ubuntu's default package repositories may provide a Node.js major older than
the dashboard requires. Install the latest patch of Node.js 22 LTS from the
[official Node.js release distribution](https://nodejs.org/dist/latest-v22.x/)
instead. This installs Node.js and its bundled npm machine-wide, including
access for the non-root runner service account. The following commands are for
a **fresh** installation. If Node is already installed at
`/usr/local/bin/node`, keep a supported version or explicitly migrate it
before creating the links below.

1. Open a terminal and install system prerequisites:

   ```bash
   sudo apt update
   sudo apt install -y git ca-certificates curl xz-utils
   ```

2. Download the appropriate official Linux archive, verify its SHA-256
   checksum against the release manifest, and install it under
   `/opt/nodejs`. Run the complete block in Bash:

   ```bash
   (
     set -euo pipefail
     case "$(uname -m)" in
       x86_64) arch=x64 ;;
       aarch64|arm64) arch=arm64 ;;
       *) echo "Unsupported architecture"; exit 1 ;;
     esac
     work="$(mktemp -d)"
     trap 'rm -rf -- "$work"' EXIT
     cd "$work"
     base=https://nodejs.org/dist/latest-v22.x
     curl -fsSLO "$base/SHASUMS256.txt"
     archive="$(awk -v arch="$arch" '$2 ~ ("^node-v22\\.[0-9]+\\.[0-9]+-linux-" arch "\\.tar\\.xz$") {print $2; exit}' SHASUMS256.txt)"
     test -n "$archive"
     curl -fsSLO "$base/$archive"
     awk -v file="$archive" '$2 == file' SHASUMS256.txt | sha256sum -c -
     sudo install -d -m 0755 /opt/nodejs
     sudo tar -xJf "$archive" -C /opt/nodejs --no-same-owner
     node_dir="/opt/nodejs/${archive%.tar.xz}"
     for app in node npm npx; do
       sudo ln -s "$node_dir/bin/$app" "/usr/local/bin/$app"
     done
   )
   ```

   The checksum detects download corruption. For stronger supply-chain
   verification, follow [Node.js signed SHASUMS instructions](https://github.com/nodejs/node#verifying-binaries).
   Links are deliberately not forced over an existing installation.

3. Verify Git, Node.js, npm and the machine-wide executable:

   ```bash
   git --version
   node --version
   npm --version
   command -v node
   ```

   Node should report v22.x and the default path for this installation is
   `/usr/local/bin/node`. The runtime remains installed outside the
   GitHub Actions checkout and is available after a VM reboot.

### Clone and verify the dashboard

On either VM, use a regular terminal (administrator privileges are not
required for manual execution):

```bash
git clone https://github.com/Spaz-Industries/GitHub-Runner-Dashboard.git
cd GitHub-Runner-Dashboard
node --test
node src/server.js
```

Open **http://127.0.0.1:8787** on the VM and press Ctrl+C in the terminal
when finished. To set up persistent, tag-driven deployment, stop the
manual instance first, then complete the [one-time bootstrap](#one-time-bootstrap-before-the-first-tag).

## Run

After completing the OS setup above, run from the cloned project directory:

```shell
npm start
```

On Windows PowerShell, `npm.cmd start` is an equivalent alternative if script
execution is restricted. `node src/server.js` also works on both platforms.

Open **http://127.0.0.1:8787** in a browser on that VM. No `npm install` is needed.
Stop with Ctrl+C. No changes are made to the GitHub runner services.

To change a conflicting port:

**Windows PowerShell**

```powershell
$env:DASHBOARD_PORT = "8788"
npm start
```

**Linux**

```bash
DASHBOARD_PORT=8788 npm start
```

### View from another computer

The server intentionally listens only on IPv4 loopback. Do not expose it directly
to the network: it has no login mechanism. Use Remote Desktop for the Windows VM,
or an SSH tunnel if SSH is already configured on the VM:

```bash
ssh -L 8787:127.0.0.1:8787 user@runner-vm
```

Then browse to http://127.0.0.1:8787 on the computer where you ran SSH. Change the
local port in the tunnel if needed. Replace the username and host with your VM's
actual values.

## What the dashboard shows

- Windows services matching `actions.runner.*`, discovered using Windows
  PowerShell / CIM. Linux systemd units matching `actions.runner.*.service`, including
  stopped units, discovered using `systemctl`.
- Listener and worker process IDs, linked to their own service by process ancestry.
  This lets independent runners on the same VM show separate states.
- Unmanaged `Runner.Listener` processes are displayed separately by PID when no
  matching service can be found. A stopped manually launched runner cannot be detected.
- Hostname, operating system, logical CPUs, uptime, and used/total memory.
- Automatic 5-second refresh, manual refresh and stale/partial-data warnings.

| Local state | Meaning |
|---|---|
| Listening | Runner listener process detected; no associated worker observed. |
| Worker active | A Runner.Worker process is associated with that local service or manual listener. |
| Starting / no listener | Service is starting or running but no listener or worker was observed. |
| Stopped | Installed service reports stopped or inactive. |
| Needs attention | Service reports failed, pausing, paused or stopping. |
| Unknown | Service or process state could not be determined. |

This is **local process observation**, not GitHub's authoritative online/offline
or busy status. For example, a listener can be running while disconnected from
GitHub, and a worker may be completing cleanup. It does not display remote runner
queues, workflow names, or repository/job details. No runner configuration files,
job logs, command lines, or credentials are read. The local job collector observes
worker process creation times and runner attribution only.

A standard user should normally be able to query systemd/processes or Windows
CIM. If your host restricts access, the dashboard reports partial data instead of
pretending the runner is offline. It is intended for Windows service installations
and Linux distributions using systemd. On other Linux init systems, only live
listener processes may be detected.

## Local job history (Phases 1–2)

The server takes a background observation every five seconds, even without a
browser connected. Each attributed worker execution is stored in SQLite using
its PID and OS process creation time. Multiple runners on one VM are tracked
independently. Repeated observations and dashboard restarts do not duplicate
the same worker. Missing or ambiguous attribution is not guessed; incomplete
process discovery does not mark an execution as exited.

The dashboard's **Job history** panel shows active and exited worker observations,
collection health, the last complete observation, and paginated execution history.
Search by runner name/identity, worker PID or local execution ID; select a state
to filter across the entire stored archive. Open Details for a snapshot of the
selected execution's timestamps and identity. The filters are applied server-side
and do not require loading all records into the browser.

The read-only endpoint **GET /api/jobs?limit=100&offset=0** returns recent
execution records (maximum 200 per request), collection health/timestamps, total
matching records and the total last-observed-running count. Optional `q` (literal
substring, maximum 200 characters) and `state` (`all`, `observed_running`,
`worker_exited`) parameters filter results.
The records include runner identity, worker PID, process creation time, first
and last observation, and the time at which the worker was first observed gone.
`observed_running` means last observed running; `worker_exited` means the worker
was absent in a later successful process observation. Neither state is a
GitHub-confirmed job result. Workflow names, branch, step details,
authoritative conclusions and log archives are later phases. Jobs that start and finish between polls
or before installation are not reconstructed from process observations.
If the collector is unavailable, the API identifies stale/partial data.

Storage is private to the local service/user and outside release folders:

- Managed Windows: `C:\ProgramData\GitHubRunnerDashboard\data\jobs.sqlite`
- Managed Ubuntu: `/opt/github-runner-dashboard/data/jobs.sqlite`
- Manual Windows: `%LOCALAPPDATA%\GitHubRunnerDashboard\jobs.sqlite`
- Manual Ubuntu: `${XDG_STATE_HOME:-$HOME/.local/state}/GitHubRunnerDashboard/jobs.sqlite`

Set `DASHBOARD_DATA_DIR` to an absolute, private writable directory before
server startup to override the location. Do not place this archive in the
source checkout or share one database across VMs. Metadata is retained
indefinitely in Phase 1, so monitor disk use; later phases implement log
retention and storage quotas. Keep the dashboard loopback-only as before.

**Upgrading:** use Node.js 22.13 or later with built-in SQLite available,
including the machine-wide executable used by the installed supervisor.
Verify with `node -e "require('node:sqlite')"` before deploying. A Node.js 20
installation must be upgraded. Existing supervisors already pass the
release commit and launch from a versioned directory, so the new collector
can locate its persistent data directory without reinstalling the supervisor.

## Local runner diagnostics (Phase 3)

The **Runner diagnostics** panel automatically archives supported local runner
and worker diagnostic events. Open a file to search event text, page through
results and download its archived contents. Job details link to the same runner's
diagnostics; the link does **not** assert that a diagnostic file belongs to the
selected execution. Local diagnostic files are not workflow console logs and
do not establish an authoritative GitHub job conclusion.

The collector independently polls every five seconds using installation paths of
unambiguously attributed local Runner.Listener processes (Linux executable link
or Windows CIM executable path). It only reads regular, single-link
`_diag/Runner_YYYYMMDD-HHMMSS-utc.log` and
`_diag/Worker_YYYYMMDD-HHMMSS-utc.log` files. It refuses symlink/junction
paths whose real path differs, skips credential/configuration files, and does
not accept arbitrary HTTP paths. Stopped or inaccessible runner installations,
ambiguous attribution, unrecognized formats, and files that disappeared before
collection can be missing. Collection health identifies incomplete discovery.

Default archival mode retains recognized timestamps, severity and normalized
event categories only; arbitrary message text and continuation lines are not
retained. Credential-like messages are replaced by omission markers. A trusted
local administrator may opt in to **redacted details** by setting
`DASHBOARD_DIAGNOSTIC_DETAILS=1` in the dashboard process environment before
restart. Recognizable credential-like messages, URLs, quoted values and long
token-like strings are omitted, but no redaction system can guarantee removal
of all unknown secrets. Keep this mode local and private. Toggling back to
default hides detailed archives rather than exposing them in summary mode.
Files and search results are rendered as text, not HTML.

The separate `diagnostics.sqlite` archive lives under the same stable private
data directory as `jobs.sqlite`. No migration or supervisor reinstall is
required for default mode. Collection is incremental, with durable source
cursors. It reads at most sixteen 64 KiB chunks per poll and archives at most
2 MiB of sanitized text per source file; a capped or truncated source is
marked limited. Long lines without a newline may be skipped. The archive
retains up to 4,096 recent source records, evicting older records when newer
ones arrive. Expired records are removed and quota victims retired rather than
continually imported again. Restarting does not
reconstruct unavailable files or unobserved output.

- `DASHBOARD_LOG_RETENTION_DAYS`: 365 by default (1–3650).
- `DASHBOARD_LOG_MAX_BYTES`: 5,000,000,000 by default (1 MiB–5 GB).
  SQLite page-count limits constrain new database growth; a 75% text budget
  reserves space for overhead. SQLite may retain freed pages for reuse, and
  its temporary rollback journal requires additional disk headroom. Reducing
  the limit does not shrink an existing database automatically.
- Local read-only endpoints: `GET /api/logs` (optional runner, limit and offset),
  `GET /api/logs/<opaque-id>` (optional q, limit and offset), and
  `GET /api/logs/<opaque-id>/download`. No source filesystem path is returned.

Optional GitHub-confirmed workflow metadata and completed console analysis are described below. Local runner archives still cannot establish exact worker-to-GitHub-job association. Verify that the collector has
read access under each existing unprivileged supervisor account; do not grant
administrator/root privileges to the dashboard or widen ACLs indiscriminately.

## Intelligent diagnostics (Phase 4A)

The **Diagnostic findings** panel classifies explicit local error signatures
(storage exhaustion, memory allocation, permissions, DNS, connection failures,
runner session conflicts, dependency conflicts, reported test failures, nonzero exit codes, and release-tag mismatch when present). Each finding
shows a fixed safe explanation, suggested next action, runner, event count,
number of source files, last recorded timestamp and an evidence link. Events
are grouped by runner and finding type, not by job. The latest host observation
also highlights memory usage of 90% or more and stopped/attention services.
An observed signal is not proof of the ultimate cause or of a GitHub job failure.

The dashboard classifies recognized warning/error messages at collection time,
after the sensitive-message check, storing a fixed signature instead of the
message (including in opt-in detail mode). No raw message values are added to
safe archives. Previously archived generic error summaries remain unclassified;
expired or discarded details cannot be recovered. The report is read-only,
covers at most the 12 most recently modified archived files (up to 2 MiB each),
and lists at most 30 archive findings. Limited captures and collection status
are shown; historical findings do not imply ongoing failures. No findings does
not imply successful jobs or a healthy VM. The panel refreshes every 15 seconds
when auto-refresh is enabled; Analyze refreshes it on demand.

Local endpoint: `GET /api/diagnostics`. It returns fixed diagnostic explanations,
counts, opaque source IDs, coverage metadata and the latest host observations.
Recommendations are advisory only; no scripts, restarts, cleanup, or deployment
actions are executed by the diagnostic engine. Optional workflow console analysis and authoritative GitHub job outcomes are described below; longitudinal performance trends remain later work.

## Optional GitHub workflow enrichment (Phase 4B)

The local dashboard still works without network access or credentials. To see
authoritative GitHub workflow/job/step status, conclusions, run ID and current
attempt, branch or tag, commit, associated PR numbers and runner assignment,
create a private `github.json` in the same stable data directory as
`jobs.sqlite`:

- Managed Windows: `C:\ProgramData\GitHubRunnerDashboard\data\github.json`
- Managed Linux: `/opt/github-runner-dashboard/data/github.json`
- Manual mode: the normal platform-specific data directory (or
  `DASHBOARD_DATA_DIR` if set).

Example (replace repository, numeric GitHub runner ID(s), and local identity
with the values for **this VM**):

```json
{
  "repositories": [
    {
      "repository": "Spaz-Industries/GitHub-Runner-Dashboard",
      "runners": [
        {
          "githubRunnerId": 6,
          "localRunnerId": "actions.runner.Spaz-Industries.Vyper-Build"
        }
      ]
    }
  ]
}
```

Find the local identity in Local runners or Job history > Details. To find
the numeric GitHub runner ID, inspect the JSON for a known job on that VM at
`https://api.github.com/repos/OWNER/REPO/actions/jobs/JOB_ID` (the `runner_id`
field). Verify `runner_name` against your installation before writing the
mapping. Repeat for each local runner and repository, up to four repositories
and 16 mappings per repository. IDs are matched exactly, never by similar
runner names, timestamps or PID. These are **administrator-configured**
assignments, not automatic proof of a particular local execution's identity.
Incorrect mappings can display jobs from a different VM; do not configure them.
For each deployment VM, configure its own mappings, not those of the other VM.

For public repositories, omit the token (recommended). For private repositories
an optional top-level `"token"` string may hold a dedicated fine-grained
personal access token restricted to the selected repositories, with read-only
Actions permission and automatically granted read-only metadata. See the
[GitHub jobs API](https://docs.github.com/en/rest/actions/workflow-jobs)
for permissions. **The runner and dashboard currently share a service
identity. Any workflow executing as that account could read a configured
token. Do not configure a token on a VM that executes untrusted workflows.**
Prefer public unauthenticated mode; for private repositories, use only trusted
workloads, restrict filesystem ACLs to the service account and administrators,
and rotate/revoke credentials if exposed. Never put a token in the repository,
release, terminal command history, or GitHub workflow, and never reuse runner
registration credentials. The dashboard does not read runner credentials.

Restart the dashboard supervisor/task after creating or changing the private
file, or restart your manually launched Node process. No reinstall is needed.
A malformed config disables only optional GitHub monitoring. The background
collector queries the five most recent runs per repository and up to two
50-job pages for each run's latest attempt, every 30 minutes unauthenticated
or five minutes authenticated. The view refreshes from that cached snapshot;
Refresh view does not force another GitHub query. The report labels sample
limits and stale or failed queries. Rate-limit headers and Retry-After are
honored; a failed query retains the last successful snapshot in memory.
Queued jobs with no assigned runner ID and jobs not present in the sample
are not shown. The local worker history remains independent and persistent.

Select a GitHub job's Details to inspect its steps, then **Analyze completed
log** to retrieve at most the first 2 MiB of its completed console output.
The dashboard follows only recognized HTTPS signed-log destinations without
sending the API token. It displays fixed error signatures, confidence and
recommendations, not raw log lines. Unannotated signatures can be echoed
commands and are explicitly marked for investigation. Open the exact job in
GitHub for full console evidence. The 30 most recently analyzed results are
cached in memory; the remote metadata and safe console findings are not a
durable GitHub log archive and are lost on restart. Logs unavailable due to
retention or permissions remain unavailable. No actions are taken against
GitHub or the runner.

Read-only endpoints: `GET /api/github/jobs` and
`GET /api/github/diagnose?job=ENCODED_JOB_KEY` (only known, completed mapped
jobs from the cached snapshot and only one analysis at a time, with cooldown).
The API does not expose the configured token, source paths, signed URLs or
raw console bytes. No workflow or deployment changes are required.

## Utilization & trends

The **Utilization & trends** panel summarizes local runner utilization,
observed local worker durations, and (when optional GitHub enrichment is
configured) GitHub-confirmed success/failure rates and job durations per
repository and mapped runner over selectable **24h**, **7d**, and **30d**
windows with optional runner filtering.

- **Local observations vs. GitHub outcomes:** Local utilization merges
  overlapping observed worker intervals clipped to the selected window, and
  local durations (`avg`, `median/p50`, `p95`) measure observed worker process
  lifetime from `jobs.sqlite` (`first_seen_at` to `exit_observed_at`). Local
  worker exits are never treated as GitHub pass/fail outcomes.
- **Optional GitHub trends:** When `github.json` is configured, confirmed job
  conclusions (`success`, `failure`, `cancelled`, `other`) and GitHub job
  durations are aggregated per repository and per mapped runner from the
  bounded recent-run snapshot. Sample limits and unconfigured states are
  labelled explicitly.
- **Read-only endpoint:** `GET /api/trends?window=24h|7d|30d&runner=FILTER`
  returns bounded JSON analytics with no network calls triggered on page load.

## Tests

```shell
npm test
```

Uses the built-in Node test runner. Tests cover multiple independent runner
services, Windows/Linux process fixtures, stopped/failed/unknown states, unmanaged
listeners, service parsing, the read-only HTTP API, and refresh coalescing, worker identity, SQLite persistence, background collection,
partial observations, job API filtering/pagination and history UI behavior.

The Linux process/service-query fallback and server startup were exercised in
a Linux container. Actual Windows CIM and live systemd-host integration still
require verification on the runner VMs.

## Project layout

```text
src/status.js      OS-specific service discovery and pure runner classification
src/server.js      Local HTTP server and cached read-only status/job endpoints
src/jobs.js        Background worker execution collector and SQLite storage
src/logs.js        Bounded local diagnostics collection, sanitization and archive
src/diagnostics.js Rule-based safe findings, evidence aggregation and host checks
src/github.js      Optional, bounded GitHub read-only enrichment
src/trends.js      Local utilization, duration and optional GitHub outcome trends
public/            HTML, CSS, JavaScript dashboard (no external resources)
test/              Automated Node.js tests
```

## CI/CD - automatic VM deployment

Ordinary code changes run tests; YAML-only changes do not automatically trigger
CI. Public pull requests run on disposable GitHub-hosted runners. Trusted main
and validated version-tag builds use your configured self-hosted Windows and Ubuntu
runners, including a live detection test that requires the current Actions worker
to be attributed to its own runner service.

New `v<version>` tags on commits reachable from `main` trigger CD only after both
platforms' quality checks pass. The Git release tag (`vX.Y.Z`) is the single
source of truth for the deployed version; `deploy.mjs` stamps the staged
`package.json` copy at deploy time so no separate version-bump commit is needed.
Protect `main` and restrict version-tag creation/update/deletion to trusted
maintainers. The public repository must be permitted to use only the intended
self-hosted runner group. Set repository/organization variables `WINDOWS_RUNNER`
and `LINUX_RUNNER` to JSON label arrays selecting the respective VM if necessary.
With one Windows and one Linux VM, the default OS labels suffice; if multiple
VMs share the same labels, assign unique labels and extend the deployment matrix
to target each physical VM.

### One-time bootstrap (before the first tag)

Complete the [bare OS setup](#bare-os-setup-windows-or-ubuntu) on each VM,
including the machine-wide Node.js/npm installation. If you have not cloned
the repository yet, clone it on both VMs:

```bash
git clone https://github.com/Spaz-Industries/GitHub-Runner-Dashboard.git
cd GitHub-Runner-Dashboard
```

**Windows:** use an elevated Windows PowerShell and run:

```powershell
.\scripts\install-windows.ps1 -NodePath "C:\Program Files\nodejs\node.exe"
```

This creates `C:\ProgramData\GitHubRunnerDashboard` and a startup scheduled
task named **GitHub Runner Dashboard** running as the existing, unprivileged
NETWORK SERVICE identity (the default on the Vyper-Build VM). The Node executable
must be accessible to NETWORK SERVICE. If your runner uses a different account,
the bootstrap stops rather than granting broader permissions. Use a matching
non-admin task identity and directory ACL in that case. For a different Node
installation path, provide its actual absolute path.

**Ubuntu Linux:** identify the actual user of the runner service:

```bash
systemctl list-units --type=service --all 'actions.runner.*.service'
systemctl show -p User --value 'EXACT-RUNNER-UNIT.service'
```

Then substitute that non-root user in:

```bash
sudo bash scripts/install-linux.sh RUNNER_SERVICE_USER "$(command -v node)"
```

This installs an unprivileged systemd supervisor at
`/opt/github-runner-dashboard`, enabled at boot. Both bootstrap scripts are
administrator operations performed once locally, not inside CI. Supervisors are
idle until the first release is deployed; port 8787 must be available.

### Deploy a version

Once both supervisors are installed, update your local `main` and push an
annotated semantic version tag (`vX.Y.Z`):

```bash
git switch main
git pull --ff-only
git tag -a v1.7.0 origin/main -m "GitHub Runner Dashboard v1.7.0"
git push origin v1.7.0
```

The deployment jobs run on the target VMs themselves with no SSH or additional
credentials. Each copies the verified source commit into its own immutable
versioned runtime directory (`releases/vX.Y.Z-<commit>`) outside the Actions
checkout, stamps the tag version into the staged `package.json`, atomically
switches `active.json`, and waits for the supervisor to restart the Node
process. `deploy.mjs` verifies `/healthz` (exact version and commit) and all
read-only API/UI endpoints and security headers via `verifyReleaseEndpoints`.
A failed verification restores the previous `active.json` pointer and confirms
rollback health when possible. Existing published version/commit pairs are not
overwritten; downgrades are refused. Old release directories are retained for
recovery. A tag retry can recover a failed deployment on one VM; the two VMs
update independently rather than as a distributed atomic transaction.

The dashboard listens on **http://127.0.0.1:8787** on each VM.
The header displays the running release version and abbreviated deployed commit
from the server’s uncached `/healthz` endpoint. Hover over the stamp to see the
full commit. Auto-refresh or the Refresh button rechecks the version, and a
missing deployment commit or unavailable endpoint is explicitly labelled. It remains running
after Actions exits and restarts at VM boot. Supervisor changes require an
administrator to refresh the bootstrap files/restart the OS-managed supervisor.
Do not also start a manual instance on that port.

For subsequent releases, merge your PR to `main` and push the next `vX.Y.Z` tag
pointing to `origin/main` — no `package.json` version-bump commit is required.
The live deployment status is available in GitHub Actions; the versioned source
remains available under Git tags.

## Operations, verification & rollback runbook

### Verify a running VM instance

Run the cross-platform endpoint and security-header check locally on either VM:

```bash
npm run verify
```

This checks `/healthz` (matching `active.json` when bootstrapped), `/api/status`,
`/api/jobs`, `/api/logs`, `/api/diagnostics`, `/api/github/jobs`,
`/api/trends?window=7d`, `/`, security headers (`CSP`, `no-store`, `nosniff`,
`no-referrer`), and read-only method enforcement (`POST /api/status` → `405`).

### Persistent data layout & upgrade/rollback safety

All durable state lives in `<deployRoot>/data`, outside versioned release
directories (`<deployRoot>/releases/vX.Y.Z-<commit>`):

- **Windows:** `C:\ProgramData\GitHubRunnerDashboard\data\`
- **Ubuntu:** `/opt/github-runner-dashboard/data/`

Files stored there (`jobs.sqlite`, `diagnostics.sqlite`, and optional `github.json`)
are untouched by upgrades, restarts, and rollbacks. Back up this directory
before major OS maintenance if long-term history retention is required.

### Manual rollback

Automated CI/CD refuses downgrades by design. To manually roll back to a
previously retained release on a VM:

1. Inspect retained releases under `<deployRoot>/releases/` (each directory is
   named `vX.Y.Z-<commit>`).
2. Atomically replace `<deployRoot>/active.json` with the target release
   pointer (`{"version":"X.Y.Z","commit":"<sha>","directory":"vX.Y.Z-<sha>"}`).
3. Wait ~5 seconds for the supervisor to reconcile, then run `npm run verify`
   to confirm `/healthz` reports the rolled-back version and commit and all
   endpoints pass with existing SQLite data intact.

### Service management & troubleshooting

- **Windows Scheduled Task:** `Get-ScheduledTask -TaskName "GitHub Runner Dashboard"` /
  `Restart-ScheduledTask` (runs as `NETWORK SERVICE`). Verify port `8787` with
  `Get-NetTCPConnection -LocalPort 8787`.
- **Ubuntu systemd service:** `sudo systemctl status github-runner-dashboard` and
  `journalctl -u github-runner-dashboard -n 100 --no-pager`.
- **Port 8787 conflict:** Ensure no manual `node src/server.js` process is
  running alongside the OS supervisor.
- **GitHub enrichment rate-limited or stale:** Confirm `github.json` syntax in
  the data directory and check `nextAllowedAt` in `GET /api/github/jobs`; local
  runner status, job history, diagnostics, and local trends continue unaffected.
