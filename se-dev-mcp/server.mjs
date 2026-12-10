#!/usr/bin/env node
/**
 * se-dev-mcp: run and debug classic Mac software on an emulated Mac SE.
 *
 * Drives Infinite Mac's /embed page (via public/se-dev/harness.html) in a
 * headless Chromium with Playwright. Mouse/keyboard go through the embed
 * control API; disk images are inserted the same way a drag-and-drop does.
 *
 * Env:
 *   SE_DEV_URL     Infinite Mac dev server (default http://localhost:3127).
 *                  Started automatically from this repo if not reachable.
 *   SE_DEV_HEADED  Set to 1 to show the browser window.
 */
import {spawn, execFile} from "node:child_process";
import {openSync, readFileSync, readdirSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename, dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {StdioServerTransport} from "@modelcontextprotocol/sdk/server/stdio.js";
import {chromium} from "playwright";
import {z} from "zod";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEV_URL = process.env.SE_DEV_URL ?? "http://localhost:3127";
const DEFAULT_SYSTEM = "System 6.0.8";
const DEFAULT_MACHINE = "Mac SE (Snow)";
const SCREEN_WIDTH = 512;
const SCREEN_HEIGHT = 342;
const DEV_SERVER_LOG = join(tmpdir(), "se-dev-mcp-server.log");
const MAX_LOG_LINES = 2000;

// Input timing. The emulator samples input in batches; a press and release
// inside one batch is lost, so clicks need to be held for a few frames.
const CLICK_HOLD_MS = 150;
const DOUBLE_CLICK_GAP_MS = 150;
const MOVE_SETTLE_MS = 250;
const DRAG_STEP_MS = 250;
const KEY_HOLD_MS = 80;

// Screen considered settled when unchanged for this long.
const SETTLE_QUIET_MS = 1200;
const SETTLE_TIMEOUT_MS = 20000;

const execFileAsync = promisify(execFile);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const session = {
    browser: undefined,
    page: undefined,
    system: DEFAULT_SYSTEM,
    machine: DEFAULT_MACHINE,
    logs: [],
    mouse: {x: 0, y: 0},
};

// --- Tools -----------------------------------------------------------------

const server = new McpServer({name: "se-dev", version: "0.1.0"});

const coord = {
    x: z.number().int().min(0).max(SCREEN_WIDTH - 1).describe("Mac screen x (0-511)"),
    y: z.number().int().min(0).max(SCREEN_HEIGHT - 1).describe("Mac screen y (0-341)"),
};
const scaleArg = z
    .number()
    .int()
    .min(1)
    .max(3)
    .default(2)
    .describe("Screenshot zoom (nearest-neighbor). Coordinates are always Mac pixels = image pixels / scale.");

server.registerTool(
    "boot",
    {
        description:
            "(Re)start the emulated Mac SE and return a screenshot once the desktop settles. " +
            "Defaults to System 6.0.8 on a Mac SE. Use system 'System 4.0' for the SE's launch OS. " +
            "Any inserted disks are lost.",
        inputSchema: {
            system: z.string().optional().describe(`System disk name, e.g. "System 6.0.8", "System 4.1", "System 7.0"`),
            machine: z.string().optional().describe(`Infinite Mac machine name, default "${DEFAULT_MACHINE}"`),
            scale: scaleArg,
        },
    },
    async ({system, machine, scale}) => {
        await boot(system ?? session.system, machine ?? session.machine);
        return screenshotResult(scale, `Booted ${session.system} on ${session.machine}.`);
    }
);

server.registerTool(
    "insert_disk",
    {
        description:
            "Insert a disk image file (e.g. a Retro68 build/App.dsk, 400K/800K raw or DiskCopy 4.2) " +
            "into the running Mac, like dragging it onto the screen. It mounts on the desktop.",
        inputSchema: {
            path: z.string().describe("Absolute path to the .dsk/.img/.image file"),
            scale: scaleArg,
        },
    },
    async ({path, scale}) => {
        await ensurePage();
        await insertDisk(path);
        return screenshotResult(scale, `Inserted ${basename(path)}.`);
    }
);

server.registerTool(
    "build_and_run",
    {
        description:
            "Run the project's build command, reboot the Mac and insert the newest build/*.dsk. " +
            "Returns build output on failure, otherwise a screenshot of the desktop with the disk mounted. " +
            "Then open the disk and the app with double_click.",
        inputSchema: {
            project_dir: z.string().describe("Absolute path to the project (contains build.sh)"),
            build_command: z.string().default("./build.sh").describe("Shell command run in project_dir"),
            reboot: z.boolean().default(true).describe("Restart the Mac first so the old disk is gone"),
            scale: scaleArg,
        },
    },
    async ({project_dir, build_command, reboot, scale}) => {
        let output;
        try {
            const result = await execFileAsync("bash", ["-lc", build_command], {
                cwd: project_dir,
                maxBuffer: 10 * 1024 * 1024,
                timeout: 15 * 60 * 1000,
            });
            output = result.stdout + result.stderr;
        } catch (err) {
            return textResult(`Build failed:\n${err.stdout ?? ""}${err.stderr ?? ""}${err.message}`, true);
        }
        const disk = newestDiskImage(join(project_dir, "build"));
        if (!disk) {
            return textResult(`Build succeeded but no build/*.dsk was found.\n${tail(output)}`, true);
        }
        if (reboot || !session.page) {
            await boot(session.system, session.machine);
        }
        await insertDisk(disk);
        return screenshotResult(scale, `Built and inserted ${disk}.\nBuild output (tail):\n${tail(output, 15)}`);
    }
);

server.registerTool(
    "screenshot",
    {
        description: `Capture the ${SCREEN_WIDTH}x${SCREEN_HEIGHT} 1-bit Mac screen.`,
        inputSchema: {scale: scaleArg},
    },
    async ({scale}) => {
        await ensurePage();
        return screenshotResult(scale);
    }
);

server.registerTool(
    "click",
    {
        description:
            "Move the mouse to (x, y) in Mac pixels and click. Use double=true to open icons. " +
            "Pull-down menus need the button held: use drag from the menu title to the item instead.",
        inputSchema: {...coord, double: z.boolean().default(false), scale: scaleArg},
    },
    async ({x, y, double, scale}) => {
        await ensurePage();
        await moveTo(x, y);
        await clickOnce();
        if (double) {
            await sleep(DOUBLE_CLICK_GAP_MS);
            await clickOnce();
        }
        return screenshotResult(scale);
    }
);

server.registerTool(
    "drag",
    {
        description:
            "Press at the first point, move through the rest, release at the last. " +
            "For menus: [{menu title}, {item}] (e.g. File at ~(40,10), then the item below it). " +
            "Also for moving windows/icons and dragging scroll thumbs.",
        inputSchema: {
            path: z.array(z.object(coord)).min(2),
            scale: scaleArg,
        },
    },
    async ({path, scale}) => {
        await ensurePage();
        const [start, ...rest] = path;
        await moveTo(start.x, start.y);
        await send({type: "emulator_mouse_down", button: 0});
        await sleep(DRAG_STEP_MS);
        for (const p of rest) {
            await moveTo(p.x, p.y, DRAG_STEP_MS);
        }
        await send({type: "emulator_mouse_up", button: 0});
        return screenshotResult(scale);
    }
);

server.registerTool(
    "key",
    {
        description:
            'Press a key combination, e.g. ["cmd","o"], ["cmd","q"], ["return"], ["option","cmd","esc"]. ' +
            "Modifiers: cmd, shift, option, control. Named keys: return, esc, tab, space, backspace, delete, up, down, left, right.",
        inputSchema: {keys: z.array(z.string()).min(1), scale: scaleArg},
    },
    async ({keys, scale}) => {
        await ensurePage();
        const codes = keys.map(k => {
            const code = keyCode(k);
            if (!code) {
                throw new Error(`Unknown key "${k}"`);
            }
            return code;
        });
        for (const code of codes) {
            await send({type: "emulator_key_down", code});
            await sleep(KEY_HOLD_MS);
        }
        for (const code of [...codes].reverse()) {
            await send({type: "emulator_key_up", code});
            await sleep(KEY_HOLD_MS);
        }
        return screenshotResult(scale);
    }
);

server.registerTool(
    "type",
    {
        description: "Type text on the Mac keyboard (US layout). Newlines press Return.",
        inputSchema: {text: z.string(), scale: scaleArg},
    },
    async ({text, scale}) => {
        await ensurePage();
        for (const ch of text) {
            await typeChar(ch);
        }
        return screenshotResult(scale);
    }
);

server.registerTool(
    "wait",
    {
        description: "Wait, then return a screenshot (e.g. while an app launches or computes).",
        inputSchema: {ms: z.number().int().min(0).max(60000).default(1000), scale: scaleArg},
    },
    async ({ms, scale}) => {
        await ensurePage();
        await sleep(ms);
        return screenshotResult(scale);
    }
);

server.registerTool(
    "logs",
    {
        description:
            "Browser/emulator console output and emulator errors since the last boot " +
            "(Snow logs, disk loading errors, crashes).",
        inputSchema: {
            filter: z.string().optional().describe("Only lines containing this text"),
            last: z.number().int().min(1).max(MAX_LOG_LINES).default(100),
            clear: z.boolean().default(false),
        },
    },
    async ({filter, last, clear}) => {
        let lines = session.logs;
        if (filter) {
            lines = lines.filter(l => l.includes(filter));
        }
        const text = lines.slice(-last).join("\n") || "(no log lines)";
        if (clear) {
            session.logs = [];
        }
        return textResult(text);
    }
);

// --- Emulator session ------------------------------------------------------

async function ensurePage() {
    if (!session.page) {
        await boot(session.system, session.machine);
    }
}

async function boot(system, machine) {
    await ensureDevServer();
    if (!session.browser) {
        session.browser = await chromium.launch({
            headless: process.env.SE_DEV_HEADED !== "1",
            args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"],
        });
    }
    if (session.page) {
        await session.page.close();
    }
    session.system = system;
    session.machine = machine;
    session.logs = [];
    session.mouse = {x: 0, y: 0};

    const page = await session.browser.newPage({viewport: {width: 1100, height: 420}});
    page.on("console", m => pushLog(`[${m.type()}] ${m.text()}`));
    page.on("pageerror", e => pushLog(`[pageerror] ${e.message}`));
    session.page = page;

    const url = `${DEV_URL}/se-dev/harness.html?${new URLSearchParams({disk: system, machine})}`;
    await page.goto(url);
    await page.waitForFunction(() => window.seDev?.state.loaded && window.seDev.state.frames > 0, null, {
        timeout: 60000,
    });
    const errors = await page.evaluate(() => window.seDev.state.errors);
    if (errors.length) {
        throw new Error(`Emulator error: ${errors.join("; ")}`);
    }
    // The screen sits unchanged for a while during boot, so settling alone
    // isn't enough: wait for the Finder to draw the startup disk icon in the
    // top-right corner. The desktop is a 1-pixel checkerboard, so any run of
    // 3 same-colored pixels there means an icon has been drawn.
    await page.waitForFunction(
        () => {
            const c = document.getElementById("screen");
            const w = 110;
            const d = c.getContext("2d").getImageData(c.width - w, 22, w, 60).data;
            let runs = 0;
            for (let i = 0; i + 8 < d.length; i += 4) {
                if (d[i] === d[i + 4] && d[i] === d[i + 8]) {
                    runs++;
                }
            }
            return runs > 200;
        },
        null,
        {timeout: 120000, polling: 500}
    );
    await sleep(1500);
    await waitForSettle();
}

async function insertDisk(path) {
    const bytes = readFileSync(path);
    await session.page.evaluate(([name, b64]) => window.seDev.insertDisk(name, b64), [
        basename(path),
        bytes.toString("base64"),
    ]);
    await sleep(1500);
    await waitForSettle();
}

async function send(event) {
    await session.page.evaluate(e => window.seDev.send(e), event);
}

async function moveTo(x, y, settleMs = MOVE_SETTLE_MS) {
    session.mouse = {x, y};
    await send({type: "emulator_mouse_move", x, y, deltaX: 0, deltaY: 0});
    await sleep(settleMs);
}

async function clickOnce() {
    await send({type: "emulator_mouse_down", button: 0});
    await sleep(CLICK_HOLD_MS);
    await send({type: "emulator_mouse_up", button: 0});
}

/** Waits until the screen stops changing (or a timeout), so results reflect the action. */
async function waitForSettle() {
    await sleep(300);
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    let last = await screenHash();
    let quietSince = Date.now();
    while (Date.now() < deadline) {
        await sleep(200);
        const h = await screenHash();
        if (h !== last) {
            last = h;
            quietSince = Date.now();
        } else if (Date.now() - quietSince >= SETTLE_QUIET_MS) {
            return;
        }
    }
}

function screenHash() {
    return session.page.evaluate(() => {
        const c = document.getElementById("screen");
        const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        let h = 0;
        for (let i = 0; i < d.length; i += 16) {
            h = (h * 31 + d[i]) | 0;
        }
        return h;
    });
}

async function screenshotResult(scale = 2, note) {
    await waitForSettle();
    const dataUrl = await session.page.evaluate(s => window.seDev.screenshot(s), scale);
    const errors = await session.page.evaluate(() => window.seDev.state.errors.splice(0));
    const lines = [
        `Screen ${SCREEN_WIDTH}x${SCREEN_HEIGHT} shown at ${scale}x: Mac coordinates = image pixels / ${scale}. ` +
            `Mouse at (${session.mouse.x}, ${session.mouse.y}).`,
    ];
    if (note) {
        lines.unshift(note);
    }
    if (errors.length) {
        lines.push(`Emulator errors: ${errors.join("; ")}`);
    }
    return {
        content: [
            {type: "text", text: lines.join("\n")},
            {type: "image", data: dataUrl.split(",")[1], mimeType: "image/png"},
        ],
    };
}

function textResult(text, isError = false) {
    return {content: [{type: "text", text}], isError};
}

function pushLog(line) {
    session.logs.push(line);
    if (session.logs.length > MAX_LOG_LINES) {
        session.logs.splice(0, session.logs.length - MAX_LOG_LINES);
    }
}

function tail(text, n = 40) {
    return text.trim().split("\n").slice(-n).join("\n");
}

function newestDiskImage(dir) {
    let best;
    for (const name of readdirSync(dir)) {
        if (!/\.(dsk|img|image)$/i.test(name)) {
            continue;
        }
        const p = join(dir, name);
        const mtime = statSync(p).mtimeMs;
        if (!best || mtime > best.mtime) {
            best = {p, mtime};
        }
    }
    return best?.p;
}

// --- Dev server ------------------------------------------------------------

async function ensureDevServer() {
    if (await isUp()) {
        return;
    }
    const log = openSync(DEV_SERVER_LOG, "a");
    // vite+ needs the Node this server runs on (>= 26) first on PATH.
    const child = spawn("npm", ["run", "start"], {
        cwd: REPO_ROOT,
        env: {...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`},
        stdio: ["ignore", log, log],
        detached: true,
    });
    child.unref();
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
        await sleep(1000);
        if (await isUp()) {
            return;
        }
    }
    throw new Error(`Infinite Mac dev server did not start at ${DEV_URL}; see ${DEV_SERVER_LOG}`);
}

async function isUp() {
    try {
        const res = await fetch(`${DEV_URL}/se-dev/harness.html`, {signal: AbortSignal.timeout(2000)});
        return res.ok;
    } catch {
        return false;
    }
}

// --- Keyboard --------------------------------------------------------------

const NAMED_KEYS = {
    cmd: "MetaLeft",
    command: "MetaLeft",
    meta: "MetaLeft",
    shift: "ShiftLeft",
    option: "AltLeft",
    alt: "AltLeft",
    control: "ControlLeft",
    ctrl: "ControlLeft",
    return: "Enter",
    enter: "Enter",
    esc: "Escape",
    escape: "Escape",
    tab: "Tab",
    space: "Space",
    backspace: "Backspace",
    delete: "Backspace",
    up: "ArrowUp",
    down: "ArrowDown",
    left: "ArrowLeft",
    right: "ArrowRight",
};

const PUNCTUATION = {
    "-": "Minus",
    "=": "Equal",
    "[": "BracketLeft",
    "]": "BracketRight",
    "\\": "Backslash",
    ";": "Semicolon",
    "'": "Quote",
    ",": "Comma",
    ".": "Period",
    "/": "Slash",
    "`": "Backquote",
    " ": "Space",
    "\n": "Enter",
    "\t": "Tab",
};

const SHIFTED = {
    "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
    "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", '"': "'", "<": ",", ">": ".", "?": "/", "~": "`",
};

function keyCode(key) {
    const lower = key.toLowerCase();
    if (NAMED_KEYS[lower]) {
        return NAMED_KEYS[lower];
    }
    if (/^[a-z]$/.test(lower)) {
        return `Key${lower.toUpperCase()}`;
    }
    if (/^[0-9]$/.test(key)) {
        return `Digit${key}`;
    }
    return PUNCTUATION[key];
}

async function typeChar(ch) {
    let shift = false;
    let base = ch;
    if (/[A-Z]/.test(ch)) {
        shift = true;
        base = ch.toLowerCase();
    } else if (SHIFTED[ch]) {
        shift = true;
        base = SHIFTED[ch];
    }
    const code = keyCode(base);
    if (!code) {
        throw new Error(`Can't type character ${JSON.stringify(ch)}`);
    }
    if (shift) {
        await send({type: "emulator_key_down", code: "ShiftLeft"});
        await sleep(KEY_HOLD_MS / 2);
    }
    await send({type: "emulator_key_down", code});
    await sleep(KEY_HOLD_MS);
    await send({type: "emulator_key_up", code});
    if (shift) {
        await send({type: "emulator_key_up", code: "ShiftLeft"});
    }
    await sleep(KEY_HOLD_MS / 2);
}

// --- Main ------------------------------------------------------------------

async function shutdown() {
    await session.browser?.close().catch(() => {});
    process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("close", shutdown);

await server.connect(new StdioServerTransport());
