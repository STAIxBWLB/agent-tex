import type { Variant } from "../config.ts";

export const PRESETS: Readonly<Record<string, Pick<Variant, "classOptions" | "beamerNotes">>> = {
  slides: { classOptions: [] },
  handout: { classOptions: ["handout"] },
  notes: { classOptions: [], beamerNotes: "second-screen" },
  "notes-only": { classOptions: [], beamerNotes: "only" },
};

export function beamerVariant(variant: Variant): Variant {
  const preset = Object.hasOwn(PRESETS, variant.name) ? PRESETS[variant.name] : undefined;
  if (!preset) return variant;
  return { ...preset, name: variant.name, classOptions: [...new Set([...preset.classOptions, ...variant.classOptions])] };
}
