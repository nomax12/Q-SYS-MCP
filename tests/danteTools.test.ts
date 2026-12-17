import { describe, it, expect } from "vitest";
import { NetaudioClient, type CommandRunner } from "../src/dante/netaudioClient.js";

const SAMPLE_DEVICE_LIST_JSON = JSON.stringify({
  dante: {
    "GEM-ATND1061.local.": {
      name: "GEM-ATND1061",
      availability_state: "online",
      manufacturer: "Audio-Technica",
      model: "ATND1061DAN",
      ipv4: "192.168.50.16",
      mac: "00:0a:45:1a:4f:cf",
      tx_count: 8,
      rx_count: 4,
      sample_rate: 48000,
      encoding: 24,
      active_latency_ms: 1.0,
      clock_role: "Leader",
      channels: {
        transmitters: {
          "1": { name: "CH 1" },
          "6": { name: "CH 6 /AutoMix" },
        },
        receivers: {
          "1": { name: "AEC Ref In" },
        },
      },
    },
    "GEM-Core.local.": {
      name: "GEM-Core",
      availability_state: "online",
      manufacturer: "QSC",
      model: "Q-SYS Core 8 Flex",
      ipv4: "192.168.50.215",
      mac: "00:60:74:eb:f3:2b",
      tx_count: 8,
      rx_count: 8,
      sample_rate: 48000,
      encoding: 24,
      active_latency_ms: 2.0,
      clock_role: "Follower",
      channels: {
        transmitters: { "1": { name: "01 Software-Dante-TX-1" } },
        receivers: { "1": { name: "01 Software-Dante-RX-1" } },
      },
    },
  },
});

const SAMPLE_SUBSCRIPTIONS_JSON = JSON.stringify([
  {
    rx_device: "GEM-ATND1061",
    rx_channel: "AEC Ref In",
    rx_channel_number: 1,
    tx_device: "GEM-Core",
    tx_channel: "01 Software-Dante-TX-1",
    status: {
      state: "connected",
      severity: "ok",
      label: "Subscribed (unicast)",
      transport: "unicast",
    },
  },
]);

