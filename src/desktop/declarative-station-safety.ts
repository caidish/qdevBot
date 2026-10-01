import type {
  DesktopDeclarativeStationSafetyPlanV1,
  DesktopStationControlDescriptorV1,
} from "./contract.js";
import type {
  DesktopStationSafetyProvider,
  DesktopStationSafetyReadback,
  DesktopStationSafetyStep,
} from "./station-safety-provider-registry.js";

export const DECLARATIVE_STATION_SAFETY_PROVIDER_ID = "qdevbot.declarative-qcodes" as const;
// SHA-256 of "qdevbot.declarative-qcodes/2:isolated-exact-station-runner-preflight-and-safe-readback".
// Keep this literal so the descriptor helpers remain browser-safe when the
// Station setup UI imports them into the Desktop webview.
export const DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION =
  "abcb690c59d652300cf5f5acc0c15d3f379a98fd93a6db6114aaa947966ab5b0" as const;

export function isDeclarativeStationSafetyDescriptor(
  descriptor: DesktopStationControlDescriptorV1,
): descriptor is DesktopStationControlDescriptorV1 & {
  safetyProvider: DesktopStationControlDescriptorV1["safetyProvider"] & {
    safetyPlan: DesktopDeclarativeStationSafetyPlanV1;
  };
} {
  return descriptor.safetyProvider.providerId === DECLARATIVE_STATION_SAFETY_PROVIDER_ID
    && descriptor.safetyProvider.providerRevision === DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION
    && descriptor.safetyProvider.safetyPlan?.schemaVersion === "qdevbot.declarative-safety-plan/1";
}

export interface DesktopDeclarativeSafetyExecutionResult {
  steps: DesktopStationSafetyStep[];
  readbacks: DesktopStationSafetyReadback[];
  safe: boolean;
  ruleId: string;
}

export class DesktopDeclarativeStationSafetyProvider implements DesktopStationSafetyProvider {
  readonly providerId = DECLARATIVE_STATION_SAFETY_PROVIDER_ID;
  readonly providerRevision = DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION;
  private readonly completed = new Map<string, DesktopDeclarativeSafetyExecutionResult>();

  constructor(
    private readonly snapshotId: string,
    private readonly execute: (
      mode: "health" | "safety",
      operationId: string,
    ) => Promise<DesktopDeclarativeSafetyExecutionResult>,
  ) {}

  async checkHealth(snapshotId: string): Promise<{
    healthy: boolean;
    readbacks: DesktopStationSafetyReadback[];
    verificationEvidence: unknown;
  }> {
    if (snapshotId !== this.snapshotId) throw new Error("Declarative safety snapshot identity changed.");
    const result = await this.execute("health", `health:${snapshotId}`);
    return {
      healthy: result.safe,
      readbacks: result.readbacks,
      verificationEvidence: {
        providerId: this.providerId,
        providerRevision: this.providerRevision,
        healthy: result.safe,
        readbacks: result.readbacks,
        ruleId: result.ruleId,
      },
    };
  }

  async abort(operationId: string): Promise<{ operationId: string; steps: DesktopStationSafetyStep[] }> {
    const result = await this.runOnce(operationId);
    return { operationId, steps: result.steps };
  }

  async finalize(operationId: string, preserveDeclaredState: boolean): Promise<{
    operationId: string;
    steps: DesktopStationSafetyStep[];
  }> {
    if (preserveDeclaredState) {
      throw new Error("The built-in declarative safety plan does not preserve active hardware state.");
    }
    const result = await this.runOnce(operationId);
    return { operationId, steps: result.steps };
  }

  async readFinal(operationId: string): Promise<{
    operationId: string;
    safe: boolean;
    ruleId: string;
    readbacks: DesktopStationSafetyReadback[];
  }> {
    const result = this.completed.get(operationId);
    if (!result) throw new Error("Declarative safety final readback was requested before safety actions completed.");
    return {
      operationId,
      safe: result.safe,
      ruleId: result.ruleId,
      readbacks: result.readbacks,
    };
  }

  private async runOnce(operationId: string): Promise<DesktopDeclarativeSafetyExecutionResult> {
    const existing = this.completed.get(operationId);
    if (existing) return existing;
    const result = await this.execute("safety", operationId);
    this.completed.set(operationId, result);
    return result;
  }
}
