import axios from "axios";

const STREAM_URL_PATTERN = /^([a-z0-9+.-]+:\/\/|\/|\.)/i;

function stripOuterQuotes(value) {
  if (!value) return value;
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1).trim();
  }
  return value;
}

function extractExtinfTitle(meta) {
  let inQuotes = false;
  for (let idx = 0; idx < meta.length; idx++) {
    const ch = meta[idx];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      return meta.slice(idx + 1).trim();
    }
  }
  return meta.match(/,([^,]+)$/)?.[1]?.trim() || "";
}

function normalizeKodiLicenseKey(raw) {
  const val = stripOuterQuotes(raw.trim());
  if (!val) return null;
  if (/^https?:\/\//i.test(val)) {
    const pipeIdx = val.indexOf("|");
    return (pipeIdx !== -1 ? val.slice(0, pipeIdx) : val).trim() || null;
  }
  return val;
}

function applyStreamHeaders(target, raw) {
  for (const part of raw.split("&")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    let val = part.slice(eq + 1).trim();
    try {
      val = decodeURIComponent(val);
    } catch {
      // Keep raw value if not percent-encoded
    }
    val = stripOuterQuotes(val);
    if (!val) continue;
    if (key === "user-agent" && !target.userAgent) target.userAgent = val;
    else if ((key === "referer" || key === "referrer") && !target.referer) target.referer = val;
  }
}

function applyJsonHeaders(target, rawJson) {
  try {
    const obj = JSON.parse(rawJson);
    if (!obj || typeof obj !== "object") return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== "string" || !v.trim()) continue;
      const key = k.trim().toLowerCase();
      if (key === "user-agent") target.userAgent = v.trim();
      else if (key === "referer" || key === "referrer") target.referer = v.trim();
    }
  } catch {
    // Ignore malformed #EXTHTTP JSON
  }
}

export async function parseM3UFromUrl(url) {
  const { data } = await axios.get(url, { timeout: 15000, responseType: "text" });
  return parseM3UContent(typeof data === "string" ? data : String(data));
}

export function parseM3UContent(content) {
  const lines = String(content)
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const channels = [];

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].toUpperCase().startsWith("#EXTINF")) continue;

    const meta = lines[i];
    let category = meta.match(/group-title="([^"]+)"/i)?.[1]?.trim() || "Lainnya";
    const headers = {
      userAgent: meta.match(/http-user-agent="([^"]+)"/i)?.[1]?.trim() || null,
      referer: meta.match(/http-referr?er="([^"]+)"/i)?.[1]?.trim() || null,
    };
    let drmType = null;
    let drmKey = null;
    let url = null;

    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      const upper = line.toUpperCase();
      if (upper.startsWith("#EXTINF")) break;

      if (upper.startsWith("#EXTVLCOPT:")) {
        const body = line.slice("#EXTVLCOPT:".length);
        const eq = body.indexOf("=");
        if (eq !== -1) {
          const key = body.slice(0, eq).trim().toLowerCase();
          const val = stripOuterQuotes(body.slice(eq + 1).trim());
          if (val) {
            if (key === "http-user-agent") headers.userAgent = val;
            else if (key === "http-referrer" || key === "http-referer") headers.referer = val;
          }
        }
        continue;
      }

      if (upper.startsWith("#KODIPROP:")) {
        const body = line.slice("#KODIPROP:".length);
        const eq = body.indexOf("=");
        if (eq !== -1) {
          const key = body.slice(0, eq).trim().toLowerCase();
          const val = body.slice(eq + 1).trim();
          if (key === "inputstream.adaptive.license_type") {
            drmType = stripOuterQuotes(val) || null;
          } else if (key === "inputstream.adaptive.license_key") {
            drmKey = normalizeKodiLicenseKey(val);
          } else if (key === "inputstream.adaptive.stream_headers") {
            applyStreamHeaders(headers, val);
          }
        }
        continue;
      }

      if (upper.startsWith("#EXTHTTP:")) {
        applyJsonHeaders(headers, line.slice("#EXTHTTP:".length).trim());
        continue;
      }

      if (upper.startsWith("#EXTGRP:")) {
        const grp = line.slice("#EXTGRP:".length).trim();
        if (grp && category === "Lainnya") category = grp;
        continue;
      }

      if (line.startsWith("#")) continue;

      if (STREAM_URL_PATTERN.test(line) || !line.startsWith("#")) {
        url = line;
        i = j;
        break;
      }
    }

    if (!url) continue;

    const name =
      meta.match(/tvg-name="([^"]+)"/i)?.[1]?.trim() ||
      extractExtinfTitle(meta) ||
      "Unknown";

    channels.push({
      name,
      logo: meta.match(/tvg-logo="([^"]+)"/i)?.[1] || null,
      epgId: meta.match(/tvg-id="([^"]+)"/i)?.[1] || null,
      category,
      url,
      drmType,
      drmKey,
      userAgent: headers.userAgent,
      referer: headers.referer,
    });
  }

  return channels;
}

// Generate M3U file untuk user (dengan token per URL)
export function generateM3U(channels, userId) {
  let output = "#EXTM3U\n";

  for (const ch of channels) {
    output += `#EXTINF:-1 tvg-id="${ch.epg_id || ""}" `;
    output += `tvg-logo="${ch.logo_url || ""}" `;
    output += `group-title="${ch.category}",${ch.name}\n`;
    output += `${ch.stream_url}?uid=${userId}&t=${Date.now()}\n`;
  }

  return output;
}
