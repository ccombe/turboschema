import {
  turboschemaRollup as baseTurboschemaRollup,
  type RollupCompatiblePlugin,
  type TurboSchemaRollupOptions,
} from "@turboschema/rollup";

export type { RollupCompatiblePlugin, TurboSchemaRollupOptions };

export function turboschema(options: TurboSchemaRollupOptions = {}): RollupCompatiblePlugin {
  return baseTurboschemaRollup({
    runtimeSpecifier: "turboschema/runtime",
    ...options,
  });
}

export const turboschemaRollup = turboschema;
export default turboschema;
