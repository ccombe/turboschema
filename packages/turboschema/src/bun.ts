import type { BunPlugin } from "bun";
import {
  turboschemaBun as baseTurboschemaBun,
  type TurboSchemaBunOptions,
} from "@turboschema/bun";

export type { TurboSchemaBunOptions };

export function turboschema(options: TurboSchemaBunOptions = {}): BunPlugin {
  return baseTurboschemaBun({
    runtimeSpecifier: "turboschema/runtime",
    ...options,
  });
}

export const turboschemaBun = turboschema;
export default turboschema;
