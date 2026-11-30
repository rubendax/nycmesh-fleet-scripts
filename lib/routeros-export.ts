// Parse a RouterOS `/export` into the facts the OSPF link model needs: which
// OSPF interfaces exist and what they cost, which bridges are port-isolated,
// point-to-point addresses, VLANs relayed at layer 2 without being routed, and
// which AP each wireless station associates with.
//
// Works on RouterOS 6 and 7 exports, terse (`/path add ...` on one line) or not.

export interface ExportCommand {
  path: string;
  action: "add" | "set";
  props: Record<string, string>;
  /** The `[ find key=value ]` selector of a `set`, if any. */
  find: Record<string, string>;
}

/** Split an export into commands, joining wrapped lines. */
export function parseExport(text: string): ExportCommand[] {
  const commands: ExportCommand[] = [];
  let context = "";
  for (const rawLine of text.replace(/\\\r?\n\s*/g, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const tokens = tokenize(line);
    let index = 0;
    if (tokens[0]?.startsWith("/")) {
      const pathWords: string[] = [];
      while (index < tokens.length && !isAction(tokens[index]) && !tokens[index].includes("=")) {
        pathWords.push(tokens[index]);
        index += 1;
      }
      context = pathWords.join(" ");
    }
    const action = tokens[index];
    if (!isAction(action)) continue;
    index += 1;

    const find: Record<string, string> = {};
    const props: Record<string, string> = {};
    if (tokens[index] === "[") {
      index += 1;
      while (index < tokens.length && tokens[index] !== "]") {
        const [key, value] = splitPair(tokens[index]);
        if (key && key !== "find") find[key] = value;
        index += 1;
      }
      index += 1;
    }
    for (; index < tokens.length; index += 1) {
      const [key, value] = splitPair(tokens[index]);
      if (key) props[key] = value;
    }
    commands.push({ path: context, action, props, find });
  }
  return commands;
}

function isAction(token: string | undefined): token is "add" | "set" {
  return token === "add" || token === "set";
}

function splitPair(token: string): [string, string] {
  const at = token.indexOf("=");
  return at <= 0 ? ["", ""] : [token.slice(0, at), token.slice(at + 1)];
}

/** Whitespace-separated tokens; double quotes group (and are removed), `[` and `]` stand alone. */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (inQuotes) {
      if (char === "\\" && i + 1 < line.length) {
        current += line[i + 1];
        i += 1;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
      hasToken = true;
    } else if (char === " " || char === "\t") {
      if (hasToken || current) tokens.push(current);
      current = "";
      hasToken = false;
    } else if ((char === "[" || char === "]") && !current) {
      tokens.push(char);
    } else {
      current += char;
    }
  }
  if (hasToken || current) tokens.push(current);
  return tokens;
}

// ── Facts ─────────────────────────────────────────────────────────────────

export interface ExportAddress {
  ip: string;
  /** Prefix length; 32 for RouterOS 6's `address=A network=B` point-to-point form. */
  prefix: number;
  /** The far end, for a point-to-point address: the other host of a /30 or /31, or `network=`. */
  peer: string | null;
  interface: string;
}

export interface ExportBridge {
  name: string;
  ports: string[];
  /** Ports can't forward to each other: a forward-drop filter on the bridge, or one horizon on every port. */
  isolated: boolean;
  hasAddress: boolean;
}

export interface ExportWireless {
  name: string;
  mode: string;
  ssid: string;
  /** For an AP: false when stations may talk to each other directly; null when unknown. */
  isolated: boolean | null;
  /** Bridge the interface is a port of. */
  bridge: string | null;
}

export interface RouterExportFacts {
  /** OSPF interfaces by interface name. */
  ospfInterfaces: Map<string, { cost: number; networkType: string }>;
  bridges: Map<string, ExportBridge>;
  addresses: ExportAddress[];
  /** VLAN interfaces by name. */
  vlans: Map<string, { vlanId: number; parent: string }>;
  wireless: ExportWireless[];
  /** Bridges with no address and no OSPF that carry VLANs: layer-2 relays. */
  vlanRelays: { bridge: string; vlanIds: number[] }[];
  /** `/system identity` name (e.g. "nycmesh-1340-omni"); null when the export doesn't set one. */
  identity: string | null;
}

const DEFAULT_OSPF_COST = 10;

