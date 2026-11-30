import http from "node:http";
import https from "node:https";

// UISP NMS API client (device management, not CRM). Only meaningful for
// Ubiquiti gear: UISP's MikroTik entries are maintained by hand, so callers
// should skip them (see isMikrotikModel).

export interface UispDevice {
  id: string;
  name: string;
  /** Model name for display: "LiteBeam 5AC". */
  model: string;
  /** Model code: "LBE-5AC-Gen2", "LAP-120", "AF60-LR". */
  modelCode: string;
  vendor: string;
  type: string;
  /** UISP's role: "ap", "station", "router", "switch", "gpon", ... */
  role: string;
  /** "ap-ptmp", "ap-ptmp-airmax-ac", "sta-ptmp", "ap-ptp", "sta-ptp", ...; null for wired gear. */
  wirelessMode: string | null;
  /** For a wireless station, the UISP id of the AP it's associated with (kept while it's offline). */
  apId: string | null;
  mac: string;
  /** Management IP without the prefix length, if UISP knows it. */
  ipAddress: string | null;
  status: string;
  /** When UISP last heard from the device (ISO), if ever. */
  lastSeen: string | null;
  /** Wireless capacity UISP measured for this radio's link, in Mbps. */
  downlinkCapacityMbps: number | null;
  uplinkCapacityMbps: number | null;
}

// Model names: RBOmniTikPG-5HacD, RBSXTsqG-5acD, CRS310..., Hexs-RB760iGS
const MIKROTIK_MODEL_RE = /^(RB|CRS|CCR|CSS|hEX|hAP|LHG|SXT|Chateau|L009|C52|wAP|cAP)/i;

export function isMikrotikDevice(device: Pick<UispDevice, "vendor" | "type" | "model">): boolean {
  if (`${device.vendor} ${device.type}`.toLowerCase().includes("mikrotik")) return true;
  return MIKROTIK_MODEL_RE.test(device.model);
}

/**
 * Fetch every device known to UISP NMS.
 *
 * NYC Mesh's UISP serves a self-signed certificate inside the mesh, so TLS
 * verification is skipped unless `verifyTls` is set.
 */
export async function getUispDevices(
  baseUrl: string,
  token: string,
  opts?: { verifyTls?: boolean; timeoutMs?: number },
): Promise<UispDevice[]> {
  const base = baseUrl.replace(/\/+$/, "").replace(/\/nms\/api\/v2\.1$/, "");
  const payload = await getJson(`${base}/nms/api/v2.1/devices`, { "x-auth-token": token }, opts);

  return parseUispDevices(payload);
}

/** UISP NMS /devices JSON → UispDevice[] (also used on saved snapshots). */
export function parseUispDevices(payload: unknown): UispDevice[] {
  if (!Array.isArray(payload)) {
    throw new Error(`Unexpected UISP /devices response format: ${typeof payload}`);
  }

  const devices: UispDevice[] = [];
  for (const raw of payload) {
    const ident = raw?.identification ?? {};
    const overview = raw?.overview ?? {};
    if (!ident.id) continue;

    devices.push({
      id: ident.id,
      name: ident.name || ident.hostname || "",
      model: ident.modelName || ident.model || "",
      modelCode: ident.model || "",
      vendor: ident.vendorName || ident.vendor || "",
      type: ident.type || "",
      role: ident.role || "",
      wirelessMode: overview.wirelessMode || null,
      apId: raw?.attributes?.apDevice?.id || null,
      mac: String(ident.mac ?? "").toLowerCase(),
      ipAddress: typeof raw?.ipAddress === "string" ? raw.ipAddress.split("/")[0] || null : null,
      status: overview.status || "",
      lastSeen: parseIsoDate(overview.lastSeen),
      downlinkCapacityMbps: bpsToMbps(overview.downlinkCapacity),
      uplinkCapacityMbps: bpsToMbps(overview.uplinkCapacity),
    });
  }

  return devices;
}

/** A device-to-device link UISP knows about (wireless, or a wired port between two devices). */
export interface UispDataLink {
  fromId: string;
  toId: string;
  /** True when either end is a radio: a wireless link, not a cable. */
  wireless: boolean;
}

/**
 * UISP NMS /data-links JSON → links between two known devices. Links to a site or to an
 * unknown device (no `to.device`) are dropped.
 */
export function parseUispDataLinks(payload: unknown): UispDataLink[] {
  if (!Array.isArray(payload)) {
    throw new Error(`Unexpected UISP /data-links response format: ${typeof payload}`);
  }
  const links: UispDataLink[] = [];
  for (const raw of payload) {
    const from = raw?.from?.device?.identification;
    const to = raw?.to?.device?.identification;
    if (!from?.id || !to?.id || from.id === to.id) continue;
    links.push({
      fromId: from.id,
      toId: to.id,
      wireless: from.category === "wireless" || to.category === "wireless",
    });
  }
  return links;
}

/** Fetch UISP's data links (which device talks to which). */
export async function getUispDataLinks(
  baseUrl: string,
  token: string,
  opts?: { verifyTls?: boolean; timeoutMs?: number },
): Promise<UispDataLink[]> {
  return parseUispDataLinks(await getUispRaw(baseUrl, token, "/data-links", opts));
}

