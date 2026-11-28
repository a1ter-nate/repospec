import type { FlowHazard } from "../types.ts";
import { scanSource } from "./codeScan.ts";
import { detectNonIdempotentRetries } from "./retryHazards.ts";
import { detectIoInsideTransaction } from "./transactionIo.ts";
import { detectUnboundedReads } from "./unboundedReads.ts";
import type { ModuleReader } from "./moduleResolver.ts";
import { vendorReceivers } from "./vendorBindings.ts";

export { computeLdfiMinimalCutSets, detectDerivedStateSyncHazards } from "./ldfi.ts";
export { localModuleReader } from "./moduleResolver.ts";

const TEST_OR_EXAMPLE_RE = /(?:__tests__|\.test\.|\.spec\.|(?:^|\/)(?:tests?|examples|fixtures)\/|_tests?\.rs$)/i;
const DOTNET_TEST_FILE_RE = /Tests?\.cs$/;

export function detectGunawiResilienceHazards(relFile: string, text: string, readModule?: ModuleReader): FlowHazard[] {
  if (TEST_OR_EXAMPLE_RE.test(relFile) || DOTNET_TEST_FILE_RE.test(relFile)) return [];
  const src = scanSource(relFile, text);
  const receivers = vendorReceivers(src, readModule);
  return [
    ...detectIoInsideTransaction(relFile, src, receivers),
    ...detectNonIdempotentRetries(relFile, src, receivers),
    ...detectUnboundedReads(relFile, src),
  ];
}
