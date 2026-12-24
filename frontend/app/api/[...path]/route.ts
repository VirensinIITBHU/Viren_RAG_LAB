import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

/**
 * Forwards /api/* to the FastAPI backend, streaming both ways: uploads are not
 * buffered and answers arrive as they are written. node:http is used instead of
 * fetch because fetch gives up after five minutes without response headers, and
 * indexing a large upload can take longer.
 */

export const dynamic = "force-dynamic";

const REQUEST_HEADERS = ["accept", "authorization", "content-length", "content-type", "x-llm-api-key", "x-judge-api-key", "x-request-id"];
const RESPONSE_HEADERS = ["cache-control", "content-length", "content-type", "retry-after", "www-authenticate", "x-accel-buffering", "x-request-id"];

const unavailable = () => Response.json({ detail: "The backend is unavailable. Try again shortly." }, { status: 502 });

function forward(request: Request): Promise<Response> {
  const incoming = new URL(request.url);
  // Set the path on the fixed backend URL; never resolve user input as a URL.
  const target = new URL(process.env.BACKEND_URL || "http://127.0.0.1:8000");
  target.pathname = target.pathname.replace(/\/$/, "") + incoming.pathname.replace(/^\/api/, "");
  target.search = incoming.search;

  const headers: Record<string, string> = {};
  for (const name of REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }

  return new Promise((resolve) => {
    const client = target.protocol === "https:" ? https : http;
    const upstream = client.request(target, { method: request.method, headers }, (reply) => {
      const out = new Headers();
      for (const name of RESPONSE_HEADERS) {
        const value = reply.headers[name];
        if (typeof value === "string") out.set(name, value);
      }
      const status = reply.statusCode ?? 502;
      const empty = status === 204 || status === 304;
      if (empty) reply.resume();
      resolve(new Response(empty ? null : (Readable.toWeb(reply) as ReadableStream), { status, headers: out }));
    });
    upstream.on("error", () => resolve(unavailable()));
    // The browser went away (Stop button, closed tab): stop the backend's work too.
    request.signal.addEventListener("abort", () => upstream.destroy(), { once: true });

    if (request.body) {
      const body = Readable.fromWeb(request.body as Parameters<typeof Readable.fromWeb>[0]);
      body.on("error", () => upstream.destroy());
      body.pipe(upstream);
    } else {
      upstream.end();
    }
  });
}

export { forward as GET, forward as POST, forward as PUT, forward as DELETE };
