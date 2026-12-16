import fs from "node:fs";
import type { CoreManager } from "../qrc/manager.js";

export interface RoomAlias {
  name: string;
  aliases?: string[];
  coreId?: string;
  volumeComponent?: string;
  volumeControl?: string;
  muteComponent?: string;
  muteControl?: string;
  powerComponent?: string;
  powerControl?: string;
  sourceComponent?: string;
  sourceControl?: string;
  snapshotController?: string;
  readySnapshotBank?: number;
  monitoredComponents?: string[];
}

/**
 * Maps friendly room/zone names (e.g. "Boardroom", "Patio") to Q-SYS Core component/control Code Names.
 */
export class RoomRegistry {
  private rooms = new Map<string, RoomAlias>();
  private batchSeq = 1;

  loadFromEnvironment(): void {
    const configPath = process.env.QSYS_ROOMS_CONFIG;
    if (!configPath || !fs.existsSync(configPath)) return;
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as { rooms?: RoomAlias[] };
    for (const room of parsed.rooms ?? []) {
      this.upsert(room);
    }
  }

  upsert(room: RoomAlias): RoomAlias {
    this.rooms.set(room.name.toLowerCase(), room);
    return room;
  }

  remove(name: string): boolean {
    return this.rooms.delete(name.toLowerCase());
  }

  list(): RoomAlias[] {
    return [...this.rooms.values()];
  }

  resolve(query: string): RoomAlias {
    const norm = query.trim().toLowerCase();
    const direct = this.rooms.get(norm);
    if (direct) return direct;

    for (const room of this.rooms.values()) {
      if (room.aliases?.some((a) => a.toLowerCase() === norm)) {
        return room;
      }
    }

    const available = this.list()
      .map((r) => r.name)
      .join(", ");
    throw new Error(`Unknown room "${query}". Configured rooms: ${available || "(none)"}`);
  }

  async controlRoom(
    manager: CoreManager,
    options: {
      room: string;
      volumeDb?: number;
      mute?: boolean;
      power?: boolean;
      source?: string | number;
      recallReadySnapshot?: boolean;
      ramp?: number;
    }
  ): Promise<{
    room: string;
    coreId: string;
    batchId: string;
    applied: Array<{ target: string; value: unknown }>;
  }> {
    const alias = this.resolve(options.room);
    const core = manager.resolveCore(alias.coreId);
    const batchId = `room-batch-${String(this.batchSeq++).padStart(4, "0")}`;
    const applied: Array<{ target: string; value: unknown }> = [];

    const writeAndAuditComponent = async (
      component: string,
      control: string,
      value: number | string | boolean,
      displayValue: unknown,
      ramp?: number
    ) => {
      manager.assertWritable(core, `${component}.${control}`, value);

      let previousValue: unknown;
      try {
        previousValue = await core.client.getComponentValues(component, [control]);
      } catch {
        // Best-effort previous state capture for rollback/audit
      }

      await core.client.setComponentValues(component, [
        { Name: control, Value: value, ...(ramp !== undefined ? { Ramp: ramp } : {}) },
      ]);

      manager.recordAudit({
        coreId: core.config.id,
        batchId,
        action: "set_component",
        target: component,
        previousValue,
        newValue: [{ name: control, value, ...(ramp !== undefined ? { ramp } : {}) }],
      });

      applied.push({ target: `${component}.${control}`, value: displayValue });
    };

    if (options.volumeDb !== undefined) {
      if (!alias.volumeComponent || !alias.volumeControl) {
        throw new Error(`Room "${alias.name}" has no volumeComponent/volumeControl configured.`);
      }
      await writeAndAuditComponent(
        alias.volumeComponent,
        alias.volumeControl,
        options.volumeDb,
        options.volumeDb,
        options.ramp
      );
    }

    if (options.mute !== undefined) {
      const comp = alias.muteComponent ?? alias.volumeComponent;
      const ctrl = alias.muteControl ?? "mute";
      if (!comp) throw new Error(`Room "${alias.name}" has no muteComponent configured.`);
      await writeAndAuditComponent(comp, ctrl, options.mute ? 1 : 0, options.mute);
    }

    if (options.power !== undefined) {
      if (!alias.powerComponent || !alias.powerControl) {
        throw new Error(`Room "${alias.name}" has no powerComponent/powerControl configured.`);
      }
      await writeAndAuditComponent(
        alias.powerComponent,
        alias.powerControl,
        options.power ? 1 : 0,
        options.power
      );
    }

    if (options.source !== undefined) {
      if (!alias.sourceComponent || !alias.sourceControl) {
        throw new Error(`Room "${alias.name}" has no sourceComponent/sourceControl configured.`);
      }
      await writeAndAuditComponent(
        alias.sourceComponent,
        alias.sourceControl,
        options.source,
        options.source
      );
    }

    if (options.recallReadySnapshot) {
      if (!alias.snapshotController || alias.readySnapshotBank === undefined) {
        throw new Error(`Room "${alias.name}" has no snapshotController/readySnapshotBank configured.`);
      }
      manager.assertWritable(core, `Snapshot:${alias.snapshotController}#${alias.readySnapshotBank}`);
      await core.client.loadSnapshot(alias.snapshotController, alias.readySnapshotBank, options.ramp);
      manager.recordAudit({
        coreId: core.config.id,
        batchId,
        action: "load_snapshot",
        target: `${alias.snapshotController}[${alias.readySnapshotBank}]`,
        newValue: { bank: alias.readySnapshotBank, ramp: options.ramp },
      });
      applied.push({
        target: `Snapshot:${alias.snapshotController}[${alias.readySnapshotBank}]`,
        value: "recalled",
      });
    }

    return { room: alias.name, coreId: core.config.id, batchId, applied };
  }
}
