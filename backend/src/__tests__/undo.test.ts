import { describe, expect, it } from "bun:test";
import { Client } from "boardgame.io/client";
import { Doppelkopf, pendingAction } from "shared";
import type { DoppelkopfState } from "shared";
import { decide } from "../bots";

describe("Spielstand", () => {
  it("wächst nicht mit jedem Zug (kein Undo-Stapel)", () => {
    const client = Client({ game: Doppelkopf, numPlayers: 4, debug: false });
    client.start();
    let moves = 0;
    for (let step = 0; step < 200; step++) {
      let acted = false;
      for (let seat = 0; seat < 4 && !acted; seat++) {
        client.updatePlayerID(String(seat));
        const G = client.getState()!.G as DoppelkopfState;
        if (!pendingAction(G, seat)) continue;
        const action = decide(G, seat, "random");
        if (!action) continue;
        (client.moves as Record<string, (...a: unknown[]) => void>)[action.move](...action.args);
        acted = true;
        moves++;
      }
      if (!acted) break;
    }
    expect(moves).toBeGreaterThan(20);
    const state = client.store.getState() as { _undo: unknown[] };
    expect(state._undo.length).toBeLessThanOrEqual(1);
    client.stop();
  });
});
