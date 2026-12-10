# MCP Connector — Support & FAQ

This page covers common setup questions and troubleshooting steps for MCP Connector. If you ran into a problem installing the app, enabling the extension, or getting your MCP client to see your Safari tabs, you're in the right place. If you've found a bug or want to request a feature, the best place to report it is [GitHub Issues](https://github.com/hughescr/claude-safari-connector/issues).

---

## Quick setup checklist

If you're setting up for the first time, work through these steps in order:

1. **Put MCP Connector in your Applications folder and launch it.** The app needs to run at least once to register itself with Safari.
2. **Enable the Safari extension.** Open Safari → Settings → Extensions. Find "MCP Connector" in the list and tick the checkbox next to it.
3. **Click "Connect to Claude" in the app's Status tab.** A file picker will appear. Select your Claude config file — `~/.claude.json` for Claude Code, or `~/Library/Application Support/Claude/claude_desktop_config.json` for Claude Desktop. The app will update that file automatically.
4. **Grant Accessibility permission when prompted.** This lets Claude send keyboard and mouse input to Safari. If the prompt doesn't appear, open the app's Permissions tab and click "Open Privacy Settings".
5. **Grant Apple Events for Safari permission when prompted.** This allows the app to communicate with Safari directly. Click Allow in the dialog that appears.
6. **Restart Claude Code or Claude Desktop.** The new tools only appear after a full restart — quit the app completely (Command-Q) and relaunch it.
7. **Try a sample prompt in Claude.** Ask Claude: "list my Safari tabs". If setup worked, Claude will respond with your open tabs.

---

## Common issues

### The Safari extension didn't appear in Settings → Extensions

Safari only discovers extensions that are bundled inside an app that has been launched at least once.

- Make sure you've opened MCP Connector at least once after installing it.
- Restart Safari. Extensions added while Safari is running sometimes don't appear until Safari restarts.
- If you still don't see it, try quitting Safari fully (Command-Q, not just closing windows) and opening it again.
- Check that the app is in your Applications folder. Running it from Downloads or a disk image may prevent Safari from registering the extension.

### I clicked "Connect to Claude" but Claude doesn't see the new tools

The most common cause is that Claude Code or Claude Desktop wasn't restarted after the connection was set up.

1. Quit Claude Code or Claude Desktop fully — use Command-Q, or right-click the Dock icon and choose Quit.
2. Relaunch it.
3. In Claude Code, run `/mcp` to see the list of connected tools. You should see tools with names starting with `mcp__claude-in-safari__`. If they appear, you're all set.

If the tools still don't appear, open the app's Status tab. The "Claude installs" section shows whether the config file was updated correctly. If it shows "Path mismatch", click the "Update path…" button and restart Claude again.

### Can I use a different MCP client (Codex, opencode, Cursor, …)?

Yes. MCP Connector is a standard MCP stdio server, so any MCP client can use it — not just Claude. The one-click "Connect to Claude" button only writes Claude Code and Claude Desktop config files, but other clients work just as well. Add the app's binary to that client's MCP server configuration as a `stdio` server with no arguments. The binary lives at:

```
/Applications/MCP Connector.app/Contents/MacOS/MCP Connector
```

After adding it, restart your client. The `mcp__claude-in-safari__*` tools appear the same way they do in Claude.

### The toolbar button in Safari doesn't open the app

The toolbar button in Safari sends a signal to MCP Connector's running MCP server. If no MCP client session is connected, nothing happens.

- Make sure an MCP client (Claude Code, Claude Desktop, …) has a session open with the `claude-in-safari` server.
- If the app is running but the button still does nothing, check that the extension is enabled in Safari → Settings → Extensions.
- If the extension is disabled, re-enable it and try again.

### Claude says "permission denied" when I ask it to click something

This means the Accessibility permission hasn't been granted (or was denied). Accessibility permission lets the app send real mouse and keyboard input to Safari.

To grant it:

1. Open **System Settings → Privacy & Security → Accessibility**.
2. Find "MCP Connector" in the list. If the toggle is off, turn it on. If it doesn't appear, click the "+" button and navigate to the app in your Applications folder.
3. **Important:** After granting Accessibility, quit MCP Connector completely and relaunch it. macOS caches permission decisions per process — the app must restart before the new permission takes effect.

Keyboard tools (`type`, `key`) will not work without this permission and will always return a permission error. Mouse tools (clicks, scrolling) will fall back to a less reliable method without it — some sites may ignore those fallback clicks.

### Permission status says "Not granted" even after I granted it

macOS stores permission decisions for the specific running process. When you grant a permission, the app needs to restart before it reads the updated decision.

**Quit the app completely and relaunch it.** The permission status in the Permissions tab should update to "Granted" after the relaunch.

If you moved the app (for example, from Downloads to Applications) after granting the permission, macOS may treat it as a different app and you'll need to grant the permission again.

### "Apple Events for Safari" permission was denied — how do I re-enable it?

If you clicked "Don't Allow" when macOS asked whether MCP Connector can control Safari, you can re-enable it in System Settings:

1. Open **System Settings → Privacy & Security → Automation**.
2. Find "MCP Connector" in the list.
3. Make sure the toggle next to "Safari" is turned on.

If "MCP Connector" doesn't appear in that list at all, try using a tool that involves Safari (for example, ask Claude to resize the Safari window). macOS will prompt again, and you'll have a chance to click Allow.

### Some sites don't respond to Claude's clicks

Sites can use techniques to detect whether a click came from a real person or a script. MCP Connector uses two methods to send clicks:

- **Trusted input** — when Accessibility permission is granted and Safari is the active window, clicks are delivered as real OS-level input that the site cannot distinguish from a physical mouse click.
- **Fallback input** — when the trusted path isn't available, clicks are delivered through the page's scripting engine. Some sites check for this and ignore it.

If Claude's clicks aren't landing on a particular site, make sure Accessibility permission is granted (see above), then quit and relaunch the app. With Accessibility permission active and Safari in focus, the trusted input path will be used.

Sites with very aggressive anti-bot protection may still reject input in some circumstances — this is a known limitation.

### Tool calls are timing out

If Claude's tool calls are failing with timeout errors:

- **Check that the Safari extension is still enabled.** It's easy to accidentally disable it in Safari → Settings → Extensions. If it was disabled during a session, tool calls will time out because there's nothing in Safari to respond to them.
- **Restart Claude Code or Claude Desktop.** If the session was running for a long time or the app was restarted mid-session, the connection may have dropped. A full restart re-establishes everything cleanly.
- **Check that MCP Connector's background helper is allowed.** Open System Settings → General → Login Items & Extensions and make sure "MCP Connector" is switched on ("Allow in Background"). The helper starts when your client connects and exits shortly after the last session ends, and it normally has no Dock icon.

### How do I uninstall?

Uninstalling has two parts:

1. **Remove the app.** Drag "MCP Connector" from your Applications folder to the Trash.

2. **Remove the MCP server entry from your Claude config.** The app added itself to your Claude config file when you clicked "Connect to Claude". You'll need to remove that entry manually, otherwise Claude will try to launch a binary that no longer exists each time it starts.

   - For **Claude Code**: open `~/.claude.json` in a text editor and remove the `"claude-in-safari"` entry from the `"mcpServers"` section.
   - For **Claude Desktop**: open `~/Library/Application Support/Claude/claude_desktop_config.json` and remove the same entry.

After removing the config entry, restart Claude Code or Claude Desktop.

### Where do I report bugs?

Please open an issue at [github.com/hughescr/claude-safari-connector/issues](https://github.com/hughescr/claude-safari-connector/issues).

To help diagnose the problem, please include:

- Your **macOS version** (Apple menu → About This Mac).
- Your **Safari version** (Safari menu → About Safari).
- The **app version** (visible in the app's Settings tab, or in the title bar).
- **Steps to reproduce** — what you asked Claude to do, what happened, and what you expected to happen.
- Any error message Claude reported verbatim (copy and paste is ideal).

---

## Privacy & security

MCP Connector has no analytics, no telemetry, and no account of its own. When your MCP client asks it to do something — read your tabs, click a link, take a screenshot — the result goes directly to that local client over a private local connection, and nowhere else. The app keeps captured data in memory and discards it when the tab closes or Safari restarts. The only files it writes are the screenshots, GIF recordings and oversized tool results it saves for your client in its Caches folder, which it deletes automatically (the retention rules are in the privacy policy).

For the complete privacy policy — including a full table of what data each tool accesses and when — see [docs/PRIVACY.md](PRIVACY.md).

---

## What this app does NOT do

- **Does not control any app other than Safari.** The Apple Events permission granted to this app is scoped only to Safari. It cannot drive Mail, Notes, your password manager, or any other application.
- **Does not read files on your computer** beyond the MCP client config file you explicitly selected when you clicked "Connect to Claude" (or that you edited yourself for another client).
- **Does not send any data to external servers.** The app is a local bridge between Safari and your MCP client. Whatever that client does with the information is governed by its own settings and its vendor's privacy policy — not by this app.
- **Does not run in the background when your client isn't using it.** The extension's background process is only active when a tool call arrives. Between calls it is idle.
- **Does not collect crash reports or usage statistics.** There is no phone-home mechanism of any kind.
