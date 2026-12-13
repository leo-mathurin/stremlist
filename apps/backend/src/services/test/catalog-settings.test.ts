import { describe, expect, it } from "vite-plus/test";
import {
  catalogSettingsSchema,
  newTitlesSettingsSchema,
} from "../catalog-settings";

describe("catalog settings schema", () => {
  it("accepts Discover only", () => {
    expect(
      catalogSettingsSchema.parse({ discoverOnly: true, presets: ["rated"] }),
    ).toEqual({ discoverOnly: true, presets: ["rated"] });
  });

  it("rejects any other Discover only value", () => {
    for (const discoverOnly of [false, "yes", 1]) {
      expect(catalogSettingsSchema.safeParse({ discoverOnly }).success).toBe(
        false,
      );
    }
  });

  it("accepts Discover only for New titles", () => {
    expect(
      newTitlesSettingsSchema.parse({
        catalogTitle: "",
        sortOption: "detected_at-desc",
        displayMode: "split",
        position: 0,
        catalogSettings: { discoverOnly: true },
      }).catalogSettings,
    ).toEqual({ discoverOnly: true });
  });
});
