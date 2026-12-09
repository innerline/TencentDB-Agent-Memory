/**
 * The upstream-group table must survive a store reopen.
 *
 * 2026-12-09 (mwp-patches): `createSchema` ran `DROP TABLE IF EXISTS
 * meta_instance_upstream_config` inside its idempotent DDL block — i.e. on EVERY
 * store open. Each Core start therefore wiped the default / custom / extraction
 * upstream groups and re-seeded the default from Core's supported-agents list,
 * whose built-in fallback has no zcode: the ZCode proxy lane came back from the
 * 2026-12-09 12:54Z restart answering 400 AGENT_NOT_CONFIGURED.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteMetadataStore } from "./sqlite-adapter.js";
import type { SupportedAgent } from "../types.js";

const AGENTS: SupportedAgent[] = [
  { agent_source: "opencode", protocol: "openai-chat", display_name: "OpenCode" },
  { agent_source: "zcode", protocol: "openai-chat", display_name: "ZCode" },
];

describe("sqlite metadata store — upstream groups across a reopen (2026-12-09)", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tdai-meta-"));
    dbPath = join(dir, "metadata.db");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const open = (): SqliteMetadataStore => {
    const store = new SqliteMetadataStore(dbPath);
    store.init();
    return store;
  };

  it("keeps the default group — id, agents and version — when the store is reopened", () => {
    const first = open();
    const seeded = first.listInstanceUpstreamGroups(undefined, AGENTS).find((r) => r.group_type === "default");
    expect(seeded).toBeDefined();
    first.updateInstanceUpstreamGroup({
      group_id: seeded!.group_id,
      expected_group_type: "default",
      expected_version: seeded!.version,
      agents: [...seeded!.agents, "hermes"],
    });
    first.close();

    const again = open();
    const rows = again.listInstanceUpstreamGroups(undefined, AGENTS);
    again.close();
    const defaultRow = rows.find((r) => r.group_type === "default");

    expect(rows.filter((r) => r.group_type === "default")).toHaveLength(1);
    expect(defaultRow?.group_id).toBe(seeded!.group_id);
    expect(defaultRow?.agents).toEqual([...seeded!.agents, "hermes"]);
    expect(defaultRow?.version).toBe(seeded!.version + 1);
  });

  it("still replaces a v1-shaped table (one without supported_agents_snapshot)", () => {
    const raw = new DatabaseSync(dbPath);
    raw.exec(
      "CREATE TABLE meta_instance_upstream_config (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, " +
        "group_type TEXT NOT NULL, agents TEXT NOT NULL DEFAULT '[]')",
    );
    raw.exec(
      "INSERT INTO meta_instance_upstream_config (group_id, group_type, agents) " +
        "VALUES ('dflt-v1-shape', 'default', '[\"retired-agent\"]')",
    );
    raw.close();

    const store = open();
    const defaultRow = store.listInstanceUpstreamGroups(undefined, AGENTS).find((r) => r.group_type === "default");
    store.close();

    expect(defaultRow?.group_id).not.toBe("dflt-v1-shape");
    expect(defaultRow?.agents).toEqual(AGENTS.map((a) => a.agent_source));
  });
});
