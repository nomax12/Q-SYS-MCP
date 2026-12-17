import dgram from "node:dgram";

export const QDP_MULTICAST_GROUP = "224.0.23.175";
export const QDP_DEFAULT_PORT = 2467;

export interface QdpDiscoveredDevice {
  name: string;
  type: string;
  platform?: string;
  partNumber?: string;
  firmwareVersion?: string;
  lanAIp?: string;
  lanBIp?: string;
  sourceIp: string;
  sourcePort: number;
  isCore: boolean;
  designName?: string;
  lastSeen: string;
  packetCount: number;
  rawFields: Record<string, string>;
}

export interface QdpScanOptions {
  /** How long to listen for QDP multicast beacons (default 2500ms; Q-SYS devices beacon ~1/sec). */
  durationMs?: number;
  /** Multicast group IP (default 224.0.23.175). */
  multicastGroup?: string;
  /** UDP port to bind (default 2467). */
  port?: number;
  /** Optional local interface IP to join multicast on. */
  interfaceAddress?: string;
  /** Set false in unit tests when sending unicast UDP packets to localhost. */
  joinMulticast?: boolean;
}

export interface QdpReconciliationItem {
  missingComponentName: string;
  missingComponentType: string;
  matchType: "exact_name" | "likely_typo_or_case" | "type_match_different_name" | "not_seen_on_qdp";
  matchedDevice?: QdpDiscoveredDevice;
  suggestion: string;
}

function extractXmlFields(xml: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const stack: Array<{ name: string; textParts: string[]; hasChild: boolean }> = [];
  const leafEntries: Array<{ key: string; val: string; depth: number }> = [];
  const attrEntries: Array<{ key: string; val: string; depth: number }> = [];

  const tokenRegex =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\s*(\/?)\s*([A-Za-z0-9_:-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)\s*>|([^<]+)/g;
  const attrRegex = /\b([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(xml)) !== null) {
    if (m[1] !== undefined) {
      // CDATA section
      if (stack.length > 0) {
        stack[stack.length - 1]!.textParts.push(m[1]);
      }
      continue;
    }

    if (m[6] !== undefined) {
      // Text node
      if (stack.length > 0) {
        stack[stack.length - 1]!.textParts.push(m[6]);
      }
      continue;
    }

    if (m[3] === undefined) {
      // Comment or XML declaration
      continue;
    }

    const isClosing = m[2] === "/";
    const tagName = m[3];
    const attrText = m[4] ?? "";
    const isSelfClosing = m[5] === "/";

    if (!isClosing) {
      if (stack.length > 0) {
        stack[stack.length - 1]!.hasChild = true;
      }
      const depth = stack.length + 1;
      attrRegex.lastIndex = 0;
      let am: RegExpExecArray | null;
      while ((am = attrRegex.exec(attrText)) !== null) {
        const key = am[1]!.toLowerCase();
        const val = (am[2] ?? am[3] ?? "").trim();
        if (val.length > 0) {
          attrEntries.push({ key, val, depth });
        }
      }
      if (!isSelfClosing) {
        stack.push({ name: tagName, textParts: [], hasChild: false });
      }
    } else {
      const target = tagName.toLowerCase();
      let idx = -1;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.name.toLowerCase() === target) {
          idx = i;
          break;
        }
      }
      if (idx >= 0) {
        const depth = idx + 1;
        const frame = stack[idx]!;
        stack.length = idx;
        if (!frame.hasChild) {
          const val = frame.textParts.join("").trim();
          if (val.length > 0) {
            leafEntries.push({ key: frame.name.toLowerCase(), val, depth });
          }
        }
      }
    }
  }

  // Prefer shallower leaf tags (direct children under root) over deeper nested tags
  leafEntries.sort((a, b) => a.depth - b.depth);
  for (const entry of leafEntries) {
    if (!(entry.key in fields)) {
      fields[entry.key] = entry.val;
    }
  }

  attrEntries.sort((a, b) => a.depth - b.depth);
  for (const attr of attrEntries) {
    if (!(attr.key in fields)) {
      fields[attr.key] = attr.val;
    }
  }

  return fields;
}

/**
 * Parses a single QDP UDP packet payload (XML) into a normalized QdpDiscoveredDevice.
 */
export function parseQdpPacket(
  payload: Buffer | string,
  rinfo: { address: string; port: number }
): QdpDiscoveredDevice | null {
  const text = Buffer.isBuffer(payload) ? payload.toString("utf8") : payload;
  if (!text.includes("<")) return null;

  const fields = extractXmlFields(text);
  if (Object.keys(fields).length === 0) return null;

  const name =
    fields.name ??
    fields.hostname ??
    fields.device_name ??
    fields.devicename ??
    `unknown-${rinfo.address}`;
  const type =
    fields.type ??
    fields.device_type ??
    fields.model ??
    fields.part ??
    "Q-SYS Device";
  const platform = fields.platform ?? fields.model ?? fields.type;
  const partNumber = fields.part ?? fields.part_number ?? fields.sku;
  const firmwareVersion = fields.version ?? fields.firmware ?? fields.fw_version ?? fields.os_version;
  const lanAIp = fields.lan_a_ip ?? fields.ip ?? fields.lan_a ?? rinfo.address;
  const lanBIp = fields.lan_b_ip ?? fields.lan_b;
  const designName = fields.design ?? fields.design_name ?? fields.designname;

  const isCore =
    /core/i.test(type) ||
    /core/i.test(platform ?? "") ||
    fields.is_core === "true" ||
    fields.is_core === "1";

  return {
    name,
    type,
    platform,
    partNumber,
    firmwareVersion,
    lanAIp,
    lanBIp,
    sourceIp: rinfo.address,
    sourcePort: rinfo.port,
    isCore,
    designName,
    lastSeen: new Date().toISOString(),
    packetCount: 1,
    rawFields: fields,
  };
}

