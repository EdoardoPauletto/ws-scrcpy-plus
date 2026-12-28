# MCP server (AI agents)

ws-scrcpy can expose the connected Android devices to AI agents through the
[Model Context Protocol](https://modelcontextprotocol.io): an agent (Claude
Code, Claude Desktop, any MCP client) lists the devices, looks at the screen,
taps, types, starts apps and reads the logs, while a person can watch the same
device live in the web interface.

The endpoint is part of the node.js server (no extra process, no extra
dependency): `POST <pathname>mcp`, Streamable HTTP transport, stateless.

## Enable

Disabled by default. Either set the environment variable

```shell
WS_SCRCPY_MCP=1                  # docker-compose.yml passes it through
WS_SCRCPY_MCP_TOKEN=some-secret  # optional, see "Security"
```

or add to the [configuration file](/config.example.yaml):

```yaml
mcp:
  enabled: true
  token: some-secret  # optional
  shell: true         # optional, false removes the "shell" tool
```

The server logs `[MCP] Endpoint: /mcp (...)` on startup.

## Connect a client

Claude Code:

```shell
claude mcp add --transport http ws-scrcpy http://<host>:8000/mcp
# with a token
claude mcp add --transport http ws-scrcpy http://<host>:8000/mcp \
    --header "Authorization: Bearer some-secret"
```

Any other client: a "Streamable HTTP" server at `http://<host>:8000/mcp`.
Clients that only speak stdio can use a bridge such as `npx mcp-remote <url>`.

Behind HTTPS with a self-signed certificate the client must trust it (for
node.js clients such as Claude Code: `NODE_EXTRA_CA_CERTS=/path/to/cert.pem`).

## Tools

