export const APPEARANCE_STORAGE_KEY = "worldforge:appearance:v1";

const DEFAULT_COLORS = Object.freeze({
  canvas: "#08090a",
  panel: "#0f1011",
  elevated: "#16181a",
  dialog: "#121417",
  dialogBackdrop: "#000000",
  input: "#0f1011",
  inputBorder: "#34343a",
  textPrimary: "#f7f8f8",
  textSecondary: "#d0d6e0",
  textMuted: "#8a8f98",
  textDim: "#62666d",
  accent: "#10b981",
  accentHover: "#34d399",
  dialogueSurface: "#080a0d",
  dialogueText: "#f3f5f7",
  speakerText: "#34d399",
  focusRing: "#34d399",
});

export const APPEARANCE_PRESETS = Object.freeze({
  emerald: Object.freeze({
    label: "WorldForge Emerald",
    colors: DEFAULT_COLORS,
  }),
  graphite: Object.freeze({
    label: "Graphite",
    colors: Object.freeze({
      ...DEFAULT_COLORS,
      accent: "#8ba3b8",
      accentHover: "#c0d3e2",
      speakerText: "#c0d3e2",
      focusRing: "#c0d3e2",
    }),
  }),
  "high-contrast": Object.freeze({
    label: "High Contrast",
    colors: Object.freeze({
      ...DEFAULT_COLORS,
      canvas: "#000000",
      panel: "#080808",
      elevated: "#171717",
      dialog: "#080808",
      input: "#000000",
      inputBorder: "#ffffff",
      textPrimary: "#ffffff",
      textSecondary: "#f0f0f0",
      textMuted: "#d0d0d0",
      textDim: "#b8b8b8",
      accent: "#00ff9c",
      accentHover: "#8affcb",
      dialogueSurface: "#000000",
      dialogueText: "#ffffff",
      speakerText: "#8affcb",
      focusRing: "#ffffff",
    }),
  }),
});

export const DEFAULT_APPEARANCE = Object.freeze({
  theme: "emerald",
  resetTheme: "emerald",
  colors: DEFAULT_COLORS,
  vnBoxOpacity: 0.86,
  vnFontSize: 15.5,
  fontScale: 100,
});

const COLOR_KEYS = Object.keys(DEFAULT_COLORS);
const VALID_HEX_COLOR = /^#[0-9a-f]{6}$/i;

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function rgbFromHex(hex) {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
}

function rgba(hex, alpha) {
  const [red, green, blue] = rgbFromHex(hex);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

export function normalizeAppearancePreferences(value = {}) {
  const source = value && typeof value === "object" ? value : {};
  const theme = source.theme === "custom"
    ? "custom"
    : Object.hasOwn(APPEARANCE_PRESETS, source.theme) ? source.theme : "emerald";
  const defaultResetTheme = theme === "custom" ? "emerald" : theme;
  const resetTheme = Object.hasOwn(APPEARANCE_PRESETS, source.resetTheme) ? source.resetTheme : defaultResetTheme;
  const presetColors = APPEARANCE_PRESETS[theme]?.colors ?? DEFAULT_COLORS;
  const sourceColors = source.colors && typeof source.colors === "object" ? source.colors : {};
  const colors = Object.fromEntries(
    COLOR_KEYS.map((key) => {
      const candidate = sourceColors[key];
      const color = typeof candidate === "string" && VALID_HEX_COLOR.test(candidate)
        ? candidate.toLowerCase()
        : presetColors[key];
      return [key, color];
    })
  );

  return {
    theme,
    resetTheme,
    colors,
    vnBoxOpacity: clampNumber(source.vnBoxOpacity, DEFAULT_APPEARANCE.vnBoxOpacity, 0.4, 0.98),
    vnFontSize: clampNumber(source.vnFontSize, DEFAULT_APPEARANCE.vnFontSize, 13, 22),
    fontScale: clampNumber(source.fontScale, DEFAULT_APPEARANCE.fontScale, 90, 125),
  };
}

function isValidAppearancePreferences(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const validThemes = new Set([...Object.keys(APPEARANCE_PRESETS), "custom"]);
  if (!validThemes.has(value.theme)) return false;
  if (value.resetTheme !== undefined && !Object.hasOwn(APPEARANCE_PRESETS, value.resetTheme)) return false;
  if (!value.colors || typeof value.colors !== "object" || Array.isArray(value.colors)) return false;
  if (!COLOR_KEYS.every((key) => typeof value.colors[key] === "string" && VALID_HEX_COLOR.test(value.colors[key]))) return false;
  return Number.isFinite(value.vnBoxOpacity) && value.vnBoxOpacity >= 0.4 && value.vnBoxOpacity <= 0.98
    && Number.isFinite(value.vnFontSize) && value.vnFontSize >= 13 && value.vnFontSize <= 22
    && Number.isFinite(value.fontScale) && value.fontScale >= 90 && value.fontScale <= 125;
}

export function loadAppearancePreferences(storage) {
  try {
    const target = storage === undefined ? globalThis.localStorage : storage;
    const saved = target?.getItem(APPEARANCE_STORAGE_KEY);
    if (!saved) return normalizeAppearancePreferences();
    const parsed = JSON.parse(saved);
    return isValidAppearancePreferences(parsed) ? normalizeAppearancePreferences(parsed) : normalizeAppearancePreferences();
  } catch {
    return normalizeAppearancePreferences();
  }
}

export function inspectAppearanceStorage(storage) {
  let target;
  let saved;
  try {
    target = storage === undefined ? globalThis.localStorage : storage;
    if (!target?.getItem) return { available: false, hasSavedPreferences: false };
    saved = target.getItem(APPEARANCE_STORAGE_KEY);
  } catch {
    return { available: false, hasSavedPreferences: false };
  }
  if (!saved) return { available: true, hasSavedPreferences: false };
  try {
    return { available: true, hasSavedPreferences: isValidAppearancePreferences(JSON.parse(saved)) };
  } catch {
    return { available: true, hasSavedPreferences: false };
  }
}

export function saveAppearancePreferences(storage, preferences) {
  const normalized = normalizeAppearancePreferences(preferences);
  try {
    const target = storage === undefined ? globalThis.localStorage : storage;
    if (!target?.setItem) throw new Error("Browser storage is unavailable");
    target.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(normalized));
    return { preferences: normalized, persisted: true };
  } catch {
    return { preferences: normalized, persisted: false };
  }
}

