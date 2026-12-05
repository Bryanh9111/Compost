#!/usr/bin/env bun
import {registerIndexes} from "./commands/indexes";
import {registerMaintenance} from "./commands/maintenance";
import { Command } from "@commander-js/extra-typings";
import { registerDaemon } from "./commands/daemon";
import { registerAdd } from "./commands/add";
import { registerQuery } from "./commands/query";
import { registerAsk } from "./commands/ask";
import { registerDoctor } from "./commands/doctor";
import { registerHook } from "./commands/hook";
import { registerReflect } from "./commands/reflect";
import { registerDrain } from "./commands/drain";
import { registerBackup, registerRestore } from "./commands/backup";
import { registerAudit } from "./commands/audit";
import { registerTriage } from "./commands/triage";
import { registerEngramPull } from "./commands/engram-pull";
import { registerEngramPush } from "./commands/engram-push";
import { registerGaps } from "./commands/gaps";
import { registerDigest } from "./commands/digest";
import { registerCuriosity } from "./commands/curiosity";
import { registerCrawl } from "./commands/crawl";
import { registerCapture } from "./commands/capture";
import { registerCover } from "./commands/cover";
import { registerRoute } from "./commands/route";
import { registerDid } from "./commands/did";
import { registerReconcile } from "./commands/reconcile";
import { registerPatterns } from "./commands/patterns";
import { registerFailures } from "./commands/failures";
import { registerMcp } from "./commands/mcp";
import { registerReason } from "./commands/reason";

export function createProgram() {
const program = new Command()
  .name("compost")
  .description("Compost — action ledger, coverage and artifact routing")
  .version("0.1.0");

registerDaemon(program);
registerAdd(program);
registerQuery(program);
registerAsk(program);
registerDoctor(program);
registerMaintenance(program);
registerIndexes(program);
registerHook(program);
registerReflect(program);
registerDrain(program);
registerBackup(program);
registerRestore(program);
registerAudit(program);
registerTriage(program);
registerEngramPull(program);
registerEngramPush(program);
registerGaps(program);
registerDigest(program);
registerCuriosity(program);
registerCrawl(program);
registerCapture(program);
registerCover(program);
registerRoute(program);
registerDid(program);
registerReconcile(program);
registerPatterns(program);
registerFailures(program);
registerMcp(program);
registerReason(program);

return program;
}

if (import.meta.main) await createProgram().parseAsync(process.argv);
