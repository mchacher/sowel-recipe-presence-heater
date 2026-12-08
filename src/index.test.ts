import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecipe } from "./index.js";

// A minimal ctx: what createInstance touches.
function fakeCtx() {
  const state = new Map<string, unknown>();
  const handlers: { type: string; fn: (e: Record<string, unknown>) => void }[] = [];
  const ctx = {
    state: {
      get: (k: string) => state.get(k),
      set: (k: string, v: unknown) => void state.set(k, v),
      delete: (k: string) => void state.delete(k),
      clear: () => state.clear(),
    },
    log: vi.fn(),
    dispatchOrder: vi.fn(async () => ({ success: true })),
    eventBus: {
      onType: (type: string, fn: (e: Record<string, unknown>) => void) => {
        handlers.push({ type, fn });
        return () => {};
      },
    },
    equipmentManager: {
      getByIdWithDetails: () => ({
        name: "Radiateur",
        zoneId: "z1",
        dataBindings: [],
        orderBindings: [{ alias: "state", enumValues: ["on", "off"] }],
      }),
    },
    zoneManager: { getById: (id: string) => ({ id, name: "Chambre" }) },
    zoneAggregator: { getByZoneId: () => ({ motion: false, motionSensors: 1 }) },
    helpers: { parseDuration: () => 30 * 60_000, formatDuration: () => "30 min" },
  };
  const emit = (type: string, event: Record<string, unknown>) =>
    handlers.filter((h) => h.type === type).forEach((h) => h.fn(event));
  return { ctx, state, emit };
}

const PARAMS = { zone: "z1", heaters: ["h1"], timeout: "30m" };
const zoneEvent = (motion: boolean) => ({ zoneId: "z1", aggregatedData: { motion } });

describe("eco timer and zone events that are not motion changes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 8, 12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  it("goes to eco 30 min after motion ends, whatever else the zone reports meanwhile", () => {
    const { ctx, state, emit } = fakeCtx();
    const handle = createRecipe().createInstance(PARAMS, ctx as never);
    emit("zone.data.changed", zoneEvent(true));
    expect(state.get("currentMode")).toBe("comfort");
    emit("zone.data.changed", zoneEvent(false));
    // A power or temperature change every 5 min, still no motion.
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(5 * 60_000);
      emit("zone.data.changed", zoneEvent(false));
    }
    vi.advanceTimersByTime(5 * 60_000 + 1000);
    expect(state.get("currentMode")).toBe("eco");
    handle.stop();
  });

  it("a new motion still cancels the timer", () => {
    const { ctx, state, emit } = fakeCtx();
    const handle = createRecipe().createInstance(PARAMS, ctx as never);
    emit("zone.data.changed", zoneEvent(true));
    emit("zone.data.changed", zoneEvent(false));
    vi.advanceTimersByTime(20 * 60_000);
    emit("zone.data.changed", zoneEvent(true));
    emit("zone.data.changed", zoneEvent(false));
    vi.advanceTimersByTime(20 * 60_000);
    expect(state.get("currentMode")).toBe("comfort");
    vi.advanceTimersByTime(11 * 60_000);
    expect(state.get("currentMode")).toBe("eco");
    handle.stop();
  });
});