export function exportFacts(commands: ExportCommand[]): RouterExportFacts {
  const enabled = commands.filter((command) => command.props.disabled !== "yes");
  const at = (path: string) => enabled.filter((command) => command.path === path);

  const ospfInterfaces = new Map<string, { cost: number; networkType: string }>();
  for (const command of at("/routing ospf interface")) {
    if (!command.props.interface) continue;
    ospfInterfaces.set(command.props.interface, {
      cost: Number(command.props.cost ?? DEFAULT_OSPF_COST),
      networkType: command.props["network-type"] ?? "broadcast",
    });
  }
  for (const command of at("/routing ospf interface-template")) {
    for (const name of (command.props.interfaces ?? "").split(",").filter(Boolean)) {
      ospfInterfaces.set(name, {
        cost: Number(command.props.cost ?? DEFAULT_OSPF_COST),
        networkType: command.props.type ?? "broadcast",
      });
    }
  }

  const vlans = new Map<string, { vlanId: number; parent: string }>();
  for (const command of at("/interface vlan")) {
    const vlanId = Number(command.props["vlan-id"]);
    if (command.props.name && Number.isInteger(vlanId)) {
      vlans.set(command.props.name, { vlanId, parent: command.props.interface ?? "" });
    }
  }

  const addresses: ExportAddress[] = [];
  for (const command of at("/ip address")) {
    const parsed = parseAddress(command.props.address, command.props.network);
    if (parsed && command.props.interface)
      addresses.push({ ...parsed, interface: command.props.interface });
  }
  const addressed = new Set(addresses.map((address) => address.interface));

  // A forward-drop filter whose only match is `in-bridge=X` isolates bridge X; one with no match
  // at all isolates every bridge. Anything narrower (an interface, address, protocol) doesn't.
  const NOT_MATCHERS = new Set([
    "action",
    "chain",
    "comment",
    "disabled",
    "log",
    "log-prefix",
    "in-bridge",
  ]);
  const droppedBridges = new Set<string>();
  let dropsAllForwarding = false;
  for (const command of at("/interface bridge filter")) {
    if (command.props.action !== "drop" || command.props.chain !== "forward") continue;
    if (Object.keys(command.props).some((key) => !NOT_MATCHERS.has(key))) continue;
    if (command.props["in-bridge"]) droppedBridges.add(command.props["in-bridge"]);
    else dropsAllForwarding = true;
  }
  const portsByBridge = new Map<string, { name: string; horizon: string | undefined }[]>();
  for (const command of at("/interface bridge port")) {
    const { bridge, interface: name } = command.props;
    if (!bridge || !name) continue;
    const list = portsByBridge.get(bridge) ?? [];
    list.push({ name, horizon: command.props.horizon });
    portsByBridge.set(bridge, list);
  }
  const bridges = new Map<string, ExportBridge>();
  for (const command of enabled.filter(
    (c) => c.path === "/interface bridge" && c.action === "add",
  )) {
    const name = command.props.name;
    if (!name) continue;
    const ports = portsByBridge.get(name) ?? [];
    // Ports sharing one horizon value can't forward to each other either.
    const horizons = new Set(ports.map((port) => port.horizon));
    const [horizon] = horizons;
    const splitHorizon =
      ports.length > 1 && horizons.size === 1 && horizon !== undefined && horizon !== "none";
    bridges.set(name, {
      name,
      ports: ports.map((port) => port.name),
      isolated: dropsAllForwarding || droppedBridges.has(name) || splitHorizon,
      hasAddress: addressed.has(name),
    });
  }
  const bridgeOf = new Map<string, string>();
  for (const bridge of bridges.values())
    for (const port of bridge.ports) bridgeOf.set(port, bridge.name);

  const wireless: ExportWireless[] = [];
  for (const path of ["/interface wireless", "/interface w60g", "/interface wifi"]) {
    for (const command of at(path)) {
      const name = command.props.name ?? command.find["default-name"] ?? command.find.name;
      if (!name) continue;
      const mode = command.props.mode ?? command.props["configuration.mode"] ?? "";
      const ssid = command.props.ssid ?? command.props["configuration.ssid"] ?? "";
      let isolated: boolean | null = null;
      if (path === "/interface wireless") {
        isolated =
          command.props["default-forwarding"] === "no"
            ? true
            : mode.startsWith("ap")
              ? false
              : null;
      } else if (path === "/interface w60g") {
        // w60g APs isolate their stations unless told not to.
        isolated = command.props["isolate-stations"] !== "no";
      } else if (command.props["datapath.client-isolation"] !== undefined) {
        isolated = command.props["datapath.client-isolation"] === "yes";
      }
      wireless.push({ name, mode, ssid, isolated, bridge: bridgeOf.get(name) ?? null });
    }
  }

  // A relay passes a tag in one port and out another: the same VLAN on two or more ports of one
  // bridge, either as VLAN interfaces or in a vlan-filtering bridge's VLAN table. (One VLAN
  // interface bridged to a radio only maps a local SSID to a tag, e.g. a CAPsMAN cap.)
  const vlanRelays: { bridge: string; vlanIds: number[] }[] = [];
  const filtering = new Set(
    enabled
      .filter((c) => c.path === "/interface bridge" && c.props["vlan-filtering"] === "yes")
      .map((c) => c.props.name),
  );
  const tableMembers = new Map<string, Map<number, number>>();
  for (const command of at("/interface bridge vlan")) {
    const bridge = command.props.bridge;
    if (!bridge || !filtering.has(bridge)) continue;
    const members = [command.props.tagged, command.props.untagged]
      .flatMap((list) => (list ?? "").split(","))
      .filter((port) => port && port !== bridge);
    const counts = tableMembers.get(bridge) ?? new Map<number, number>();
    for (const vlanId of parseVlanIds(command.props["vlan-ids"])) {
      counts.set(vlanId, (counts.get(vlanId) ?? 0) + members.length);
    }
    tableMembers.set(bridge, counts);
  }
  for (const bridge of bridges.values()) {
    if (bridge.hasAddress || ospfInterfaces.has(bridge.name)) continue;
    const counts = new Map<number, number>(tableMembers.get(bridge.name) ?? []);
    for (const port of bridge.ports) {
      const vlanId = vlans.get(port)?.vlanId;
      if (vlanId !== undefined) counts.set(vlanId, (counts.get(vlanId) ?? 0) + 1);
    }
    const vlanIds = [...counts]
      .filter(([, count]) => count >= 2)
      .map(([vlanId]) => vlanId)
      .sort((a, b) => a - b);
    if (vlanIds.length > 0) vlanRelays.push({ bridge: bridge.name, vlanIds });
  }

  const identity = at("/system identity").find((command) => command.props.name)?.props.name ?? null;

  return { ospfInterfaces, bridges, addresses, vlans, wireless, vlanRelays, identity };
}

