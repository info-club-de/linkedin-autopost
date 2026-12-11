// Replaces fetch with a fake LinkedIn for the tests. MOCK_SCENARIO picks the answer to POST /v2/ugcPosts;
// every request is appended to MOCK_LOG as one JSON line.
import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";

const scenario = process.env.MOCK_SCENARIO || "ok";
const logFile = process.env.MOCK_LOG;
const counter = process.env.MOCK_COUNTER; // file with the number of post attempts so far

globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const body = typeof opts.body === "string" || opts.body == null ? opts.body ?? null : `<${opts.body.length} bytes>`;
  if (logFile) appendFileSync(logFile, JSON.stringify({ method: opts.method, path: u.pathname, body, headers: opts.headers || {} }) + "\n");
  const json = (status, data, headers = {}) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
  if (u.pathname === "/v2/userinfo") return json(200, { sub: "abc123", name: "Test Person" });
  if (u.pathname === "/oauth/v2/accessToken" && scenario === "refresh-timeout") { const e = new Error("timeout"); e.name = "TimeoutError"; throw e; }
  if (u.pathname === "/oauth/v2/accessToken") return json(200, { access_token: "NEWTOKEN-0123456789", expires_in: 5184000, refresh_token: "NEWREFRESH-0123456789", refresh_token_expires_in: 31536000 });
  if (u.pathname === "/v2/assets" && u.searchParams.get("action") === "registerUpload") {
    return json(200, { value: {
      uploadMechanism: { "com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest": { headers: {}, uploadUrl: "https://api.linkedin.com/mediaUpload/TEST/feedshare-uploadedImage/0" } },
      asset: "urn:li:digitalmediaAsset:TEST",
    } });
  }
  if (u.pathname.startsWith("/mediaUpload/")) {
    if (scenario === "upload-500") return json(500, { message: "upload broke" });
    return new Response(null, { status: 201 });
  }
  if (u.pathname === "/v2/ugcPosts") {
    const n = counter && existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;
    if (counter) writeFileSync(counter, String(n));
    if (scenario === "503-then-ok" && n === 1) return json(503, { message: "busy" });
    if (scenario === "502") return json(502, { message: "bad gateway" });
    if (scenario === "422") return json(422, { message: "Content is a duplicate" });
    if (scenario === "401") return json(401, { message: "Invalid access token" });
    if (scenario === "timeout") { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
    if (scenario === "offline") { const e = new TypeError("fetch failed"); e.cause = { code: "ENOTFOUND" }; throw e; }
    return json(201, { id: `urn:li:share:${n}` }, { "x-restli-id": `urn:li:share:${n}` });
  }
  return json(404, { message: "not mocked" });
};
