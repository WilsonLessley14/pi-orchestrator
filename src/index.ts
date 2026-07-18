// Extension entry point. pi discovers this via
// ~/.pi/agent/extensions/pi-orchestrator/index.ts (symlinked by
// pi-orchestrator-setup). Loaded by jiti — TypeScript runs as-is.

import type { ExtensionAPI } from "./pi-types.ts";
import { registerAll } from "./shell/tools.ts";

export default function (pi: ExtensionAPI) {
  registerAll(pi);
}
