import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredSession } from "../types";
import { defaultSettings } from "./defaults";
import { createSession, getRecentSessions, saveSession } from "./storage";

const records = vi.hoisted(() => new Map<string, StoredSession>());
vi.mock("idb", () => ({
  openDB: () =>
    Promise.resolve({
      put: (_store: string, record: StoredSession) =>
        Promise.resolve(void records.set(record.id, record)),
      getAll: () => Promise.resolve([...records.values()])
    })
}));

const file = { fileName: "talk.wav", durationSeconds: 12.5, sampleRate: 16_000 };

describe("recent files", () => {
  beforeEach(() => records.clear());

  it("lists a file once, however often it is processed", async () => {
    for (const mode of ["noise", "repair", "chain"] as const) {
      await saveSession(createSession({ ...file, settings: { ...defaultSettings, mode } }));
    }
    await saveSession(
      createSession({ ...file, fileName: "other.wav", settings: { ...defaultSettings } })
    );

    const recent = await getRecentSessions();
    expect(recent.map((session) => session.fileName).sort()).toEqual(["other.wav", "talk.wav"]);
    expect(recent.find((session) => session.fileName === "talk.wav")?.settings.mode).toBe("chain");
  });

  it("also shows entries of the earlier version, which had a new number each time, once", async () => {
    for (let i = 0; i < 6; i += 1) {
      const old = createSession({ ...file, settings: { ...defaultSettings } });
      records.set(`old-${i}`, { ...old, id: `old-${i}`, updatedAt: `2026-12-2${i}T10:00:00.000Z` });
    }
    const recent = await getRecentSessions();
    expect(recent.map((session) => session.id)).toEqual(["old-5"]);
  });
});
