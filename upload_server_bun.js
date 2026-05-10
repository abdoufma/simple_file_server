//@ts-check
import { createWriteStream } from "fs";
import { mkdir } from "fs/promises";
import { networkInterfaces } from "os";
import { basename, join } from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";

const args = process.argv.slice(2);
const arg = (name, def) => {
  const exact = args.find((value) => value.startsWith(`--${name}=`));
  if (exact) return exact.split("=")[1];

  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : def;
};
const PORT = parseInt(arg("port", process.env.PORT || "8080"), 10);
const UPLOAD_DIR = "./uploads";
const uploadStatuses = new Map();

// Create uploads directory if it doesn't exist
await mkdir(UPLOAD_DIR, { recursive: true });
await Bun.write(join(UPLOAD_DIR, ".gitkeep"), "");

const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, index)).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
};

const formatDuration = (ms) => {
  const seconds = Math.max(ms / 1000, 0);
  if (seconds < 10) return `${seconds.toFixed(2)}s`;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
};

const safeFilename = (name) => {
  const cleaned = basename(String(name || "")).replace(/[\0\r\n]/g, "").trim();
  return cleaned || `upload-${Date.now()}`;
};

const uploadStatusResponse = (req) => {
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  const status = id ? uploadStatuses.get(id) : null;

  if (!status) {
    return Response.json({ error: "Upload not found" }, { status: 404 });
  }

  return Response.json(status);
};

const handleRawUpload = async (req) => {
  const url = new URL(req.url);
  const id = url.searchParams.get("id") || crypto.randomUUID();
  const filename = safeFilename(url.searchParams.get("name") || req.headers.get("x-file-name"));
  const total = Number(url.searchParams.get("size") || req.headers.get("content-length") || 0);
  const filepath = join(UPLOAD_DIR, filename);
  const startedAt = Date.now();
  let received = 0;
  let lastProgressAt = 0;
  let wroteProgressLine = false;

  if (!req.body) {
    return Response.json({ error: "Request body is empty" }, { status: 400 });
  }

  const status = {
    id,
    filename,
    path: filepath,
    state: "receiving",
    received,
    total,
    startedAt,
    updatedAt: startedAt,
    message: `Receiving ${filename}`,
  };
  uploadStatuses.set(id, status);

  const progressLine = (state) => {
    const elapsedMs = Math.max(Date.now() - startedAt, 1);
    const speed = received / (elapsedMs / 1000);
    const percent = total ? ` ${Math.min(100, Math.round((received / total) * 100))}%` : "";
    const amount = total ? `${formatBytes(received)} / ${formatBytes(total)}${percent}` : formatBytes(received);
    return `[upload:${id}] ${state} ${filename}: ${amount} | time ${formatDuration(elapsedMs)} | avg ${formatBytes(speed)}/s`;
  };

  const writeProgress = (state = "receiving", force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressAt < 500) return;
    lastProgressAt = now;

    if (!process.stdout.isTTY) return;

    const line = progressLine(state);
    const padding = process.stdout.columns ? " ".repeat(Math.max(0, process.stdout.columns - line.length - 1)) : "";
    process.stdout.write(`\r${line}${padding}`);
    wroteProgressLine = true;
  };

  const finishProgress = (state) => {
    const line = progressLine(state);
    if (process.stdout.isTTY) {
      const padding = process.stdout.columns ? " ".repeat(Math.max(0, process.stdout.columns - line.length - 1)) : "";
      process.stdout.write(`\r${line}${padding}\n`);
      return;
    }

    console.log(line);
  };
  try {
    const input = Readable.fromWeb(req.body);
    input.on("data", (chunk) => {
      received += chunk.length;
      status.received = received;
      status.updatedAt = Date.now();
      writeProgress();
    });

    await pipeline(input, createWriteStream(filepath, { flags: "w" }));

    status.state = "complete";
    status.received = received;
    status.updatedAt = Date.now();
    status.finishedAt = status.updatedAt;
    status.message = `Saved ${filename}`;

    finishProgress("complete");

    return Response.json({
      message: `File "${filename}" uploaded successfully!`,
      path: filepath,
      size: received,
      id,
    });
  } catch (err) {
    status.state = "error";
    status.updatedAt = Date.now();
    status.message = err instanceof Error ? err.message : String(err);
    if (wroteProgressLine && process.stdout.isTTY) process.stdout.write("\n");
    console.error(`[upload:${id}] failed:`, err);

    return Response.json(
      { error: "Upload failed: " + status.message, id },
      { status: 500 },
    );
  }
};

const noteGenerator = async function* () {
  yield "Do ";
  await Bun.sleep(500);
  yield "Re ";
  await Bun.sleep(500);
  yield "Mi ";
  await Bun.sleep(500);
  yield "Fa ";
  await Bun.sleep(500);
  yield "So ";
  await Bun.sleep(500);
  yield "La ";
  await Bun.sleep(500);
  yield "Ti ";
  await Bun.sleep(500);
  yield "Do!";
};

async function* doSomeHeavyWork(){
  for (let i = 0; i < 100; i++) {
    yield i.toString();
  }
  yield "done"
}


const server = Bun.serve({
  port: PORT,
  routes: {
    "/": () => new Response(Bun.file("index.html")),
    '/notes' : () => new Response(noteGenerator()),
    '/work' : () => new Response(doSomeHeavyWork()),
    '/frontend' : () => new Response(doSomeHeavyWork()),
    '/stream' : () => new Response(Readable.toWeb(Readable.from(["Hello, ", "world!"])), {
        headers: { "Content-Type": "text/plain" },
      }),
    '/upload-status' : uploadStatusResponse,
    '/upload' : {
      POST: handleRawUpload
    }
  },
  fetch : (req) => new Response("Not found", { status: 404 }),
});

// Display server info
const interfaces = networkInterfaces();
console.log(`\n=== File Upload Server Started ===`);
console.log(`\nAccess from Machine B using any of these URLs:\n`);
for (let name of Object.keys(interfaces)) {
  for (let iface of interfaces[name]) {
    if (iface.family === "IPv4" && !iface.internal) {
      console.log(`  http://${iface.address}:${PORT}`);
    }
  }
}

console.log(`\nFiles will be saved to: ${join(process.cwd(), UPLOAD_DIR)}\n`);
