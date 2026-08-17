import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createWriteStream, mkdirSync, writeFile } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const host = process.env.GSI_HOST ?? "127.0.0.1";
const port = Number.parseInt(process.env.GSI_PORT ?? "3456", 10);
const maxBodyBytes = 10 * 1024 * 1024;
const startedAt = new Date();
const startedAtMonotonic = performance.now();
const captureDirectory = resolve(process.env.GSI_CAPTURE_DIR ?? "data/captures");
const captureId = startedAt.toISOString().replaceAll(":", "-").replaceAll(".", "-");
const capturePath = join(captureDirectory, `${captureId}.ndjson`);
const latestPath = join(captureDirectory, "latest.json");

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`Invalid GSI_PORT: ${process.env.GSI_PORT}`);
}

mkdirSync(captureDirectory, { recursive: true });
const captureStream = createWriteStream(capturePath, { flags: "a", encoding: "utf8" });

let sequence = 0;
let acceptedPosts = 0;
let invalidPosts = 0;
let bytesReceived = 0;
let lastReceivedAt: string | null = null;
let shuttingDown = false;

function sendJson(response: ServerResponse, statusCode: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

function readBody(request: IncomingMessage): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const chunks: Buffer[] = [];
  let size = 0;

  request.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBodyBytes) {
      reject(new Error(`Request exceeded ${maxBodyBytes} bytes`));
      request.destroy();
      return;
    }
    chunks.push(chunk);
  });
  request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  request.on("error", reject);
  return promise;
}

function appendRecord(record: unknown): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  captureStream.write(`${JSON.stringify(record)}\n`, (error) => {
    if (error) reject(error);
    else resolve();
  });
  return promise;
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? `${host}:${port}`}`);

  if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/status")) {
    sendJson(response, 200, {
      ready: true,
      captureId,
      capturePath,
      acceptedPosts,
      invalidPosts,
      bytesReceived,
      lastReceivedAt,
    });
    return;
  }

  if (request.method !== "POST" || url.pathname !== "/gsi") {
    sendJson(response, 404, { error: "Use POST /gsi or GET /status" });
    return;
  }

  const receivedAt = new Date().toISOString();
  const receivedAfterMs = performance.now() - startedAtMonotonic;
  const currentSequence = ++sequence;

  try {
    const rawBody = await readBody(request);
    bytesReceived += Buffer.byteLength(rawBody);

    let payload: unknown;
    let parseError: string | null = null;
    try {
      payload = JSON.parse(rawBody);
      acceptedPosts++;
      lastReceivedAt = receivedAt;
    } catch (error) {
      parseError = error instanceof Error ? error.message : String(error);
      invalidPosts++;
    }

    const record = {
      sequence: currentSequence,
      receivedAt,
      receivedAfterMs,
      contentType: request.headers["content-type"] ?? null,
      rawBody,
      payload: payload ?? null,
      parseError,
    };

    await appendRecord(record);

    if (parseError) {
      sendJson(response, 400, { ok: false, sequence: currentSequence, parseError });
      return;
    }

    writeFile(latestPath, `${JSON.stringify(record, null, 2)}\n`, (error) => {
      if (error) console.error("LATEST_WRITE_FAILED", error);
    });

    if (currentSequence === 1 || currentSequence % 25 === 0) {
      const payloadKeys = payload && typeof payload === "object" ? Object.keys(payload) : [];
      console.log("GSI_RECEIVED", { sequence: currentSequence, receivedAt, payloadKeys });
    }

    sendJson(response, 200, { ok: true, sequence: currentSequence });
  } catch (error) {
    console.error("GSI_REQUEST_FAILED", error);
    if (!response.headersSent) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    } else {
      response.end();
    }
  }
});

server.listen(port, host, () => {
  console.log("GSI_CAPTURE_READY", {
    endpoint: `http://${host}:${port}/gsi`,
    status: `http://${host}:${port}/status`,
    capturePath,
  });
});

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("GSI_CAPTURE_STOPPING", { signal, acceptedPosts, invalidPosts, capturePath });
  server.close(() => {
    captureStream.end(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 5_000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
