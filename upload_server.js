import http from "http";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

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
  const cleaned = path.basename(String(name || "")).replace(/[\0\r\n]/g, "").trim();
  return cleaned || `upload-${Date.now()}`;
};

const sendJson = (res, statusCode, body) => {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

const handleStatus = (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const id = url.searchParams.get("id");
  const status = id ? uploadStatuses.get(id) : null;

  if (!status) {
    sendJson(res, 404, { error: "Upload not found" });
    return;
  }

  sendJson(res, 200, status);
};

const handleUpload = (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const id = url.searchParams.get("id") || crypto.randomUUID();
  const filename = safeFilename(url.searchParams.get("name") || req.headers["x-file-name"]);
  const total = Number(url.searchParams.get("size") || req.headers["content-length"] || 0);
  const filepath = path.join(UPLOAD_DIR, filename);
  const startedAt = Date.now();
  let received = 0;
  let lastProgressAt = 0;
  let wroteProgressLine = false;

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
  const output = fs.createWriteStream(filepath, { flags: "w" });

  req.on("data", (chunk) => {
    received += chunk.length;
    status.received = received;
    status.updatedAt = Date.now();
    writeProgress();
  });

  req.on("error", (err) => {
    status.state = "error";
    status.updatedAt = Date.now();
    status.message = err.message;
    output.destroy(err);
    if (wroteProgressLine && process.stdout.isTTY) process.stdout.write("\n");
    console.error(`[upload:${id}] request failed:`, err);
  });

  output.on("error", (err) => {
    status.state = "error";
    status.updatedAt = Date.now();
    status.message = err.message;
    if (wroteProgressLine && process.stdout.isTTY) process.stdout.write("\n");
    console.error(`[upload:${id}] write failed:`, err);

    if (!res.headersSent) {
      sendJson(res, 500, { error: "Upload failed: " + err.message, id });
    }
  });

  output.on("finish", () => {
    status.state = "complete";
    status.received = received;
    status.updatedAt = Date.now();
    status.finishedAt = status.updatedAt;
    status.message = `Saved ${filename}`;

    finishProgress("complete");

    sendJson(res, 200, {
      message: `File "${filename}" uploaded successfully!`,
      path: filepath,
      size: received,
      id,
    });
  });

  req.pipe(output);
};

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-File-Name");

  if (req.method === "OPTIONS") {
    res.writeHead(200);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html" });
    fs.createReadStream(path.join(__dirname, "index.html")).pipe(res);
    return;
  }

  if (req.method === "GET" && url.pathname === "/upload-status") {
    handleStatus(req, res);
    return;
  }

  if (req.method === "POST" && url.pathname === "/upload") {
    handleUpload(req, res);
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, () => {
  const interfaces = os.networkInterfaces();
  console.log(`\n=== File Upload Server Started ===`);
  console.log(`\nAccess from Machine B using any of these URLs:\n`);

  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === "IPv4" && !iface.internal) {
        console.log(`  http://${iface.address}:${PORT}`);
      }
    }
  }

  console.log(`\nFiles will be saved to: ${path.resolve(UPLOAD_DIR)}\n`);
});