| Tool | What it does |
| --- | --- |
| `list_devices` | Devices known to the server: serial, model, state, Android version |
| `device_status` | Screen size, screen on/off, locked, focused app, battery |
| `wake_up` | Turns the screen on and dismisses a lock screen without PIN |
| `screenshot` | PNG of a display, scaled down (`max_size`, default 1024) |
| `get_ui` | Elements on the main display from the accessibility tree, with their center in pixels |
| `wait_for` | Waits until an element with a text is (or is no longer) on the main display |
| `tap` | Tap or long press at `x`,`y`, or on the element with a given `text` |
| `swipe` | Swipe between two points, or in a `direction` |
| `type_text` | Type text in the focused field (non-ASCII text is pasted), optionally followed by Enter |
| `press_key` | Android key by name: `HOME`, `BACK`, `ENTER`, `VOLUME_UP`… |
| `list_apps` | Launchable apps: name and package |
| `launch_app` / `stop_app` | Start / force-stop an app by package |
| `open_url` | Open a web page or a deep link |
| `list_displays` | The main display and the virtual ones |
| `open_virtual_display` / `close_virtual_display` | A display of its own for the agent, see below |
| `app_link` | URL of the web interface (or of the [shareable link](/README.md#shareable-stream-links) of an app) to hand over to a person |
| `logcat` | Last lines of the Android log, by app / priority / regular expression |
| `shell` | Any `adb shell` command (can be removed: `mcp.shell: false`) |
| `record_macro`, `save_macro`, `run_macro`, `list_macros`, `get_macro`, `delete_macro`, `macro_<name>` | [Macros](#macros), see below |

`device` is optional in every tool when a single device is connected.
Coordinates are always pixels of the display; the text returned with a
screenshot gives the factor between image and display coordinates.

Every tool call is logged by the server (`[MCP] tap {"text":"OK"} (412 ms)`).

## Working in the background: virtual displays

`open_virtual_display` creates a [virtual display](/README.md#new-virtual-display)
(optionally starting an app on it) and returns its id; `screenshot`, `tap`,
`swipe`, `type_text`, `press_key`, `launch_app` and `open_url` then take it as
`display`. The agent works there while the screen of the phone shows something
else, and a person keeps using it.

The server connects to the scrcpy WebSocket server of the device like a browser
does: input goes through the scrcpy control channel, and a screenshot is the
last picture of the H.264 stream, decoded on the server by the Broadway decoder
(WebAssembly) already shipped for the browser player.

* A display opened with `app` is the one of the shareable link of that app
  (`<server>/<device>/<package>`): open the link to watch the agent, or let the
  agent join the display you opened.
* The display lives as long as the agent uses it: it is destroyed by
  `close_virtual_display`, or after 30 minutes without activity.
* The device must be awake (not necessarily showing the app): the displays of
  a sleeping device are black. A display opened by an agent keeps the device
  awake.
* Only screenshots see a virtual display: `get_ui`, `wait_for` and `tap` by
  text use the Android accessibility dump, which covers the main display only.
* The on-screen keyboard of a field focused on a virtual display pops up on the
  screen of the phone (Android default for virtual displays).

## Watching and stopping the agents

When the MCP endpoint is enabled, the web interface shows a banner while an
agent is at work ("Agent on Pixel-7: tap "Settings"") with a **Stop** button,
on the device list and on every stream. On the stream of the display the agent
acts on, its taps and swipes are drawn over the video.

**Stop** makes the server refuse every tool that acts (and abort the running
macros) until somebody presses **Resume**; the tools that only look keep
working, and the agent is told why. There is no way for an agent to resume.

The same over HTTP: `GET api/agent/events` (server-sent events), `GET
api/agent/state`, `POST api/agent/stop`, `POST api/agent/resume`.

## Macros

A macro is what an agent did once, saved as a list of tool calls and replayed
without a model in the loop: seconds instead of minutes, no tokens, and the
same result every time. It turns a screen flow of an app that has no API into
something that can be called.

1. `record_macro`, then the agent performs the task: every successful call of a
   tool that acts (and `wait_for`) becomes a step.
2. `save_macro` with a name and a description. `parameters` turn a value used
   while recording into an argument: `{"name": "query", "value": "battery"}`
   replaces every `battery` in the steps with the placeholder `{{query}}`.
   `result` chooses what a run returns: the elements on screen at the end
   (`ui`, default), a `screenshot`, or `none`.
3. Run it:
   * `run_macro` (any agent, right away);
   * its own tool `macro_<name>`, listed with its parameters when a client
     connects;
   * plain HTTP, for home automation, cron jobs and scripts:

```shell
curl -X POST http://<host>:8000/api/macros/<name>/run \
    -H 'Content-Type: application/json' -d '{"query": "wifi"}'
# {"ok": true, "text": "…", "image": "<base64 PNG, for result: screenshot>"}
curl http://<host>:8000/api/macros   # the macros and their parameters
```

The HTTP endpoints need the bearer token when one is set.

Good to know:

* A replay does not look before acting. Steps that tap by `text` wait up to
  10 s for the element; steps that tap coordinates only wait `step_delay_ms`.
  Prefer `text` and `wait_for` while recording, and start from a known state
  (`stop_app` then `launch_app`).
* When a step fails the run stops and says which one. `get_macro` returns the
  steps as JSON; `save_macro` with `steps` saves a corrected list.
* A macro recorded on a virtual display opens its own display at every run and
  closes it at the end: it runs in the background.
* The device is not part of a macro: pass `device` when several are connected.
* Macros are JSON files in `~/.ws-scrcpy/macros` (`mcp.macrosDir`,
  `WS_SCRCPY_MACROS_DIR`); the compose file keeps them in the `macros` volume.

## Limits

* Android only.
* `get_ui` takes 2-3 s, fails while the screen keeps changing (video, games)
  and only sees the main display.
* Screens flagged as secure (banking apps, DRM video) come out black.
* A lock screen with PIN, pattern or biometrics has to be unlocked by a person.
* Screenshots of virtual displays need the H.264 baseline profile: where the
  encoder defaults to another one, the first screenshot switches the stream to it
  (also for the people watching).

## Security

The MCP endpoint gives the same power as the web interface (which already has a
remote shell and no authorization): **anybody who can reach it controls the
devices**. Hence:

* it is opt-in;
* set a token as soon as the server is reachable by anything you do not trust;
* requests coming from web pages of other origins are rejected (the `Origin`
  header must match the host), so a site opened in a browser of your network
  cannot drive the devices;
* the Stop button of the web interface, like the rest of it, is open to anybody
  who can reach the server;
* a macro acts without anybody checking the screen: keep the ones reachable by
  webhook harmless, or set a token;
* an agent acts on a real device with your accounts: what it reads on screen
  (web pages, messages, notifications) may try to instruct it. Keep the human
  approval of your MCP client on for the tools that act (`tap`, `type_text`,
  `shell`…), and prefer a spare device or a secondary user for unattended runs.
