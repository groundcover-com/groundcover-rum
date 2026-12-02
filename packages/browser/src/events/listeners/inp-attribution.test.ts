import { describe, expect, it } from "vitest";
import type { INPAttribution } from "web-vitals/attribution";
import { resolvePrivacy } from "@groundcover/rum-core/privacy/config";
import { inpAttribution } from "./inp-attribution";

const MASKED = resolvePrivacy({});
const ALLOW = resolvePrivacy({ privacy: { level: "allow" } } as never);

const script = (duration: number, invoker: string, extra: Record<string, unknown> = {}) => ({
  duration,
  invoker,
  invokerType: "event-listener",
  ...extra,
});

const attribution = (overrides: Partial<Record<keyof INPAttribution, unknown>> = {}): INPAttribution =>
  ({
    interactionTarget: "button#pay",
    interactionType: "pointer",
    inputDelay: 2.5,
    processingDuration: 180.4,
    presentationDelay: 12.6,
    loadState: "complete",
    longAnimationFrameEntries: [],
    ...overrides,
  }) as unknown as INPAttribution;

describe("inpAttribution", () => {
  it("rounds the phases to whole milliseconds", () => {
    expect(inpAttribution(attribution(), MASKED)).toEqual({
      interaction_target: "button#pay",
      interaction_type: "pointer",
      input_delay_ms: 3,
      processing_duration_ms: 180,
      presentation_delay_ms: 13,
      load_state: "complete",
    });
  });

  it("keeps the three longest scripts across every frame of the interaction, longest first", () => {
    const result = inpAttribution(
      attribution({
        longAnimationFrameEntries: [
          { scripts: [script(20, "a"), script(90, "b")] },
          { scripts: [script(40, "c"), script(150, "d"), script(5, "e")] },
          { scripts: [] },
          {},
        ],
      }),
      MASKED
    );
    const scripts = result.scripts as Array<Record<string, unknown>>;
    expect(scripts.map((entry) => entry.invoker)).toEqual(["d", "b", "c"]);
    expect(scripts[0]).toEqual({
      invoker: "d",
      invoker_type: "event-listener",
      source_url: "",
      source_function: "",
      source_char_position: -1,
      duration_ms: 150,
      paused_ms: 0,
      forced_style_and_layout_ms: 0,
    });
  });

  it("redacts sensitive query values in an invoker unless privacy allows them", () => {
    const frames = [{ scripts: [script(80, "IMG[src=https://cdn.example.com/a.png?token=secret].onload")] }];
    const masked = JSON.stringify(inpAttribution(attribution({ longAnimationFrameEntries: frames }), MASKED));
    const allowed = JSON.stringify(inpAttribution(attribution({ longAnimationFrameEntries: frames }), ALLOW));
    expect(masked).not.toContain("secret");
    expect(allowed).toContain("token=secret");
  });

  it("caps a long target selector at 200 characters", () => {
    const result = inpAttribution(attribution({ interactionTarget: "div>".repeat(100) + "button" }), MASKED);
    expect((result.interaction_target as string).length).toBeLessThanOrEqual(200);
  });

  it("leaves out what the browser didn't give", () => {
    const result = inpAttribution(
      attribution({
        interactionTarget: undefined,
        inputDelay: Number.NaN,
        processingDuration: undefined,
        longAnimationFrameEntries: undefined,
      }),
      MASKED
    );
    expect(result).toMatchObject({ interaction_target: "", input_delay_ms: undefined, processing_duration_ms: undefined });
    expect(result).not.toHaveProperty("scripts");
  });
});
