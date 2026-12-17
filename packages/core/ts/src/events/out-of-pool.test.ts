import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigManager } from "../config/config-manager";
import type { BaseEvent } from "./types";
import { applyHooksOutsidePool, sendConfirmed } from "./out-of-pool";
import { MAX_BATCH_BYTES } from "../config/constants";

const crash = (): BaseEvent =>
  ({ type: "exception", timestamp: 1, attributes: { error_type: "PageCrash" } }) as unknown as BaseEvent;

describe("applyHooksOutsidePool", () => {
  const onError = vi.fn();
  afterEach(() => onError.mockReset());

  it("sends the event as built without hooks", () => {
    const event = crash();
    expect(applyHooksOutsidePool(event, undefined, onError)).toBe(event);
  });

  it("drops it when beforeSend returns anything falsy, as the pool does, or throws", () => {
    expect(applyHooksOutsidePool(crash(), { beforeSend: () => false }, onError)).toBeNull();
    for (const nothing of [undefined, null]) {
      expect(applyHooksOutsidePool(crash(), { beforeSend: () => nothing as unknown as boolean }, onError)).toBeNull();
    }
    expect(applyHooksOutsidePool(crash(), { beforeSend: (event) => event as unknown as boolean }, onError)).not.toBeNull();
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
  });

  it("uses what enrichEvent returns, or the copy it edited when it returns nothing", () => {
    const enriched = applyHooksOutsidePool(
      crash(),
      { enrichEvent: (event) => ({ ...event, attributes: { ...event.attributes, team: "payments" } }) },
      onError
    );
    expect(enriched?.attributes).toMatchObject({ error_type: "PageCrash", team: "payments" });
    const edited = applyHooksOutsidePool(
      crash(),
      {
        enrichEvent: (copy) => {
          (copy.attributes as Record<string, unknown>).team = "search";
          return undefined as unknown as BaseEvent;
        },
      },
      onError
    );
    expect(edited?.attributes).toMatchObject({ error_type: "PageCrash", team: "search" });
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

  it("is true when the collector accepts it", async () => {
    const sendBatch = vi.fn(async () => ({ ok: true, status: 200 }));
    await expect(sendConfirmed({ config: config(), sendBatch, batch })).resolves.toBe(true);
    expect(sendBatch).toHaveBeenCalledWith("https://collector.example.com/json/rum", expect.anything());
  });

  it("is false on another status, or a network error", async () => {
    await expect(
      sendConfirmed({ config: config(), sendBatch: async () => ({ ok: false, status: 500 }), batch })
    ).resolves.toBe(false);
    await expect(
      sendConfirmed({
        config: config(),
        sendBatch: async () => {
          throw new TypeError("Failed to fetch");
        },
        batch,
      })
    ).resolves.toBe(false);
  });

  it("is false when any part of a batch split over MAX_BATCH_BYTES is refused", async () => {
    const big = () => ({ ...crash(), attributes: { blob: "a".repeat(MAX_BATCH_BYTES / 2 + 1) } }) as unknown as BaseEvent;
    const sendBatch = vi.fn().mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce({ ok: true });
    const split = { sessionAttributes: { session_id: "dead" }, events: [big(), big()] } as never;
    await expect(sendConfirmed({ config: config(), sendBatch, batch: split })).resolves.toBe(false);
    expect(sendBatch).toHaveBeenCalledTimes(2);
  });

  it("is false at once when nothing was sent: no API key", async () => {
    const sendBatch = vi.fn(async () => ({ ok: true }));
    await expect(sendConfirmed({ config: config(""), sendBatch, batch })).resolves.toBe(false);
    expect(sendBatch).not.toHaveBeenCalled();
  });
});