describe("Dante MCP Tools (NetaudioClient)", () => {
  it("lists and summarizes Dante devices and subscriptions cleanly", async () => {
    const runner: CommandRunner = async (_bin, args) => {
      if (args.includes("device") && args.includes("list")) {
        return { stdout: SAMPLE_DEVICE_LIST_JSON, stderr: "", exitCode: 0 };
      }
      if (args.includes("subscription") && args.includes("list")) {
        return { stdout: SAMPLE_SUBSCRIPTIONS_JSON, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const client = new NetaudioClient({ runner });
    const devices = await client.listDevices();
    expect(devices).toHaveLength(2);
    expect(devices[0]?.name).toBe("GEM-ATND1061");
    expect(devices[0]?.txChannels.map((c) => c.name)).toEqual(["CH 1", "CH 6 /AutoMix"]);
    expect(devices[1]?.name).toBe("GEM-Core");
    expect(devices[1]?.sampleRateHz).toBe(48000);

    const subs = await client.listSubscriptions();
    expect(subs).toHaveLength(1);
    expect(subs[0]?.rxDevice).toBe("GEM-ATND1061");
    expect(subs[0]?.state).toBe("connected");
  });

  it("diagnoses sample rate mismatches, offline devices, and broken subscriptions", async () => {
    const badDevices = JSON.stringify({
      dante: {
        "Mic.local.": {
          name: "Mic",
          availability_state: "online",
          sample_rate: 44100,
          clock_role: "Leader",
          channels: { transmitters: {}, receivers: {} },
        },
        "Core.local.": {
          name: "Core",
          availability_state: "offline",
          sample_rate: 48000,
          clock_role: "Follower",
          channels: { transmitters: {}, receivers: {} },
        },
      },
    });
    const badSubs = JSON.stringify([
      {
        rx_device: "Core",
        rx_channel: "01 RX",
        tx_device: "Mic",
        tx_channel: "CH 1",
        status: { state: "unresolved", severity: "error", label: "Unresolved" },
      },
    ]);

    const runner: CommandRunner = async (_bin, args) => {
      if (args.includes("device") && args.includes("list")) {
        return { stdout: badDevices, stderr: "", exitCode: 0 };
      }
      if (args.includes("subscription") && args.includes("list")) {
        return { stdout: badSubs, stderr: "", exitCode: 0 };
      }
      if (args.includes("clock")) {
        return { stdout: JSON.stringify({ leader: "Mic" }), stderr: "", exitCode: 0 };
      }
      if (args.includes("issues")) {
        return { stdout: "[]", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const client = new NetaudioClient({ runner });
    const diag = await client.diagnose();
    expect(diag.healthy).toBe(false);
    expect(diag.findings.some((f) => f.category === "device_offline")).toBe(true);
    expect(diag.findings.some((f) => f.category === "subscription_fault")).toBe(true);
  });

  it("handles rename verification even when hardware returns a non-standard ACK", async () => {
    const runner: CommandRunner = async (_bin, args) => {
      if (args.includes("name")) {
        return {
          stdout: "",
          stderr: "device write outcome is unknown: received an invalid acknowledgement",
          exitCode: 1,
        };
      }
      if (args.includes("device") && args.includes("list")) {
        return { stdout: SAMPLE_DEVICE_LIST_JSON, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const client = new NetaudioClient({ runner });
    const res = await client.renameDevice({
      currentName: "mic-1-room-2a-d",
      newName: "GEM-ATND1061",
    });
    expect(res.verified).toBe(true);
    expect(res.warning).toContain("verified online");
  });

  it("self-heals missing third-party routes via netaudio and returns qsys_set_component hints for Q-SYS Software Dante RX", async () => {
    const executedCommands: string[][] = [];
    const runner: CommandRunner = async (_bin, args) => {
      executedCommands.push(args);
      if (args.includes("subscription") && args.includes("list")) {
        return { stdout: SAMPLE_SUBSCRIPTIONS_JSON, stderr: "", exitCode: 0 };
      }
      if (args.includes("subscription") && args.includes("add")) {
        return { stdout: "2@GEM-ATND1061 <- 2@GEM-Core\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const client = new NetaudioClient({ runner });
    const expected = [
      // Already subscribed
      {
        txDevice: "GEM-Core",
        txChannel: "01 Software-Dante-TX-1",
        rxDevice: "GEM-ATND1061",
        rxChannel: "AEC Ref In",
      },
      // Missing third-party RX route -> healed via netaudio
      {
        txDevice: "GEM-Core",
        txChannel: 2,
        rxDevice: "GEM-ATND1061",
        rxChannel: 2,
      },
      // Missing Q-SYS Software Dante RX route -> surfaced with qsys_set_component hint
      {
        txDevice: "GEM-ATND1061",
        txChannel: "CH 1",
        rxDevice: "GEM-Core",
        rxChannel: 1,
        isQsysSoftwareDanteRx: true,
        qsysComponentName: "Software_Dante_RX_Software-Dante-RX-1",
      },
    ];

    const dry = await client.selfHealRoutes(expected, true);
    expect(dry.passed).toBe(true);
    expect(dry.summary.alreadySubscribed).toBe(1);
    expect(dry.summary.planned).toBe(1);
    expect(dry.summary.qsysQrcRequired).toBe(1);
    expect(dry.actions[2]?.qsysToolCallHint?.tool).toBe("qsys_set_component");

    const live = await client.selfHealRoutes(expected, false);
    expect(live.passed).toBe(true);
    expect(live.summary.applied).toBe(1);
    expect(executedCommands.some((c) => c.includes("add") && c.includes("tx:2@GEM-Core"))).toBe(
      true
    );
  });

  it("defaults preset load to dryRun ('show') so presets are previewed before applying", async () => {
    const capturedArgs: string[][] = [];
    const runner: CommandRunner = async (_bin, args) => {
      capturedArgs.push(args);
      return { stdout: "Preview: 8 subscriptions", stderr: "", exitCode: 0 };
    };

    const client = new NetaudioClient({ runner });
    const res = await client.presetAction({
      action: "load",
      filePath: "golden.xml",
    });

    expect(res.dryRun).toBe(true);
    expect(res.action).toBe("show");
    expect(capturedArgs[0]).toContain("show");
    expect(capturedArgs[0]).not.toContain("load");
  });
});
