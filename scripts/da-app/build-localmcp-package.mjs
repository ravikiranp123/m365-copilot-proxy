// Build a Microsoft 365 app package (devPreview) declaring a Local MCP Server
// agentConnector (`sentinel-mcp`, dynamic discovery enabled) for Probe 1b.
//
// Output: scripts/da-app/pkg-localmcp/* and scripts/da-app/localmcp-agent.zip
// Usage: node scripts/da-app/build-localmcp-package.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { execFileSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "pkg-localmcp");
const ZIP = join(HERE, "localmcp-agent.zip");
mkdirSync(PKG, { recursive: true });

const APP_ID = "b91e4a20-3f7c-4d8e-a210-6c5d4e3f2a1b";
const SERVER_ID = "sentinel-mcp";

function png(w, h, [r, g, b, a]) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (w * 4 + 1);
    raw[o] = 0;
    for (let x = 0; x < w; x++) {
      const p = o + 1 + x * 4;
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b; raw[p + 3] = a;
    }
  }
  const idat = deflateSync(raw);
  const crcTable = (() => {
    const t = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const t = Buffer.from(type, "ascii");
    const cr = Buffer.alloc(4);
    cr.writeUInt32BE(crc(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, cr]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

writeFileSync(join(PKG, "color.png"), png(192, 192, [0, 120, 212, 255]));
writeFileSync(join(PKG, "outline.png"), png(32, 32, [255, 255, 255, 255]));

const manifest = {
  $schema: "https://developer.microsoft.com/en-us/json-schemas/teams/vDevPreview/MicrosoftTeams.schema.json",
  manifestVersion: "devPreview",
  version: "1.0.0",
  id: APP_ID,
  developer: {
    name: "Local MCP Probe",
    websiteUrl: "https://localhost",
    privacyUrl: "https://localhost/privacy",
    termsOfUseUrl: "https://localhost/terms",
  },
  name: {
    short: "Sentinel Local MCP",
    full: "Sentinel Local MCP Server Probe",
  },
  description: {
    short: "Local MCP server probe for dynamic tool discovery.",
    full: "Registers the local MCP server identifier sentinel-mcp with anonymous authorization and dynamic discovery enabled.",
  },
  icons: {
    color: "color.png",
    outline: "outline.png",
  },
  accentColor: "#0078D4",
  agentConnectors: [
    {
      id: SERVER_ID,
      displayName: "Sentinel Local MCP",
      description: "Local MCP server exposing getMagicSentinel via dynamic discovery.",
      toolSource: {
        localMcpServer: {
          mcpServerIdentifier: SERVER_ID,
          authorization: {
            type: "None",
          },
        },
      },
    },
  ],
};

writeFileSync(join(PKG, "manifest.json"), JSON.stringify(manifest, null, 2));
execFileSync("zip", ["-j", "-q", ZIP, join(PKG, "manifest.json"), join(PKG, "color.png"), join(PKG, "outline.png")]);

console.log(`[build-localmcp] wrote ${ZIP}`);
console.log(`[build-localmcp] appId=${APP_ID} mcpServerIdentifier=${SERVER_ID}`);
