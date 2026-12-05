"""
A fake OpenAI-compatible provider used by the tests. It serves two "providers"
under /groq and /openrouter, supports streaming with a final usage chunk,
model catalogs (OpenRouter-style pricing), 401 for bad keys and 429 on demand.

Every request is recorded (path, Authorization header, model) so tests can
assert which key was used.
"""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

RATE_LIMIT_ONCE = {"armed": False}
REQUESTS: list[dict] = []


def _reply_for(prompt: str) -> str:
    if "query routing classifier" in prompt:
        return "RETRIEVE"
    if "strict evaluator" in prompt:
        return json.dumps({"faithfulness": 0.9, "relevance": 5, "correctness": 4, "reason": "Supported."})
    if "write evaluation questions" in prompt:
        return json.dumps({"question": "What does LoRA freeze during fine-tuning?", "answer": "The pretrained weights."})
    if "Rewrite the user's latest query" in prompt:
        return "What is LoRA?"
    if "Reply with the single word" in prompt:
        return "OK"
    return "LoRA freezes the pretrained weights [SOURCE_1] and trains low-rank matrices [SOURCE_2]."


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _json(self, code: int, body: dict):
        out = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_GET(self):
        auth = self.headers.get("Authorization", "")
        REQUESTS.append({"path": self.path, "auth": auth})
        if self.path.startswith("/openrouter/models"):
            self._json(200, {"data": [
                {"id": "anthropic/claude-x", "name": "Claude X", "context_length": 200000,
                 "pricing": {"prompt": "0.000003", "completion": "0.000015"}},
                {"id": "meta-llama/llama-free", "name": "Llama Free", "context_length": 8192,
                 "pricing": {"prompt": "0", "completion": "0"}},
            ]})
        elif self.path.startswith("/groq/models"):
            if "bad-key" in auth:
                self._json(401, {"error": {"message": "Invalid API Key"}})
                return
            self._json(200, {"object": "list", "data": [
                {"id": "openai/gpt-oss-120b", "object": "model", "context_window": 131072, "active": True},
                {"id": "llama-3.3-70b-versatile", "object": "model", "context_window": 131072, "active": True},
            ]})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}")
        auth = self.headers.get("Authorization", "")
        REQUESTS.append({"path": self.path, "auth": auth, "model": body.get("model"),
                         "headers": {k.lower(): v for k, v in self.headers.items()}})

        if "bad-key" in auth:
            self._json(401, {"error": {"message": "Invalid API Key", "type": "invalid_request_error"}})
            return
        if body.get("model") == "missing-model":
            self._json(404, {"error": {"message": "model not found"}})
            return
        if RATE_LIMIT_ONCE["armed"]:
            RATE_LIMIT_ONCE["armed"] = False
            self._json(429, {"error": {"message": "rate limited"}})
            return

        prompt = " ".join(m.get("content", "") for m in body.get("messages", []))
        text = _reply_for(prompt)
        usage = {"prompt_tokens": max(1, len(prompt) // 4), "completion_tokens": max(1, len(text) // 4)}
        usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]

        if not body.get("stream"):
            self._json(200, {
                "id": "x", "object": "chat.completion", "created": 0, "model": body.get("model"),
                "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": text}}],
                "usage": usage,
            })
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        words = text.split(" ")
        for i, w in enumerate(words):
            chunk = {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": body.get("model"),
                     "choices": [{"index": 0, "delta": {"content": w + (" " if i < len(words) - 1 else "")}, "finish_reason": None}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        if (body.get("stream_options") or {}).get("include_usage"):
            final = {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": body.get("model"), "choices": [], "usage": usage}
            self.wfile.write(f"data: {json.dumps(final)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


def start(port: int = 0) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