/** `10,20,100-102` → [10, 20, 100, 101, 102]. */
function parseVlanIds(text: string | undefined): number[] {
  const ids: number[] = [];
  for (const part of (text ?? "").split(",")) {
    const [from, to] = part.split("-").map(Number);
    if (!Number.isInteger(from)) continue;
    const last = Number.isInteger(to) ? Math.min(to, from + 4094) : from;
    for (let id = from; id <= last; id += 1) ids.push(id);
  }
  return ids;
}

/**
 * `10.70.1.2/31` → its /31 peer; `10.70.1.1/30` → the other host;
 * RouterOS 6's `address=10.70.1.1 network=10.70.1.0` (no prefix) → peer 10.70.1.0.
 */
export function parseAddress(
  address: string | undefined,
  network: string | undefined,
): Omit<ExportAddress, "interface"> | null {
  if (!address) return null;
  const [ip, prefixText] = address.split("/");
  const value = ipv4ToNumber(ip);
  if (value === null) return null;
  if (prefixText === undefined) {
    const peer = network && network !== ip && ipv4ToNumber(network) !== null ? network : null;
    return { ip, prefix: 32, peer };
  }
  const prefix = Number(prefixText);
  let peer: string | null = null;
  if (prefix === 31) peer = numberToIpv4(value ^ 1);
  if (prefix === 30) {
    const host = value & 3;
    if (host === 1 || host === 2) peer = numberToIpv4((value & ~3) + (host === 1 ? 2 : 1));
  }
  return { ip, prefix, peer };
}

export function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

export function numberToIpv4(value: number): string {
  const v = value >>> 0;
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join(".");
}

/** The NN an AP SSID like `nycmesh-1934-north` names; null for templates like `nycmesh-xxxx-omni`. */
export function ssidNetworkNumber(ssid: string): number | null {
  const match = /^nycmesh-(\d{1,5})-/i.exec(ssid);
  return match ? Number(match[1]) : null;
}
