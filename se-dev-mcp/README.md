# se-dev-mcp

An MCP server that lets Claude Code (or any MCP client) run and debug classic Mac
software on an emulated **Macintosh SE**, using Infinite Mac's Snow emulator.

The server opens `public/se-dev/harness.html` in headless Chromium (Playwright).
The harness hosts `/embed` in a same-origin iframe, so the server can use the
embed control API (mouse, keyboard, screen frames). Disk images are inserted the
same way a drag-and-drop does. If the Infinite Mac dev server isn't running, the
MCP starts it (`npm run start` in this repo; log in `$TMPDIR/se-dev-mcp-server.log`).

## Setup
```
# in the repo root, once (see the main README):
npm install && npm run build-tools
npm run import-disks minimal && npm run import-cd-roms placeholder && npm run import-library placeholder

cd se-dev-mcp
npm install
npx playwright install chromium
```
Requires Node 26+. Run the server with that Node, which it also uses to start
the dev server.

Register it in a project (`.mcp.json`):
```json
{
  "mcpServers": {
    "se-dev": {
      "command": "/opt/homebrew/opt/node/bin/node",
      "args": ["/Users/you/Dev/infinite-mac/se-dev-mcp/server.mjs"]
    }
  }
}
```

## Tools
| Tool | What it does |
|---|---|
| `boot` | (Re)start the Mac. Default System 6.0.8 on "Mac SE (Snow)". Waits for the Finder desktop. |
| `build_and_run` | Run `./build.sh` (or `build_command`) in a project, reboot, insert the newest `build/*.dsk`. |
| `insert_disk` | Insert any .dsk/.img/.image (800K raw, DiskCopy 4.2…). |
| `screenshot` | The 512×342 screen, zoomed 1–3× (default 2×). |
| `click` | Click at Mac pixel (x, y); `double: true` opens icons. |
| `drag` | Press, move along a path, release. Use it for pull-down menus. |
| `key` | Key combos: `["cmd","w"]`, `["return"]`… |
| `type` | Type text (US layout). |
| `wait` | Wait, then screenshot. |
| `logs` | Console output: emulator messages, Snow CPU warnings, load errors. |

Every action returns a screenshot once the screen stops changing. Coordinates are
always Mac pixels (image pixels ÷ zoom).

## Notes
- Classic menus need the button held: `drag` from the title (File ≈ x 52, View ≈ x 132,
  y 10) to the item. Items are about 16 px apart.
- Clicks are held for 150 ms. Faster input gets lost between the emulator's
  input batches, so Finder double-clicks need that timing.
- Each `boot` is a fresh machine. Nothing written to the floppy is kept.
- `SE_DEV_HEADED=1` shows the browser window. `SE_DEV_URL` points at another
  Infinite Mac instance.
