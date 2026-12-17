/* Chart and status helpers shared by the browser host and embedded views.
 * Canvas and SVG use the same resolved library chart scheme as Mantine. */
import { bad, info, ok, warn } from "./tokens";
import { chart, series } from "./theme";

/* "unknown" is neutral, not alarming: an empty window has nothing to grade, and
   painting it red claims a failure as confidently as green claimed health. */
function healthColor(health: string) {
  if (health === "healthy") return "ok";
  if (health === "degraded") return "warn";
  if (health === "unknown") return "gray";
  return "bad";
}

/* A chart is drawn into a canvas or SVG that cannot read CSS custom
   properties, so these hand ECharts resolved values from the same ramps
   Mantine gets. The shade differs by scheme for the same reason the accent
   does: a lighter stop reads on the dark ground, a darker one on white. */
export function chartTheme(dark: boolean) {
  return chart[dark ? "dark" : "light"];
}

export function statusHex(dark: boolean) {
  const shade = dark ? 5 : 7;
  return { ok: ok[shade], warn: warn[shade], bad: bad[shade], info: info[shade] };
}

export function healthMarkColor(health: string, dark: boolean) {
  const tone = healthColor(health);
  return tone === "gray" ? dark ? chartTheme(true).muted : "#92929A" : statusHex(dark)[tone];
}

/** Fixed chart-order identity slots. Overflow is muted, never cycled. */
export function seriesSlot(index: number, dark: boolean) {
  const palette = series[dark ? "dark" : "light"];
  return palette[index] ?? chartTheme(dark).muted;
}

/** A node's shape says what its colour says.
 *
 *  Health was drawn in green, amber and red alone, which is the one channel a
 *  reader with a colour vision deficiency does not have: a service map became
 *  twenty identical circles. The shapes are ordered by severity so the map also
 *  reads at a glance — a diamond stands out from a ring the way an alarm should.
 */
export function healthSymbol(health: string) {
  if (health === "unhealthy") return "diamond";
  if (health === "degraded") return "roundRect";
  return "circle";
}

// Neutral trace, debug and unspecified slots in the log distribution.
export const logSeverityNeutrals = ["#aaaab2", "#94949d", "#c2c2c9"] as const;
