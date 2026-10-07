export default function createQdbSafetyProvider(manifest, host) {
  if (!host?.virtualState) {
    throw new Error("QDB virtual safety provider requires the Desktop virtual-state host.");
  }

  const virtualStateBridge = Object.freeze({
    schemaVersion: "qdevbot.station-owned-virtual-state/1",
    parameters: Object.freeze([Object.freeze({
      instrument: "qdb_xnedofzgi",
      parameter: "barrier_compensation",
      initialValue: "0",
      safeValue: "0",
      allowedValues: Object.freeze(["0", "1"]),
    })]),
  });
  let activeSnapshotId = null;

  const requireSnapshotId = () => {
    if (!activeSnapshotId) {
      throw new Error("QDB virtual safety provider has no verified Station snapshot.");
    }
    return activeSnapshotId;
  };

  return {
    providerId: manifest.providerId,
    providerRevision: manifest.providerRevision,
    virtualStateBridge,

    async checkHealth(snapshotId) {
      activeSnapshotId = snapshotId;
      const health = await host.virtualState.checkHealth(snapshotId, virtualStateBridge);
      return {
        ...health,
        verificationEvidence: {
          providerId: manifest.providerId,
          providerRevision: manifest.providerRevision,
          healthy: health.healthy,
          readbacks: health.readbacks,
          ruleId: "qdb-xnedofzgi-virtual-compensation-off-v2",
          stateSource: "desktop-station-owned-virtual-state",
        },
      };
    },

    async abort(operationId) {
      return host.virtualState.applySafety(
        requireSnapshotId(),
        virtualStateBridge,
        "abort",
        operationId,
      );
    },

    async finalize(operationId, preserveDeclaredState) {
      if (preserveDeclaredState) {
        throw new Error("QDB virtual safety provider does not support preserving an active compensation state.");
      }
      return host.virtualState.applySafety(
        requireSnapshotId(),
        virtualStateBridge,
        "finalize",
        operationId,
      );
    },

    async readFinal(operationId) {
      return host.virtualState.readFinal(
        requireSnapshotId(),
        virtualStateBridge,
        operationId,
      );
    },
  };
}
