import { makeHandler } from "../../index.mjs";

const handle = makeHandler(false);

// Netlify Functions v2 receive a Web Request and return a Web Response.
// Adapt that to the Node-style (req, res) handler in index.mjs.
export default async function handler(request) {
  const url = new URL(request.url);
  const req = {
    method: request.method,
    url: url.pathname + url.search,
    headers: Object.fromEntries(request.headers.entries()),
  };

  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  let status = 200;
  const headers = {};
  const chunks = [];

  const res = {
    headersSent: false,
    writeHead(code, values = {}) {
      status = code;
      this.headersSent = true;
      for (const [name, value] of Object.entries(values)) headers[name] = String(value);
    },
    setHeader(name, value) {
      headers[name] = String(value);
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      resolveDone();
    },
  };

  handle(req, res);
  await done;

  return new Response(Buffer.concat(chunks), { status, headers });
}

export const config = { path: "/*" };
