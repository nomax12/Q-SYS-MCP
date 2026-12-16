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
  ): Promise<{ room: string; coreId: string; applied: Array<{ target: string; value: unknown }> }> {
    const alias = this.resolve(options.room);
    const core = manager.resolveCore(alias.coreId);
    const applied: Array<{ target: string; value: unknown }> = [];

    if (options.volumeDb !== undefined) {
      if (!alias.volumeComponent || !alias.volumeControl) {
        throw new Error(`Room "${alias.name}" has no volumeComponent/volumeControl configured.`);
      }
      manager.assertWritable(core, `${alias.volumeComponent}.${alias.volumeControl}`, options.volumeDb);
      await core.client.setComponentValues(alias.volumeComponent, [
        { Name: alias.volumeControl, Value: options.volumeDb, ...(options.ramp !== undefined ? { Ramp: options.ramp } : {}) },
      ]);
      applied.push({ target: `${alias.volumeComponent}.${alias.volumeControl}`, value: options.volumeDb });
    }

    if (options.mute !== undefined) {
      const comp = alias.muteComponent ?? alias.volumeComponent;
      const ctrl = alias.muteControl ?? "mute";
      if (!comp) throw new Error(`Room "${alias.name}" has no muteComponent configured.`);
      manager.assertWritable(core, `${comp}.${ctrl}`, options.mute ? 1 : 0);
      await core.client.setComponentValues(comp, [{ Name: ctrl, Value: options.mute ? 1 : 0 }]);
      applied.push({ target: `${comp}.${ctrl}`, value: options.mute });
    }

    if (options.power !== undefined) {
      if (!alias.powerComponent || !alias.powerControl) {
        throw new Error(`Room "${alias.name}" has no powerComponent/powerControl configured.`);
      }
      manager.assertWritable(core, `${alias.powerComponent}.${alias.powerControl}`, options.power ? 1 : 0);
      await core.client.setComponentValues(alias.powerComponent, [
        { Name: alias.powerControl, Value: options.power ? 1 : 0 },
      ]);
      applied.push({ target: `${alias.powerComponent}.${alias.powerControl}`, value: options.power });
    }

    if (options.source !== undefined) {
      if (!alias.sourceComponent || !alias.sourceControl) {
        throw new Error(`Room "${alias.name}" has no sourceComponent/sourceControl configured.`);
      }
      manager.assertWritable(core, `${alias.sourceComponent}.${alias.sourceControl}`, options.source);
      await core.client.setComponentValues(alias.sourceComponent, [
        { Name: alias.sourceControl, Value: options.source },
      ]);
      applied.push({ target: `${alias.sourceComponent}.${alias.sourceControl}`, value: options.source });
    }

    if (options.recallReadySnapshot) {
      if (!alias.snapshotController || alias.readySnapshotBank === undefined) {
        throw new Error(`Room "${alias.name}" has no snapshotController/readySnapshotBank configured.`);
      }
      manager.assertWritable(core, `Snapshot:${alias.snapshotController}#${alias.readySnapshotBank}`);
      await core.client.loadSnapshot(alias.snapshotController, alias.readySnapshotBank, options.ramp);
      applied.push({
        target: `Snapshot:${alias.snapshotController}[${alias.readySnapshotBank}]`,
        value: "recalled",
      });
    }

    return { room: alias.name, coreId: core.config.id, applied };
  }
}
