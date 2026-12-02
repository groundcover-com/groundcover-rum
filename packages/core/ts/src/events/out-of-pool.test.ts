import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigManager } from "../config/config-manager";
import type { BaseEvent } from "./types";
import { applyHooksOutsidePool, sendConfirmed } from "./out-of-pool";

const crash = (): BaseEvent =>
  ({ type: "exception", timestamp: 1, attributes: { error_type: "PageCrash" } }) as unknown as BaseEvent;

describe("applyHooksOutsidePool", () => {
  const onError = vi.fn();
  afterEach(() => onError.mockReset());

  it("sends the event as built without hooks", () => {
    const event = crash();
    expect(applyHooksOutsidePool(event, undefined, onError)).toBe(event);
  });

  it("drops it when beforeSend says no, or throws; keeps it when beforeSend returns nothing", () => {
    expect(applyHooksOutsidePool(crash(), { beforeSend: () => false }, onError)).toBeNull();
    const broken = new Error("broken hook");
    expect(
      applyHooksOutsidePool(
        crash(),
        {
          beforeSend: () => {
            throw broken;
          },
        },
        onError
      )
    ).toBeNull();
    expect(onError).toHaveBeenCalledWith(broken);
    expect(applyHooksOutsidePool(crash(), { beforeSend: () => undefined as unknown as boolean }, onError)).not.toBeNull();
  });

  it("uses what enrichEvent returns", () => {
    const enriched = applyHooksOutsidePool(
      crash(),
      { enrichEvent: (event) => ({ ...event, attributes: { ...event.attributes, team: "payments" } }) },
      onError
    );
    expect(enriched?.attributes).toMatchObject({ error_type: "PageCrash", team: "payments" });
  });

  it("sends the event as built when enrichEvent edits it and throws, or returns something unusable", () => {
    const event = crash();
    const edited = applyHooksOutsidePool(
      event,
      {
        enrichEvent: (copy) => {
          (copy.attributes as Record<string, unknown>).error_type = "Changed";
          throw new Error("half done");
        },
      },
      onError
    );
    expect(edited).toBe(event);
    expect(event.attributes).toMatchObject({ error_type: "PageCrash" });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(applyHooksOutsidePool(event, { enrichEvent: () => ({}) as BaseEvent }, onError)).toBe(event);
  });
});

describe("sendConfirmed", () => {
  const config = (apiKey = "key") =>
    ({
      getConfig: () => ({ apiKey, options: {}, getEndpoint: () => "https://collector.example.com" }),
    }) as unknown as ConfigManager;
  const batch = { sessionAttributes: { session_id: "dead" }, events: [crash()] } as never;

  afterEach(() => vi.useRealTimers());

  it("is true when the collector accepts it", async () => {
    const sendBatch = vi.fn(async () => ({ ok: true, status: 200 }));
    await expect(sendConfirmed({ config: config(), sendBatch, batch, deadlineMs: 1_000 })).resolves.toBe(true);
    expect(sendBatch).toHaveBeenCalledWith("https://collector.example.com/json/rum", expect.anything());
  });

  it("passes a lifecycle send on to the sender", async () => {
    const sendBatch = vi.fn(async () => ({ ok: true }));
    await sendConfirmed({ config: config(), sendBatch, batch, lifecycle: true, deadlineMs: 1_000 });
    expect(sendBatch).toHaveBeenCalledWith(expect.any(String), expect.anything(), { lifecycle: true });
  });

  it("is false on another status, or a network error", async () => {
    await expect(
      sendConfirmed({ config: config(), sendBatch: async () => ({ ok: false, status: 500 }), batch, deadlineMs: 1_000 })
    ).resolves.toBe(false);
    await expect(
      sendConfirmed({
        config: config(),
        sendBatch: async () => {
          throw new TypeError("Failed to fetch");
        },
        batch,
        deadlineMs: 1_000,
      })
    ).resolves.toBe(false);
  });

  it("is false at once when nothing was sent: no API key", async () => {
    vi.useFakeTimers();
    const sendBatch = vi.fn(async () => ({ ok: true }));
    await expect(sendConfirmed({ config: config(""), sendBatch, batch, deadlineMs: 60_000 })).resolves.toBe(false);
    expect(sendBatch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is false after the deadline when the sender never answers, and leaves no timer once settled", async () => {
    vi.useFakeTimers();
    const pending = sendConfirmed({ config: config(), sendBatch: () => new Promise(() => {}), batch, deadlineMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toBe(false);

    await sendConfirmed({ config: config(), sendBatch: async () => ({ ok: true }), batch, deadlineMs: 5_000 });
    expect(vi.getTimerCount()).toBe(0);
  });
});