export function accessibleTextColor(background) {
  return contrastRatio("#000000", background) >= contrastRatio("#ffffff", background) ? "#000000" : "#ffffff";
}

export function applyAppearancePreferences(root, preferences) {
  if (!root?.style?.setProperty) return normalizeAppearancePreferences(preferences);
  const value = normalizeAppearancePreferences(preferences);
  const { colors } = value;
  const variables = {
    "--bg-canvas": colors.canvas,
    "--bg-panel": colors.panel,
    "--bg-elevated": colors.elevated,
    "--bg-glass": rgba(colors.panel, 0.92),
    "--surface-1": rgba(colors.elevated, 0.35),
    "--surface-2": rgba(colors.elevated, 0.58),
    "--surface-hover": rgba(colors.elevated, 0.82),
    "--border-subtle": rgba(colors.inputBorder, 0.42),
    "--border": colors.inputBorder,
    "--border-strong": colors.inputBorder,
    "--accent-soft": rgba(colors.accent, 0.12),
    "--dialog-surface": colors.dialog,
    "--dialog-backdrop": rgba(colors.dialogBackdrop, 0.84),
    "--input-bg": colors.input,
    "--input-border": colors.inputBorder,
    "--text-primary": colors.textPrimary,
    "--text-secondary": colors.textSecondary,
    "--text-muted": colors.textMuted,
    "--text-dim": colors.textDim,
    "--text-on-accent": accessibleTextColor(colors.accent),
    "--accent": colors.accent,
    "--accent-hover": colors.accentHover,
    "--accent-subtle": rgba(colors.accent, 0.12),
    "--border-accent": rgba(colors.accent, 0.45),
    "--border-std": rgba(colors.inputBorder, 0.82),
    "--focus-ring": colors.focusRing,
    "--vn-box-color": rgba(colors.dialogueSurface, value.vnBoxOpacity),
    "--vn-prose-color": colors.dialogueText,
    "--vn-speaker-color": colors.speakerText,
    "--vn-box-opacity": String(value.vnBoxOpacity),
    "--vn-font-size": `${value.vnFontSize}px`,
  };
  for (const [name, color] of Object.entries(variables)) root.style.setProperty(name, color);
  root.style.zoom = `${value.fontScale}%`;
  const bodyStyle = root.ownerDocument?.body?.style;
  if (bodyStyle) {
    const inverseScalePercent = 10000 / value.fontScale;
    bodyStyle.width = `${inverseScalePercent}vw`;
    bodyStyle.height = `${inverseScalePercent}vh`;
  }
  return value;
}

function relativeLuminance(hex) {
  const channels = rgbFromHex(hex).map((channel) => channel / 255).map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  );
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

export function contrastRatio(foreground, background) {
  if (!VALID_HEX_COLOR.test(foreground) || !VALID_HEX_COLOR.test(background)) return 1;
  const luminances = [relativeLuminance(foreground), relativeLuminance(background)].sort((a, b) => b - a);
  return Number(((luminances[0] + 0.05) / (luminances[1] + 0.05)).toFixed(2));
}

export function getAppearancePreset(name) {
  const preset = APPEARANCE_PRESETS[name];
  if (!preset) return normalizeAppearancePreferences();
  return normalizeAppearancePreferences({ ...DEFAULT_APPEARANCE, theme: name, resetTheme: name, colors: preset.colors });
}

export function applyAppearancePreset(name, currentPreferences) {
  const current = normalizeAppearancePreferences(currentPreferences);
  const preset = getAppearancePreset(name);
  return normalizeAppearancePreferences({
    ...preset,
    vnBoxOpacity: current.vnBoxOpacity,
    vnFontSize: current.vnFontSize,
    fontScale: current.fontScale,
  });
}

export function resetAppearanceColor(preferences, colorKey) {
  const current = normalizeAppearancePreferences(preferences);
  if (!COLOR_KEYS.includes(colorKey)) return current;
  const presetName = current.resetTheme;
  const presetColor = APPEARANCE_PRESETS[presetName].colors[colorKey];
  return normalizeAppearancePreferences({
    ...current,
    theme: "custom",
    colors: { ...current.colors, [colorKey]: presetColor },
  });
}