/**
 * Listens for Q-SYS Discovery Protocol (QDP) UDP multicast beacons on the local LAN.
 */
export async function scanQdpDevices(
  options: QdpScanOptions = {}
): Promise<QdpDiscoveredDevice[]> {
  const durationMs = Math.max(100, Math.min(options.durationMs ?? 2500, 15_000));
  const multicastGroup = options.multicastGroup ?? QDP_MULTICAST_GROUP;
  const port = options.port ?? QDP_DEFAULT_PORT;
  const joinMulticast = options.joinMulticast ?? true;

  const discovered = new Map<string, QdpDiscoveredDevice>();

  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let finished = false;
    let timer: NodeJS.Timeout | null = null;

    const finish = (err?: Error) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Ignore already-closed socket
      }
      if (err) reject(err);
      else resolve([...discovered.values()]);
    };

    socket.on("error", (err) => {
      finish(new Error(`QDP scanner socket error on port ${port}: ${err.message}`));
    });

    socket.on("message", (msg, rinfo) => {
      const parsed = parseQdpPacket(msg, rinfo);
      if (!parsed) return;
      const key = `${parsed.sourceIp}|${parsed.name.toLowerCase()}`;
      const existing = discovered.get(key);
      if (existing) {
        existing.packetCount += 1;
        existing.lastSeen = parsed.lastSeen;
      } else {
        discovered.set(key, parsed);
      }
    });

    socket.bind(port, () => {
      if (joinMulticast) {
        try {
          if (options.interfaceAddress) {
            socket.addMembership(multicastGroup, options.interfaceAddress);
          } else {
            socket.addMembership(multicastGroup);
          }
        } catch (err) {
          finish(
            new Error(
              `Failed to join QDP multicast group ${multicastGroup}: ${(err as Error).message}`
            )
          );
          return;
        }
      }

      timer = setTimeout(() => finish(), durationMs);
    });
  });
}

function normalizeName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Cross-references QDP-discovered LAN devices against components reported as Missing/Not Present
 * on a Core to pinpoint hostname typos, IP/subnet mismatches, or powered-off hardware.
 */
export function reconcileQdpWithMissingComponents(
  missingComponents: Array<{ name: string; type: string }>,
  qdpDevices: QdpDiscoveredDevice[]
): QdpReconciliationItem[] {
  return missingComponents.map((missing) => {
    // 1. Exact name match
    const exact = qdpDevices.find((d) => d.name === missing.name);
    if (exact) {
      return {
        missingComponentName: missing.name,
        missingComponentType: missing.type,
        matchType: "exact_name",
        matchedDevice: exact,
        suggestion: `Device "${exact.name}" IS advertising on QDP at ${exact.lanAIp ?? exact.sourceIp} (fw ${exact.firmwareVersion ?? "unknown"}), yet the Core reports it Missing. Check subnet/mask, VLAN routing, or firmware compatibility with the Core.`,
      };
    }

    // 2. Case/punctuation-insensitive match (hostname typo)
    const normMissing = normalizeName(missing.name);
    const fuzzy = qdpDevices.find((d) => normalizeName(d.name) === normMissing);
    if (fuzzy) {
      return {
        missingComponentName: missing.name,
        missingComponentType: missing.type,
        matchType: "likely_typo_or_case",
        matchedDevice: fuzzy,
        suggestion: `Hostname mismatch! Design expects "${missing.name}", but QDP sees "${fuzzy.name}" at ${fuzzy.lanAIp ?? fuzzy.sourceIp}. Rename the device in Peripheral Manager or update its name in Q-SYS Designer.`,
      };
    }

    // 3. Low-confidence hint: same hardware type seen on LAN under a different name
    const normType = normalizeName(missing.type);
    const typeMatch = qdpDevices.find((d) => {
      const normDevType = normalizeName(d.type);
      return (
        normType.length >= 3 &&
        normDevType.length >= 3 &&
        (normDevType.includes(normType) || normType.includes(normDevType))
      );
    });
    if (typeMatch) {
      return {
        missingComponentName: missing.name,
        missingComponentType: missing.type,
        matchType: "type_match_different_name",
        matchedDevice: typeMatch,
        suggestion: `[Low-confidence hint] No QDP device named "${missing.name}", but a possibly similar ${typeMatch.type} named "${typeMatch.name}" is online at ${typeMatch.lanAIp ?? typeMatch.sourceIp}. Verify manually whether this is the missing unit.`,
      };
    }

    // 4. Not seen on QDP at all
    return {
      missingComponentName: missing.name,
      missingComponentType: missing.type,
      matchType: "not_seen_on_qdp",
      suggestion: `"${missing.name}" (${missing.type}) was NOT seen on QDP multicast (${QDP_MULTICAST_GROUP}:${QDP_DEFAULT_PORT}). Check physical power / PoE++ budget, Ethernet link, or whether QDP multicast is blocked on this VLAN.`,
    };
  });
}
