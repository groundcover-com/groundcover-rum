import { describe, expect, it } from "vitest";
import type { INPAttribution } from "web-vitals/attribution";
import { inpAttribution } from "./inp-attribution";

const attribution = (overrides: Partial<Record<keyof INPAttribution, unknown>> = {}): INPAttribution =>
  ({
    interactionTarget: "button#pay",
    interactionType: "pointer",
    inputDelay: 2.5,
    processingDuration: 180.4,
    presentationDelay: 12.6,
    loadState: "complete",
    ...overrides,
  }) as unknown as INPAttribution;

describe("inpAttribution", () => {
  it("caps a long target selector at 200 characters", () => {
    const result = inpAttribution(attribution({ interactionTarget: "div>".repeat(100) + "button" }));
    expect((result.interaction_target as string).length).toBeLessThanOrEqual(200);
  });
});
