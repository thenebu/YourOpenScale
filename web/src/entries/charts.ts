/** Charts entry (dashboard + overview): registers the islands and mounts them as they scroll into view. */
import "../charts/islands.ts";
import { mountIslands } from "../charts/mount.ts";
import { initChartExpand } from "../charts/expand.ts";

const start = () => {
  mountIslands();
  initChartExpand();
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
