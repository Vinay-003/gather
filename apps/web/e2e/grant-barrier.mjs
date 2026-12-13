// Disposable loopback-only test proxy. Never imported by application code.
import http from "node:http";

let blocked = false;
let release;
const barrier = new Promise((resolve) => {
  release = resolve;
});
http
  .createServer(async (req, res) => {
    if (req.url === "/__test/blocked") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ blocked }));
      return;
    }
    if (req.url === "/__test/release" && req.method === "POST") {
      release();
      res.writeHead(204).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === "/internal/sales/admission-skip") {
      console.log("grant held");
      blocked = true;
      await barrier;
    }
    try {
      const headers = { ...req.headers, host: "127.0.0.1:4000" };
      delete headers.connection;
      const response = await fetch(`http://127.0.0.1:4000${req.url}`, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
        redirect: "manual",
      });
      if (req.url === "/internal/sales/admission-skip") console.log("grant response", response.status);
      const responseHeaders = Object.fromEntries(response.headers);
      delete responseHeaders["transfer-encoding"];
      delete responseHeaders["content-encoding"];
      const body = Buffer.from(await response.arrayBuffer());
      delete responseHeaders["content-length"];
      res.writeHead(response.status, responseHeaders).end(body);
    } catch (error) {
      if (req.url === "/internal/sales/admission-skip") console.log("grant proxy error", String(error));
      res.writeHead(503).end();
    }
  })
  .listen(4010, "127.0.0.1");
