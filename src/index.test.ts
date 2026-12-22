import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecipe } from "./index.js";

// A minimal ctx: what createInstance touches.
function fakeCtx(parse: (v: unknown) => number = () => 30 * 60_000) {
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
    helpers: { parseDuration: parse, formatDuration: () => "30 min" },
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

describe("stop reasons", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 8, 12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  const inComfort = () => {
    const h = fakeCtx();
    const handle = createRecipe().createInstance(PARAMS, h.ctx as never);
    h.emit("zone.data.changed", zoneEvent(true));
    h.ctx.dispatchOrder.mockClear();
    return { ...h, handle };
  };

  for (const reason of ["disable", "delete"] as const) {
    it(`stop("${reason}") puts a room the recipe left in comfort back to eco`, () => {
      const { ctx, handle } = inComfort();
      handle.stop(reason);
      expect(ctx.dispatchOrder).toHaveBeenCalledWith("h1", "state", "on");
    });
  }

  for (const reason of ["restart", "shutdown", undefined] as const) {
    it(`stop(${reason}) sends nothing`, () => {
      const { ctx, handle } = inComfort();
      handle.stop(reason);
      expect(ctx.dispatchOrder).not.toHaveBeenCalled();
    });
  }

  it("stop(disable) leaves a room already in eco, or under a manual override, alone", () => {
    const eco = fakeCtx();
    createRecipe().createInstance(PARAMS, eco.ctx as never).stop("disable");
    expect(eco.ctx.dispatchOrder).toHaveBeenCalledTimes(1); // the start-up eco only

    const { ctx, emit, handle } = inComfort();
    vi.advanceTimersByTime(6000);
    emit("equipment.data.changed", { equipmentId: "h1", alias: "state", value: "ON" });
    handle.stop("disable");
    expect(ctx.dispatchOrder).not.toHaveBeenCalled();
  });
});

describe("max comfort failsafe with a stuck PIR", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 8, 12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  const parse = (v: unknown) => (v === "2h" ? 2 * 3600_000 : 30 * 60_000);
  const setup = () => {
    const h = fakeCtx(parse);
    const handle = createRecipe().createInstance(
      { ...PARAMS, maxOnDuration: "2h" },
      h.ctx as never,
    );
    h.emit("zone.data.changed", zoneEvent(true));
    vi.advanceTimersByTime(2 * 3600_000 + 1000);
    return { ...h, handle };
  };

  it("does not relight on the next zone event while motion is still true", () => {
    const { state, emit, handle } = setup();
    expect(state.get("currentMode")).toBe("eco");
    emit("zone.data.changed", zoneEvent(true));
    expect(state.get("currentMode")).toBe("eco");
    handle.stop();
  });

  it("comes back once the zone has reported no motion", () => {
    const { state, emit, handle } = setup();
    emit("zone.data.changed", zoneEvent(false));
    emit("zone.data.changed", zoneEvent(true));
    expect(state.get("currentMode")).toBe("comfort");
    handle.stop();
  });

  it("a manual relay change is not blocked by the latch", () => {
    const { state, emit, handle } = setup();
    vi.advanceTimersByTime(6000);
    emit("equipment.data.changed", { equipmentId: "h1", alias: "state", value: "OFF" });
    expect(state.get("overrideMode")).toBe(true);
    handle.stop();
  });
});
