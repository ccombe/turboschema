#!/usr/bin/env node
import { runCli } from "@turboschema/cli";

await runCli(process.argv.slice(2), { runtimeSpecifier: "turboschema/runtime" });
