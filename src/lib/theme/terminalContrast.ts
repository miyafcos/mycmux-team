// Transparent terminal backgrounds retain the theme's RGB channels. xterm
// ignores alpha when measuring contrast, so its reference is the theme color
// in both glass and opaque modes; CSS still composites the wallpaper beneath.
export const TERMINAL_MIN_CONTRAST_DARK = 7;
export const TERMINAL_MIN_CONTRAST_LIGHT = 4.5;
// xterm compares against theme RGB, while the real glass backdrop is a wallpaper
// composite. Leave headroom: Geppaku + Monterey + frosted measured 3.95 -> 5.53.
export const TERMINAL_MIN_CONTRAST_LIGHT_MEDIA = 5.5;

/**
 * The contrast policy, in one place. Live theme updates, cached reattach and
 * cold init all call this, so a terminal cannot end up on a different rule
 * than its neighbour.
 */
export function resolveMinimumContrastRatio(input: {
  mediaActive: boolean;
  isLight: boolean;
  backdrop?: string;
}): number {
  if (!input.isLight) return TERMINAL_MIN_CONTRAST_DARK;
  if (input.mediaActive && input.backdrop) return 7;
  return input.mediaActive ? TERMINAL_MIN_CONTRAST_LIGHT_MEDIA : TERMINAL_MIN_CONTRAST_LIGHT;
}
