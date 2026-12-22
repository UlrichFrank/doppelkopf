import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { LogEntry, Server, State, StorageAPI } from "boardgame.io";
import { Sync } from "boardgame.io/internal";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Matches not updated for this long are dropped (on load and by sweep()). */
const MAX_AGE_MS = 7 * DAY_MS;
/** Finished matches go sooner: the leaderboard has their result already. */
const FINISHED_MAX_AGE_MS = 1 * DAY_MS;
const WRITE_DELAY_MS = 200;

interface Snapshot {
  state: Record<string, State>;
  initial: Record<string, State>;
  metadata: Record<string, Server.MatchData>;
  log: Record<string, LogEntry[]>;
}

/**
 * In-memory match storage that is mirrored to a JSON file, so running
 * matches survive a backend restart (and `bun --hot` reloads).
 * Behaves like boardgame.io's InMemory storage otherwise.
 */
export class FileStorage extends Sync {
  private state = new Map<string, State>();
  private initial = new Map<string, State>();
  private metadata = new Map<string, Server.MatchData>();
  private writeTimer: ReturnType<typeof setTimeout> | null = null;

  /** Called with every metadata write of a finished match (may fire repeatedly). */
  onGameover: ((matchID: string, metadata: Server.MatchData) => void) | null = null;

  /** Called after a match was created (the NPCs take their seats then). */
  onCreate: ((matchID: string) => void) | null = null;

  constructor(private readonly file: string) {
    super();
    this.load();
  }

  createMatch(matchID: string, opts: StorageAPI.CreateMatchOpts): void {
    this.initial.set(matchID, opts.initialState);
    this.state.set(matchID, opts.initialState);
    this.metadata.set(matchID, opts.metadata);
    this.scheduleWrite();
    if (this.onCreate) {
      const onCreate = this.onCreate;
      // After the lobby request has finished creating the match
      setTimeout(() => onCreate(matchID), 0);
    }
  }

  setMetadata(matchID: string, metadata: Server.MatchData): void {
    this.metadata.set(matchID, metadata);
    if (metadata.gameover !== undefined) this.onGameover?.(matchID, metadata);
    this.scheduleWrite();
  }

  /**
   * The move log is not kept: no page shows it, yet it was most of a match's
   * data (68 KB of 78 KB after 8 rounds) and went to every client on connect.
   */
  setState(matchID: string, state: State, _deltalog?: LogEntry[]): void {
    this.state.set(matchID, state);
    this.scheduleWrite();
  }

  fetch<O extends StorageAPI.FetchOpts>(matchID: string, opts: O): StorageAPI.FetchResult<O> {
    const result: Partial<StorageAPI.FetchFields> = {};
    if (opts.state) result.state = this.state.get(matchID);
    if (opts.metadata) result.metadata = this.metadata.get(matchID);
    if (opts.log) result.log = [];
    if (opts.initialState) result.initialState = this.initial.get(matchID);
    return result as StorageAPI.FetchResult<O>;
  }

  wipe(matchID: string): void {
    this.state.delete(matchID);
    this.initial.delete(matchID);
    this.metadata.delete(matchID);
    this.scheduleWrite();
  }

  listMatches(opts?: StorageAPI.ListMatchesOpts): string[] {
    return [...this.metadata.entries()]
      .filter(([, metadata]) => {
        if (!opts) return true;
        if (opts.gameName !== undefined && metadata.gameName !== opts.gameName) return false;
        const where = opts.where;
        if (where?.isGameover !== undefined && (metadata.gameover !== undefined) !== where.isGameover) return false;
        if (where?.updatedBefore !== undefined && metadata.updatedAt >= where.updatedBefore) return false;
        if (where?.updatedAfter !== undefined && metadata.updatedAt <= where.updatedAfter) return false;
        return true;
      })
      .map(([matchID]) => matchID);
  }

  /**
   * Drops matches untouched for 7 days and finished ones after a day. The
   * server runs for weeks, so dropping them only on load is not enough.
   * Returns the IDs of the dropped matches.
   */
  sweep(now = Date.now()): string[] {
    const dropped = [...this.metadata].filter(([, metadata]) => expired(metadata, now)).map(([id]) => id);
    for (const matchID of dropped) this.wipe(matchID);
    return dropped;
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const snapshot = JSON.parse(readFileSync(this.file, "utf8")) as Snapshot;
      const now = Date.now();
      let dropped = false;
      for (const [matchID, metadata] of Object.entries(snapshot.metadata)) {
        const state = snapshot.state[matchID];
        if (!state || expired(metadata, now)) {
          dropped = true;
          continue;
        }
        // Files from before disableUndo carry hundreds of state copies here
        if (state._undo?.length || state._redo?.length) dropped = true;
        this.metadata.set(matchID, metadata);
        this.state.set(matchID, { ...state, _undo: [], _redo: [] });
        if (snapshot.initial[matchID]) this.initial.set(matchID, snapshot.initial[matchID]);
        // Files from before carry the move log
        if (snapshot.log?.[matchID]?.length) dropped = true;
      }
      // Shrink the file right away instead of with the next move
      if (dropped) this.scheduleWrite();
    } catch (err) {
      console.error(`Could not load matches from ${this.file}:`, err);
    }
  }

  /** Writes pending changes right away (on shutdown, so no move is lost). */
  flush(): void {
    if (this.writeTimer === null) return;
    clearTimeout(this.writeTimer);
    this.writeTimer = null;
    this.write();
  }

  private scheduleWrite(): void {
    if (this.writeTimer !== null) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.write();
    }, WRITE_DELAY_MS);
  }

  private write(): void {
    const snapshot: Snapshot = {
      state: Object.fromEntries(this.state),
      initial: Object.fromEntries(this.initial),
      metadata: Object.fromEntries(this.metadata),
      log: {},
    };
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      // Write to a temp file first so a crash never leaves a truncated file
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(snapshot));
      renameSync(tmp, this.file);
    } catch (err) {
      console.error(`Could not save matches to ${this.file}:`, err);
    }
  }
}

function expired(metadata: Server.MatchData, now: number): boolean {
  const age = now - metadata.updatedAt;
  return age > MAX_AGE_MS || (metadata.gameover !== undefined && age > FINISHED_MAX_AGE_MS);
}
