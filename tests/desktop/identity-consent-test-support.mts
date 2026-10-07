import type {
  DesktopIdentityQueryConsentReceipt,
  DesktopIdentityQueryConsentScope,
} from "../../src/desktop/contract.js";

// Non-suite test support uses .mts so Vitest's tests/**/*.ts discovery does not collect it.
const PROFILE_HASH = "2c9ec1c913417e9ce87cf685a085d4a4ebf4cf5a80083e6b31b26d1a09ba62d7";
const CONTROL_DESCRIPTOR_HASH = "9038092388120fc28debe9b37539ad4e11a13338bb49beae01e0a9865a726cb4";
const STATION_REVISION_ID = "0aad66280a2635761181267d048e260e12d13b88cbd7b116459048539335607d";
const STATION_REVISION_MANIFEST_SHA256 = "8d0f50379cae8c91f884c068c43a16719641eb1c2bb8538a68581b8be7846a5e";

export function testIdentityQueryConsentReceipt(
  scope: DesktopIdentityQueryConsentScope,
  sequence = 1,
): DesktopIdentityQueryConsentReceipt {
  return {
    authority: {
      ...structuredClone(scope),
      stationId: "qdst_test_identity_consent",
      profileHash: PROFILE_HASH,
      controlDescriptorHash: CONTROL_DESCRIPTOR_HASH,
      stationRevisionId: STATION_REVISION_ID,
      stationRevisionManifestSha256: STATION_REVISION_MANIFEST_SHA256,
      identityQueries: [],
    },
    recordMac: sequence.toString(16).repeat(64).slice(0, 64),
  };
}
