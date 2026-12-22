import { describe, it, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { FileStorage } from "../fileStorage";

const DAY = 24 * 60 * 60 * 1000;

function snapshotWith(matches: Record<string, { phase: string; age: number; G: object }>) {
  const state: Record<string, unknown> = {};
  const metadata: Record<string, unknown> = {};
  for (const [id, m] of Object.entries(matches)) {
    state[id] = { G: m.G, ctx: { phase: m.phase }, _stateID: 1 };
    metadata[id] = { gameName: "doppelkopf", players: {}, createdAt: 0, updatedAt: Date.now() - m.age };
  }
  return { state, initial: {}, metadata, log: {} };
}

describe("FileStorage", () => {
  it("drops matches untouched for more than 7 days", () => {
    const file = join(mkdtempSync(join(tmpdir(), "doppelkopf-")), "matches.json");
    const G = { stage: "playing" };
    writeFileSync(
      file,
      JSON.stringify(
        snapshotWith({
          running: { phase: "default", age: 1 * DAY, G },
          stale: { phase: "default", age: 30 * DAY, G },
        }),
      ),
    );
    const storage = new FileStorage(file);
    expect(storage.listMatches().sort()).toEqual(["running"]);
  });

  it("flush() writes pending changes immediately", () => {
    const file = join(mkdtempSync(join(tmpdir(), "doppelkopf-")), "matches.json");
    const storage = new FileStorage(file);
    const metadata = { gameName: "doppelkopf", players: {}, createdAt: 0, updatedAt: Date.now() };
    storage.createMatch("m1", { initialState: { G: {}, ctx: {} } as never, metadata } as never);
    expect(existsSync(file)).toBe(false); // write is still pending
    storage.flush();
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).metadata)).toEqual(["m1"]);
  });
});

describe("FileStorage: Speicherbedarf", () => {
  const meta = (age: number, gameover?: object) => ({
    gameName: "doppelkopf",
    players: {},
    createdAt: 0,
    updatedAt: Date.now() - age,
    ...(gameover ? { gameover } : {}),
  });

  it("sweep() drops finished matches after a day and abandoned ones after 7 days", () => {
    const file = join(mkdtempSync(join(tmpdir(), "doppelkopf-")), "matches.json");
    const storage = new FileStorage(file);
    const add = (id: string, metadata: object) =>
      storage.createMatch(id, { initialState: { G: {}, ctx: {} } as never, metadata } as never);
    add("running", meta(3 * DAY));
    add("justFinished", meta(1000, { scores: [] }));
    add("finished", meta(2 * DAY, { scores: [] }));
    add("abandoned", meta(8 * DAY));
    expect(storage.sweep().sort()).toEqual(["abandoned", "finished"]);
    expect(storage.listMatches().sort()).toEqual(["justFinished", "running"]);
  });

  it("drops the undo stack of old files on load and rewrites the file", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "doppelkopf-")), "matches.json");
    const snapshot = snapshotWith({ m1: { phase: "default", age: 1000, G: { stage: "playing" } } });
    (snapshot.state.m1 as Record<string, unknown>)._undo = Array.from({ length: 200 }, () => ({ G: { big: "x".repeat(1000) } }));
    writeFileSync(file, JSON.stringify(snapshot));
    const storage = new FileStorage(file);
    expect(storage.fetch("m1", { state: true }).state?._undo).toEqual([]);
    await new Promise((r) => setTimeout(r, 300));
    expect(readFileSync(file, "utf8").length).toBeLessThan(1000);
  });

  it("onCreate fires after a match was created", async () => {
    const storage = new FileStorage(join(mkdtempSync(join(tmpdir(), "doppelkopf-")), "matches.json"));
    const created: string[] = [];
    storage.onCreate = (id) => created.push(id);
    storage.createMatch("m1", { initialState: { G: {}, ctx: {} } as never, metadata: meta(0) } as never);
    expect(created).toEqual([]);
    await new Promise((r) => setTimeout(r, 0));
    expect(created).toEqual(["m1"]);
  });
});

describe("FileStorage: Zugprotokoll", () => {
  it("keeps no move log, in memory or in the file", () => {
    const file = join(mkdtempSync(join(tmpdir(), "doppelkopf-")), "matches.json");
    const storage = new FileStorage(file);
    const metadata = { gameName: "doppelkopf", players: {}, createdAt: 0, updatedAt: Date.now() };
    storage.createMatch("m1", { initialState: { G: {}, ctx: {} } as never, metadata } as never);
    const entry = { action: { type: "MAKE_MOVE" }, _stateID: 1, turn: 1, phase: "" };
    storage.setState("m1", { G: {}, ctx: {}, _stateID: 2 } as never, [entry as never]);
    expect(storage.fetch("m1", { log: true }).log).toEqual([]);
    storage.flush();
    expect(JSON.parse(readFileSync(file, "utf8")).log).toEqual({});
  });

  it("drops the move log of old files on load and rewrites the file", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "doppelkopf-")), "matches.json");
    const snapshot = snapshotWith({ m1: { phase: "default", age: 1000, G: {} } });
    (snapshot.state.m1 as Record<string, unknown>)._undo = [];
    (snapshot.log as Record<string, unknown>).m1 = Array.from({ length: 300 }, () => ({ action: { type: "x".repeat(50) } }));
    writeFileSync(file, JSON.stringify(snapshot));
    new FileStorage(file);
    await new Promise((r) => setTimeout(r, 300));
    expect(JSON.parse(readFileSync(file, "utf8")).log).toEqual({});
  });
});
