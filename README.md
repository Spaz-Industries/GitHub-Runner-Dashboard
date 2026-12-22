# GitHub Runner Dashboard

A small, read-only, cross-platform Node.js dashboard for the VM that hosts GitHub
Actions runners. It has no third-party runtime dependencies, requires no GitHub
token, stores no credentials, and makes no network calls to GitHub.

## Run

Install Node.js 20 or later (a currently supported LTS release is recommended).
Copy or clone this directory onto the runner VM. From the project directory:

```shell
npm start
```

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
job logs, command lines, or credentials are read.

A standard user should normally be able to query systemd/processes or Windows
CIM. If your host restricts access, the dashboard reports partial data instead of
pretending the runner is offline. It is intended for Windows service installations
and Linux distributions using systemd. On other Linux init systems, only live
listener processes may be detected.

## Tests

```shell
npm test
```

Uses the built-in Node test runner. Tests cover multiple independent runner
services, Windows/Linux process fixtures, stopped/failed/unknown states, unmanaged
listeners, service parsing, the read-only HTTP API, and refresh coalescing.

The Linux process/service-query fallback and server startup were exercised in
a Linux container. Actual Windows CIM and live systemd-host integration still
require verification on the runner VMs.

## Project layout

```text
src/status.js      OS-specific service discovery and pure runner classification
src/server.js      Local HTTP server and cached read-only status endpoint
public/            HTML, CSS, JavaScript dashboard (no external resources)
test/              Automated Node.js tests
```

## CI/CD — automatic VM deployment

Ordinary code changes run tests; YAML-only changes do not automatically trigger
CI. Public pull requests run on disposable GitHub-hosted runners. Trusted main
and validated version-tag builds use your configured self-hosted Windows and Ubuntu
runners, including a live detection test that requires the current Actions worker
to be attributed to its own runner service.

New `v<version>` tags on commits reachable from main trigger CD only after both
platforms' quality checks pass. The version must exactly match `package.json`.
Protect main and restrict version-tag creation/update/deletion to trusted
maintainers. The public repository must be permitted to use only the intended
self-hosted runner group. Set repository/organization variables `WINDOWS_RUNNER`
and `LINUX_RUNNER` to JSON label arrays selecting the respective VM if necessary.
With one Windows and one Linux VM, the default OS labels suffice; if multiple
VMs share the same labels, assign unique labels and extend the deployment matrix
to target each physical VM.

### One-time bootstrap (before the first tag)

Install Node.js 20+ machine-wide on each VM (current LTS recommended). Clone the
repository on both VMs:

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

Once both supervisors are installed, update your local main and push the first
version tag:

```bash
git switch main
git pull --ff-only
git tag -a v1.0.0 -m "GitHub Runner Dashboard v1.0.0"
git push origin v1.0.0
```

The deployment jobs run on the target VMs themselves with no SSH or additional
credentials. Each copies the verified source commit into its own versioned
runtime directory outside the Actions checkout, atomically switches the active
pointer, and waits for the supervisor to restart the Node process. The job checks
`/healthz` for the exact application version and commit. A failed health check
restores the previous pointer and verifies rollback when possible. Existing
published version/commit pairs are not overwritten; downgrades are refused.
Old release directories are retained for recovery. A tag retry can recover a
failed deployment on one VM; the two VMs update independently rather than as a
distributed atomic transaction.

The dashboard listens on **http://127.0.0.1:8787** on each VM. It remains running
after Actions exits and restarts at VM boot. Supervisor changes require an
administrator to refresh the bootstrap files/restart the OS-managed supervisor.
Do not also start a manual instance on that port.

For subsequent releases, bump `package.json` in a normal code change, merge,
and push its new version tag. The live deployment status is available in GitHub
Actions; the versioned source remains available under Git tags.
