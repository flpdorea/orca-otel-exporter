# Configuration

How the plugin is installed and approved, its settings, how it sends, and the status bar item that shows whether exports get through. What it sends is in [signals.md](signals.md); the privacy settings in detail are in [privacy.md](privacy.md).

## Install and approval

Orca knows it as `flpdorea.otel-exporter`: plugin ids that start with `orca-` are reserved for Orca's official catalog, so the id differs from the repository's name.

The plugin runs code in Orca (the `trusted-worker` profile), so Orca refuses to enable it until you approve it. The command prints the access it asks for and a fingerprint; run it again with `--approve <fingerprint>` once you have read them. Each new version needs a new approval.

Every release also carries the same files as a zip, with its SHA-256 and a [build provenance attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations): `gh attestation verify orca-otel-exporter-<tag>.zip --repo flpdorea/orca-otel-exporter` checks it was built by this repository's release workflow from that tag.

## Settings

Under the plugin in Orca's Settings:

| Setting | Default | What it does |
|---|---|---|
| OTLP endpoint | `http://127.0.0.1:4318` | Base URL of an OTLP/HTTP receiver; `/v1/logs`, `/v1/metrics` and `/v1/traces` are appended. |
| Logs endpoint, Metrics endpoint, Traces endpoint | empty | A full URL for that signal, used as given (like `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`), for backends that take each signal at its own address. Empty sends the signal to the OTLP endpoint plus `/v1/<signal>`. |
| Export logs, Export metrics, Export traces | on | Turns a signal off: it is neither queued nor sent. Turning metrics off also stops the `orca.exporter.up` heartbeat that alerts rely on. |
| Compression | `none` | `gzip` compresses request bodies (`Content-Encoding: gzip`), which saves bandwidth to a remote backend. |
| Resource attributes | empty | Extra attributes on everything sent, as `key=value` pairs separated by commas (the `OTEL_RESOURCE_ATTRIBUTES` format). |
| Export interval | 15 seconds | How often queued logs, spans and a metrics snapshot are sent (5 to 300). |
| Only these projects, Leave out projects | empty | Comma-separated globs of projects to export, or never to export; see [Privacy](privacy.md). |
| Project names; Branch and workspace names | Send as they are | `Hash` or `Leave out`; see [Privacy](privacy.md). |
| Poll the Orca CLI for bots and automations | off | Runs Orca's own CLI on a timer to learn which bot each workspace is under and how automation runs end, which Orca's plugin API does not offer yet. It adds `orca.bot` to agents' signals and the bot and automation metrics; see [Bots and automations](signals.md#bots-and-automations) for what it reads and its limits. A [defaults file](#defaults-file) can turn it on outside the app. |
| CLI polling interval | 60 seconds | How often the CLI is read when polling is on (30 to 3600). Each cycle starts the CLI four times or more; a cycle still running when the next is due is skipped. |

Every signal carries the resource attributes `service.name=orca`, `service.version`, `host.name`, `service.instance.id` (the host name too, so Prometheus tells two Orca hosts apart) and `user.name` (the operating system user Orca runs as), plus the ones you set, which win.

When the receiver is unreachable or answers 408, 429 or 5xx, logs and spans wait in a queue of at most 1000 each, oldest dropped first, and go out on the next flush that works. Another 4xx means the receiver will never take that batch, so it is dropped. Metrics are cumulative, so the next snapshot covers a missed one. When Orca stops the plugin, it sends what is left within Orca's two-second limit.

## Defaults file

Orca has no way yet to set a plugin's settings outside the app, which a setup that configures its machines declaratively needs to turn CLI polling on. Until Orca has one, the plugin reads defaults for the two polling settings from a JSON file, `otel-exporter.json` in Orca's user data folder (the folder Orca gives the plugin as `ORCA_USER_DATA_PATH`; `~/.config/orca` on Linux unless Orca was started with another):

```json
{ "pollCli": true, "pollIntervalSeconds": 60 }
```

| Key | Type | Stands in for |
|---|---|---|
| `pollCli` | `true` or `false` | Poll the Orca CLI for bots and automations |
| `pollIntervalSeconds` | number, 30 to 3600 (clamped) | CLI polling interval |

Both keys are optional, and no other setting is read from the file.

- **The app wins.** A value from the file is used only while that setting was never changed in Orca's Settings. Once you set it there, on or off, the file no longer counts for it.
- **Settings does not show it.** A setting never changed in the app shows there as off, or empty, also while the file turns it on. The plugin's log (`orca plugin logs flpdorea.otel-exporter`) says whether it polls and how often.
- **Read at startup and when a setting changes**, not on every poll: after editing the file, restart Orca or disable and enable the plugin.
- **A broken file never stops the plugin.** No file is normal. A file that cannot be read, is not a JSON object or has a value of the wrong type is ignored, in whole or for that value, and the log says so once, without anything the file holds.

## Headers and API keys

For a backend that needs an API key, open the **OTel Exporter** panel in Orca and enter the headers as `name=value` pairs separated by commas, the `OTEL_EXPORTER_OTLP_HEADERS` format (values URL-encoded, such as `authorization=Bearer%20<token>`). They go with every request to every endpoint.

The headers are kept in Orca's encrypted plugin secrets, not in Settings: the panel never shows them again, only their names, and the plugin never logs them. Where Orca has no OS keyring to encrypt them (some Linux setups), the panel refuses to save them; send through a local Collector that holds the key instead. Credentials in the endpoint URL do not work.

## Health in Orca

An **OTel** item in Orca's status bar shows whether exports get through:

| Item | Meaning |
|---|---|
| Green | The last export worked; the tooltip names the receiver and the time. |
| Yellow, warning | The last export failed and is retried on the next flush; the tooltip has the error. Also shown while exports wait for the OS keyring to give the headers. |
| Red, error | Exports have failed for 5 minutes or more. |
| Neutral, paused | Every signal is turned off. |

After 5 minutes of failures Orca shows a notification, repeated at most once an hour while they last, and one more when exports work again. The status bar and notifications exist only in Orca's desktop app; on `orca serve`, the plugin's log says when exports fail and when they work again. Tooltips and notifications name receivers by origin only, never their path or query.