/**
 * GET any UISP NMS v2.1 endpoint (e.g. "/devices", "/data-links") as parsed JSON,
 * unprocessed. For tools that snapshot UISP data.
 */
export function getUispRaw(
  baseUrl: string,
  token: string,
  endpoint: string,
  opts?: { verifyTls?: boolean; timeoutMs?: number },
): Promise<unknown> {
  const base = baseUrl.replace(/\/+$/, "").replace(/\/nms\/api\/v2\.1$/, "");
  return getJson(`${base}/nms/api/v2.1${endpoint}`, { "x-auth-token": token }, opts);
}

/** One wired port of a UISP device, as UISP last heard it from the device. */
export interface UispEthernetPort {
  /** Interface name: "eth0", "data", "port5". */
  name: string;
  /** UISP's display name ("Eth 0", "Ethernet Port") or the port description. */
  label: string;
  /** User-set description, "" when none. */
  description: string;
  mac: string;
  /** MAC of the device at the other end of the cable, when UISP knows it. */
  connectedMac: string;
  /** Negotiated speed. */
  rateMbps: number;
  fullDuplex: boolean;
  /** Speed set in the device's config: "auto", or a forced one like "100-full". */
  configuredSpeed: string;
  /** rx/tx error counter, if reported. */
  errors: number | null;
  totalBytes: number;
}

/**
 * Wired ports with a link, from UISP's `/devices/{id}/interfaces`. Ubiquiti
 * radios report their ethernet port (eth0, "data"); switches report "portN".
 */
export function parseUispInterfaces(raw: unknown): UispEthernetPort[] {
  if (!Array.isArray(raw)) return [];
  const ports: UispEthernetPort[] = [];
  for (const iface of raw) {
    const ident = iface?.identification ?? {};
    const status = iface?.status ?? {};
    if (!["eth", "port"].includes(ident.type) || status.plugged === false) continue;
    const speed = parseUispSpeed(status.currentSpeed);
    if (!speed || !ident.name) continue;
    const stats = iface?.statistics ?? {};
    ports.push({
      name: ident.name,
      label: ident.displayName || ident.name,
      description: ident.description || "",
      mac: String(ident.mac ?? "").toLowerCase(),
      connectedMac: String(ident.connectedMac ?? "").toLowerCase(),
      rateMbps: speed.mbps,
      fullDuplex: speed.fullDuplex,
      configuredSpeed: status.speed || iface?.speeds?.speed || "",
      errors: typeof stats.errors === "number" ? stats.errors : null,
      totalBytes: (Number(stats.rxbytes) || 0) + (Number(stats.txbytes) || 0),
    });
  }
  return ports;
}

/** "1000-full", "100-half", "10000-full" → Mbps and duplex; null for anything else. */
export function parseUispSpeed(value: unknown): { mbps: number; fullDuplex: boolean } | null {
  const match = typeof value === "string" ? /^(\d+)-(full|half)$/.exec(value) : null;
  return match ? { mbps: Number(match[1]), fullDuplex: match[2] === "full" } : null;
}

/** A device's wired ports from UISP NMS (one request per device). */
export async function getUispInterfaces(
  baseUrl: string,
  token: string,
  deviceId: string,
  opts?: { verifyTls?: boolean; timeoutMs?: number },
): Promise<UispEthernetPort[]> {
  const base = baseUrl.replace(/\/+$/, "").replace(/\/nms\/api\/v2\.1$/, "");
  const payload = await getJson(
    `${base}/nms/api/v2.1/devices/${encodeURIComponent(deviceId)}/interfaces`,
    { "x-auth-token": token },
    opts,
  );
  if (!Array.isArray(payload)) {
    throw new Error(`Unexpected UISP /interfaces response format: ${typeof payload}`);
  }
  return parseUispInterfaces(payload);
}

function parseIsoDate(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function bpsToMbps(value: unknown): number | null {
  return typeof value === "number" && value > 0 ? value / 1_000_000 : null;
}

function getJson(
  url: string,
  headers: Record<string, string>,
  opts?: { verifyTls?: boolean; timeoutMs?: number },
  redirectsLeft = 5,
): Promise<unknown> {
  const target = new URL(url);
  const client = target.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    const request = client.get(
      target,
      {
        headers: { Accept: "application/json", ...headers },
        rejectUnauthorized: opts?.verifyTls ?? false,
        timeout: opts?.timeoutMs ?? 60_000,
      },
      (response) => {
        const status = response.statusCode ?? 0;

        // Follow redirects (e.g. UISP sending http:// to https://), like Python's urllib does.
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          if (redirectsLeft <= 0) {
            reject(new Error(`Too many redirects fetching ${url}`));
            return;
          }
          const next = new URL(response.headers.location, target).toString();
          getJson(next, headers, opts, redirectsLeft - 1).then(resolve, reject);
          return;
        }

        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (status >= 400) {
            reject(new Error(`HTTP ${status} for GET ${url}: ${text.slice(0, 300)}`));
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : null);
          } catch {
            reject(
              new Error(
                `Expected JSON from ${url} but got HTTP ${status} ${response.headers["content-type"] ?? ""}: ${text.slice(0, 120)}`,
              ),
            );
          }
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error(`Timed out fetching ${url}`)));
    request.on("error", reject);
  });
}
