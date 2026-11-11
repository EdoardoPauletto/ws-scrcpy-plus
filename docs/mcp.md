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
| `screenshot` | PNG of the main display, scaled down (`max_size`, default 1024) |
| `get_ui` | Elements on screen from the accessibility tree, with their center in device pixels |
| `tap` | Tap or long press at `x`,`y`, or on the element with a given `text` |
| `swipe` | Swipe between two points, or in a `direction` |
| `type_text` | Type ASCII text in the focused field, optionally followed by Enter |
| `press_key` | Android key by name: `HOME`, `BACK`, `ENTER`, `VOLUME_UP`… |
| `list_apps` | Launchable apps: name and package |
| `launch_app` / `stop_app` | Start / force-stop an app by package |
| `open_url` | Open a web page or a deep link |
| `app_link` | URL of the web interface (or of the [shareable link](/README.md#shareable-stream-links) of an app) to hand over to a person |
| `logcat` | Last lines of the Android log, by app / priority / regular expression |
| `shell` | Any `adb shell` command (can be removed: `mcp.shell: false`) |

`device` is optional in every tool when a single device is connected.
Coordinates are always device pixels; the text returned with a screenshot gives
the factor between image and device coordinates.

Every tool call is logged by the server (`[MCP] tap {"text":"OK"} (412 ms)`).

## Limits

* Android only, main display only: `screenshot` and `get_ui` do not see the
  [virtual displays](/README.md#new-virtual-display).
* `get_ui` takes 2-3 s and fails while the screen keeps changing (video, games).
* `type_text` is ASCII only (limit of the Android `input` command).
* Screens flagged as secure (banking apps, DRM video) come out black.
* A lock screen with PIN, pattern or biometrics has to be unlocked by a person.

## Security

The MCP endpoint gives the same power as the web interface (which already has a
remote shell and no authorization): **anybody who can reach it controls the
devices**. Hence:

* it is opt-in;
* set a token as soon as the server is reachable by anything you do not trust;
* requests coming from web pages of other origins are rejected (the `Origin`
  header must match the host), so a site opened in a browser of your network
  cannot drive the devices;
* an agent acts on a real device with your accounts: what it reads on screen
  (web pages, messages, notifications) may try to instruct it. Keep the human
  approval of your MCP client on for the tools that act (`tap`, `type_text`,
  `shell`…), and prefer a spare device or a secondary user for unattended runs.
