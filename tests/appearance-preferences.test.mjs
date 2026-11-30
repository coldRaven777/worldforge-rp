import assert from "node:assert/strict";
import {
  applyAppearancePreferences,
  applyAppearancePreset,
  accessibleTextColor,
  resetAppearanceColor,
  inspectAppearanceStorage,
  contrastRatio,
  loadAppearancePreferences,
  normalizeAppearancePreferences,
  saveAppearancePreferences,
} from "../public/appearance-preferences.js";

const normalized = normalizeAppearancePreferences({
  colors: { accent: "#ABCDEF", textPrimary: "green" },
  vnBoxOpacity: 0.1,
  vnFontSize: 40,
  fontScale: 140,
});
assert.equal(normalized.colors.accent, "#abcdef");
assert.equal(normalized.colors.textPrimary, "#f7f8f8", "Invalid colors fall back to defaults");
assert.equal(normalized.vnBoxOpacity, 0.4);
assert.equal(normalized.vnFontSize, 22);
assert.equal(normalized.fontScale, 125);
assert.equal(normalized.theme, "emerald", "A missing theme defaults to Emerald");
assert.equal(normalized.colors.unknown, undefined);
const graphite = applyAppearancePreset("graphite", normalized);
assert.equal(graphite.theme, "graphite");
assert.equal(graphite.colors.accent, "#8ba3b8");
assert.equal(graphite.vnBoxOpacity, normalized.vnBoxOpacity);
assert.equal(graphite.vnFontSize, normalized.vnFontSize);
assert.equal(graphite.fontScale, normalized.fontScale);
const resetAccent = resetAppearanceColor({ ...graphite, colors: { ...graphite.colors, accent: "#333333" } }, "accent");
assert.equal(resetAccent.colors.accent, "#8ba3b8");
const resetCustomAccent = resetAppearanceColor({ ...graphite, theme: "custom", colors: { ...graphite.colors, accent: "#333333" } }, "accent");
assert.equal(resetCustomAccent.colors.accent, "#8ba3b8", "Custom edits retain their originating palette for per-role reset");
assert.equal(resetAccent.vnFontSize, graphite.vnFontSize);

const variables = new Map();
const bodyStyle = {};
const root = {
  ownerDocument: { body: { style: bodyStyle } },
  style: {
    setProperty: (key, value) => variables.set(key, value),
  },
};
applyAppearancePreferences(root, normalized);
assert.equal(variables.get("--accent"), "#abcdef");
assert.equal(variables.get("--vn-font-size"), "22px");
assert.equal(variables.get("--vn-box-opacity"), "0.4");
assert.equal(root.style.zoom, "125%", "Interface scale applies to fixed-pixel UI as well as rem text");
assert.equal(bodyStyle.width, "80vw", "Scaled page width remains within the viewport");
assert.equal(bodyStyle.height, "80vh", "Scaled page height remains within the viewport");

const unavailableStorage = {
  getItem: () => null,
  setItem: () => { throw new Error("storage is blocked"); },
};
assert.deepEqual(inspectAppearanceStorage(unavailableStorage), { available: true, hasSavedPreferences: false });
assert.deepEqual(inspectAppearanceStorage({ getItem: () => { throw new Error("storage is blocked"); } }), { available: false, hasSavedPreferences: false });
const unavailableSave = saveAppearancePreferences(unavailableStorage, normalized);
assert.equal(unavailableSave.persisted, false);
assert.deepEqual(unavailableSave.preferences, normalized);

const storageData = new Map();
const storage = {
  getItem: (key) => storageData.get(key) ?? null,
  setItem: (key, value) => storageData.set(key, value),
};
assert.deepEqual(inspectAppearanceStorage(storage), { available: true, hasSavedPreferences: false });
const malformedStorage = { getItem: () => "{bad json" };
assert.deepEqual(inspectAppearanceStorage(malformedStorage), { available: true, hasSavedPreferences: false });
assert.equal(loadAppearancePreferences(malformedStorage).theme, "emerald");
const saveResult = saveAppearancePreferences(storage, normalized);
assert.equal(saveResult.persisted, true);
assert.deepEqual(saveResult.preferences, normalized);
assert.deepEqual(inspectAppearanceStorage(storage), { available: true, hasSavedPreferences: true });
assert.deepEqual(loadAppearancePreferences(storage), normalized);
assert.equal(contrastRatio("#000000", "#ffffff"), 21);
const buttonText = accessibleTextColor("#8ba3b8");
assert.ok(contrastRatio(buttonText, "#8ba3b8") >= 4.5, "Accent button text chooses a WCAG AA color");
assert.ok(contrastRatio(accessibleTextColor("#0f1011"), "#0f1011") >= 4.5);
assert.ok(contrastRatio("#777777", "#ffffff") < 4.5);

console.log("✅ Appearance preference tests passed");
