import type { CapabilityProfile, CapabilityResolutionResult } from "@hooknostic/core";

export function digestResolution(resolved: CapabilityResolutionResult): string;
export function sweepRanges(profiles: readonly CapabilityProfile[]): string[];
