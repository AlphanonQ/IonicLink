import { normalizeDoi } from "../doi";

/** Preserve the reported label. Only disambiguate BMP in a verified source.
 * Molodkina et al., J. Electroanal. Chem. 922 (2022) 116768, PDF p. 2:
 * 1-butyl-1-methylpyrrolidinium dicyanamide ([BMP][DCA]).
 */
export function conductivityCationStructureLabel(label: string, anion: string, doi?: string): string {
  return /^\[?BMP\]?\+?$/i.test(label.trim()) && /^\[?DCA\]?-?$/i.test(anion.trim())
    && normalizeDoi(doi ?? "") === "10.1016/j.jelechem.2022.116768"
    ? "[Pyr1,4]" : label;
}
