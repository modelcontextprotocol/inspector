/**
 * Remembers which connections `--idle-timeout` closed (#3329), so the next
 * command to name one is told that it expired rather than that it never
 * existed.
 *
 * The record is also kept on disk. An expired connection is often the daemon's
 * last one, and the daemon then exits about a minute later, so the next caller
 * usually reaches a new daemon that has to learn of the expiry from the file.
 */

import * as fs from "node:fs";
import { isRecord } from "@inspector/core/json/isRecord.js";
import {
  redactUrls,
  type ReopenRecord,
} from "../connection/reconnect-command.js";

export type ExpiredConnection = {
  name: string;
  idleTimeoutMs: number;
  /** How to reopen it; holds no secrets. */
  reopen?: ReopenRecord;
  /** It expired as the default (MRU) connection, and nothing has been since. */
  wasDefault?: boolean;
};

export class ExpiredConnections {
  /** In order of expiry, the most recent last. */
  private readonly byName = new Map<string, ExpiredConnection>();
  private readonly filePath: string | undefined;

  /** Without a `filePath` the record lasts as long as this object. */
  constructor(filePath?: string) {
    this.filePath = filePath;
  }

  /**
   * Read what an earlier daemon recorded. A missing or unreadable file only
   * costs the caller a less specific message, so it is not an error.
   */
  load(): void {
    if (this.filePath === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch {
      return;
    }
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (isExpiredConnection(item)) this.byName.set(item.name, item);
    }
  }

  get(name: string): ExpiredConnection | undefined {
    return this.byName.get(name);
  }

  /** Every record, the most recent last. */
  list(): ExpiredConnection[] {
    return [...this.byName.values()];
  }

  add(expired: ExpiredConnection): void {
    // Deleted first so that a repeat moves to the end.
    this.byName.delete(expired.name);
    this.byName.set(expired.name, expired);
    this.save();
  }

  /** The name was connected again. */
  delete(name: string): void {
    if (this.byName.delete(name)) this.save();
  }

  /** Another connection became the default, or there is none any more. */
  clearDefault(): void {
    let changed = false;
    for (const expired of this.byName.values()) {
      if (expired.wasDefault === undefined) continue;
      delete expired.wasDefault;
      changed = true;
    }
    if (changed) this.save();
  }

  private save(): void {
    if (this.filePath === undefined) return;
    // An ad-hoc URL can be a connection's name and can carry a credential,
    // which does not belong on disk. Such a name is remembered in memory only.
    const records = this.list().filter(({ name }) => redactUrls(name) === name);
    try {
      // Removed and created exclusively, as the daemon's token file is, so a
      // planted symlink is never written through.
      fs.rmSync(this.filePath, { force: true });
      if (records.length === 0) return;
      fs.writeFileSync(this.filePath, `${JSON.stringify(records)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
    } catch {
      // Best effort, for the reason given on `load`.
    }
  }
}

function isExpiredConnection(value: unknown): value is ExpiredConnection {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.idleTimeoutMs === "number" &&
    (value.reopen === undefined || isReopenRecord(value.reopen))
  );
}

function isReopenRecord(value: unknown): value is ReopenRecord {
  return (
    isRecord(value) &&
    isStringArray(value.args) &&
    (value.command === undefined || isStringArray(value.command))
  );
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}
