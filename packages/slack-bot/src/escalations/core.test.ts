import { describe, expect, it } from "vitest";
import {
  decisionComment,
  dispositionFor,
  extractRecommendation,
  parseButtonValue,
  recommendationHash,
} from "./core";

describe("escalation core", () => {
  it("takes the last Recommendation line and ignores a stub", () => {
    const body =
      "Q?\nRecommendation: first one is long enough\nRecommendation:  cap it at 10k rows please  \n";
    expect(extractRecommendation(body)).toBe("cap it at 10k rows please");
    expect(extractRecommendation("Recommendation: yes")).toBe("");
    expect(extractRecommendation("no line here")).toBe("");
  });

  it("hashes like the posting script: sha256 hex, first 16", async () => {
    // printf '%s' 'cap it at 10k rows please' | sha256sum | cut -c1-16
    expect(await recommendationHash("cap it at 10k rows please")).toBe("81f5ba624b43c137");
  });

  it("writes the decision line gates.md accepts", () => {
    expect(decisionComment("Pat Lee", "2026-12-09", " Approved: cap it. ")).toBe(
      "Decision (Pat Lee, 2026-12-09, via Slack): Approved: cap it."
    );
  });

  it("routes each action like escalation-disposition", () => {
    expect(dispositionFor("approve", true)).toBe("requeue-implementer");
    expect(dispositionFor("approve", false)).toBe("requeue-triage");
    expect(dispositionFor("answer", true)).toBe("requeue-triage");
    expect(dispositionFor("close", true)).toBe("close-canceled");
  });

  it("rejects a malformed button value", () => {
    expect(parseButtonValue('{"i":"COD-1","h":"abc","c":"c1"}')).toEqual({
      i: "COD-1",
      h: "abc",
      c: "c1",
    });
    expect(parseButtonValue("nope")).toBeNull();
    expect(parseButtonValue('{"i":"","h":"x","c":"c"}')).toBeNull();
  });
});
