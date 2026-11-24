import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

let hasDeps = true;
try {
  import.meta.resolve("axios");
  import.meta.resolve("pg");
  import.meta.resolve("ioredis");
} catch {
  hasDeps = false;
}

if (!hasDeps) {
  const hookSource = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === "axios" || specifier === "pg" || specifier === "ioredis" || specifier === "dotenv/config") {
        return { url: "mock:" + specifier, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
    export async function load(url, context, nextLoad) {
      if (url === "mock:axios") {
        return { format: "module", source: "export default { get: async () => ({ data: '' }) };", shortCircuit: true };
      }
      if (url === "mock:pg") {
        return { format: "module", source: "export default { Pool: class { on() {} query() { return { rows: [] }; } connect() {} } };", shortCircuit: true };
      }
      if (url === "mock:ioredis") {
        return { format: "module", source: "export default class Redis { on() {} };", shortCircuit: true };
      }
      if (url === "mock:dotenv/config") {
        return { format: "module", source: "export {};", shortCircuit: true };
      }
      return nextLoad(url, context);
    }
  `;
  register("data:text/javascript;base64," + Buffer.from(hookSource).toString("base64"));
}

const { parseM3UContent } = await import("../src/services/m3uParser.js");
const { parseM3uToRows } = await import("../src/services/m3uImport.js");
const { resolveStreamHeaders } = await import("../src/utils/iptvStreamUrl.js");
const { generateStreamToken } = await import("../src/services/streamToken.js");

test("parses #EXTVLCOPT and #KODIPROP Widevine M3U entry", () => {
  const m3u = `#EXTM3U
#EXTINF:-1 group-title="Nasional" tvg-logo="https://wsrv.nl/?w=1280&h=720&fit=contain&cbg=ffffff&url=https://images.indihometv.com/images/channels/image_ch_sctv.png",SCTV | VS
#EXTVLCOPT:http-user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64)
#EXTVLCOPT:http-referrer=https://www.visionplus.id/
#KODIPROP:inputstream.adaptive.license_type=com.widevine.alpha
#KODIPROP:inputstream.adaptive.license_key=http://liveloveyou.my.id/gvision/widevine.php?id=8&r
https://d3b0v7fggu5zwm.cloudfront.net/out/v1/9e9aba7068ca4c7f8a73381bef5f8742/index.mpd`;

  const rows = parseM3uToRows(m3u);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    name: "SCTV | VS",
    stream_url: "https://d3b0v7fggu5zwm.cloudfront.net/out/v1/9e9aba7068ca4c7f8a73381bef5f8742/index.mpd",
    category: "Nasional",
    logo_url: "https://wsrv.nl/?w=1280&h=720&fit=contain&cbg=ffffff&url=https://images.indihometv.com/images/channels/image_ch_sctv.png",
    drm_type: "com.widevine.alpha",
    drm_key: "http://liveloveyou.my.id/gvision/widevine.php?id=8&r",
    user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    referer: "https://www.visionplus.id/",
    source_category: "m3u",
    epg_id: null,
  });

  const headers = resolveStreamHeaders(rows[0].stream_url, rows[0].user_agent, rows[0].referer);
  const { streamUrl } = generateStreamToken(headers.url, 1);
  assert.equal(streamUrl, "https://d3b0v7fggu5zwm.cloudfront.net/out/v1/9e9aba7068ca4c7f8a73381bef5f8742/index.mpd");
  assert.equal(headers.userAgent, "Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
  assert.equal(headers.referer, "https://www.visionplus.id/");
});

test("parses ClearKey, BOM, >5 directives, commas in quotes, and pipe URL fallback", () => {
  const m3u = `\uFEFF#EXTM3U
#EXTINF:-1 tvg-id="rcti.id" group-title="News, Entertainment" tvg-logo="https://example.com/a,b.png",RCTI HD
#EXTVLCOPT:http-user-agent=CustomUA/1.0
#EXTVLCOPT:http-referer=https://example.com/ref
#KODIPROP:inputstream.adaptive.manifest_type=mpd
#KODIPROP:inputstream.adaptive.stream_headers=User-Agent=IgnoredBecauseVlcOpt&Referer=https%3A%2F%2Ffallback.example%2F
#KODIPROP:inputstream.adaptive.license_type=org.w3.clearkey
#KODIPROP:inputstream.adaptive.license_key=0123456789abcdef0123456789abcdef:fedcba9876543210fedcba9876543210
https://cdn.example.com/live/index.mpd

#EXTINF:-1,Missing URL Should Not Steal Next
#EXTINF:-1,Pipe Channel
#EXTHTTP:{"User-Agent":"HttpUA/2.0","Referer":"https://http.example/"}
https://cdn.example.com/hls/live.m3u8|user-agent=PipeUA/3.0`;

  const parsed = parseM3UContent(m3u);
  assert.equal(parsed.length, 2);

  const rows = parseM3uToRows(m3u);
  assert.equal(rows[0].name, "RCTI HD");
  assert.equal(rows[0].category, "News, Entertainment");
  assert.equal(rows[0].epg_id, "rcti.id");
  assert.equal(rows[0].drm_type, "org.w3.clearkey");
  assert.equal(rows[0].drm_key, "0123456789abcdef0123456789abcdef:fedcba9876543210fedcba9876543210");
  assert.equal(rows[0].user_agent, "CustomUA/1.0");
  assert.equal(rows[0].referer, "https://example.com/ref");

  assert.equal(rows[1].name, "Pipe Channel");
  assert.equal(rows[1].stream_url, "https://cdn.example.com/hls/live.m3u8");
  assert.equal(rows[1].user_agent, "HttpUA/2.0");
  assert.equal(rows[1].referer, "https://http.example/");
});

test("infers drm_type when license_key is present without license_type", () => {
  const m3u = `#EXTM3U
#EXTINF:-1,ClearKey No Type
#KODIPROP:inputstream.adaptive.license_key={"keys":[{"kty":"oct","k":"abc","kid":"def"}]}
https://cdn.example.com/1.mpd
#EXTINF:-1,Widevine No Type
#KODIPROP:inputstream.adaptive.license_key=https://license.example.com/wv|User-Agent=foo|R{SSM}|
https://cdn.example.com/2.mpd`;

  const rows = parseM3uToRows(m3u);
  assert.equal(rows[0].drm_type, "org.w3.clearkey");
  assert.equal(rows[1].drm_type, "com.widevine.alpha");
  assert.equal(rows[1].drm_key, "https://license.example.com/wv");
});
