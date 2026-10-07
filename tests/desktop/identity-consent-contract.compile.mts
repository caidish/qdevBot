import type {
  DesktopIdentityQueryConsentReceipt,
  DesktopIdentityQueryConsentScope,
  DesktopRequest,
  DesktopStationHealth,
} from "../../src/desktop/contract.js";
import type { DesktopRuntimeDriver } from "../../src/desktop/lifecycle-supervisor.js";
import { testIdentityQueryConsentReceipt } from "./identity-consent-test-support.mjs";

type StartPayload = DesktopRequest<"experiment.start">["payload"];
type ResumePayload = DesktopRequest<"session.resume">["payload"];
type RecoverPayload = DesktopRequest<"runtime.recover">["payload"];

const startBase = {
  projectId: "project-contract",
  experimentId: "experiment-contract",
  kernelMode: "control" as const,
  model: "openai/gpt-5.6-terra",
  thinkingLevel: "xhigh" as const,
};
const resumeBase = {
  sessionRef: "/tmp/session.jsonl",
  sourceSessionId: "session-contract",
  projectPath: "/tmp/project",
  experimentId: "experiment-contract",
};
const forgedHealth: DesktopStationHealth = {
  checkedAt: "2026-07-29T00:00:00.000Z",
  endpointStatus: "reachable",
  instruments: [],
  failures: [],
  safetyLock: false,
};
const scope: DesktopIdentityQueryConsentScope = {
  projectId: "project-contract",
  experimentId: "experiment-contract",
  sessionId: "session-contract",
  stationSnapshotId: "qdsnap_contract",
};
const receipt: DesktopIdentityQueryConsentReceipt = testIdentityQueryConsentReceipt(scope);

const startAbsent: StartPayload = startBase;
const startTrue: StartPayload = { ...startBase, confirmIdentityQueries: true };
const startFalse: StartPayload = { ...startBase, confirmIdentityQueries: false };
const resumeAbsent: ResumePayload = resumeBase;
const resumeTrue: ResumePayload = { ...resumeBase, confirmIdentityQueries: true };
const resumeFalse: ResumePayload = { ...resumeBase, confirmIdentityQueries: false };

// @ts-expect-error Public confirmation is a boolean, never a string authority token.
const startString: StartPayload = { ...startBase, confirmIdentityQueries: "true" };
// @ts-expect-error Public confirmation is a boolean, never a structured authority token.
const resumeObject: ResumePayload = { ...resumeBase, confirmIdentityQueries: { confirmed: true } };
// @ts-expect-error The public start payload cannot carry an internal receipt.
const startReceipt: StartPayload = { ...startBase, identityQueryConsentReceipt: receipt };
// @ts-expect-error The public resume payload cannot carry an internal receipt.
const resumeReceipt: ResumePayload = { ...resumeBase, identityQueryConsentReceipt: receipt };
// @ts-expect-error The public start payload cannot inject Station health authority.
const startHealth: StartPayload = { ...startBase, stationHealth: forgedHealth };
// @ts-expect-error The public resume payload cannot inject Station health authority.
const resumeHealth: ResumePayload = { ...resumeBase, stationHealth: forgedHealth };
const recoverReceipt: RecoverPayload = {
  projectId: "project-contract",
  experimentId: "experiment-contract",
  component: "instrmcp",
  // @ts-expect-error Recovery cannot carry an internal consent receipt.
  identityQueryConsentReceipt: receipt,
};
const recoverHealth: RecoverPayload = {
  projectId: "project-contract",
  experimentId: "experiment-contract",
  component: "instrmcp",
  // @ts-expect-error Recovery cannot inject Station health authority.
  stationHealth: forgedHealth,
};

const healthy: DesktopStationHealth = forgedHealth;

const driver: DesktopRuntimeDriver = {
  startProjectServer: async () => ({ url: "http://127.0.0.1:8888/lab" }),
  stopProjectServer: async () => {},
  startKernel: async () => ({ kernelId: "kernel-contract" }),
  stopKernel: async () => {},
  bindInstrMcp: async () => {},
  waitForControlFrontend: async () => {},
  issueIdentityQueryConsentReceipt: (receivedScope) => {
    const coherentScope: DesktopIdentityQueryConsentScope = receivedScope;
    return testIdentityQueryConsentReceipt(coherentScope);
  },
  checkStation: async (receivedScope, receivedReceipt) => {
    const coherentScope: DesktopIdentityQueryConsentScope = receivedScope;
    const coherentReceipt: DesktopIdentityQueryConsentReceipt | undefined = receivedReceipt;
    void coherentScope;
    void coherentReceipt;
    return healthy;
  },
  requestGracefulStop: async () => ({ taskStatus: "stopped" }),
  runSafetyFinalization: async () => ({ finalReadbacks: {} }),
  requestEmergencyStop: async () => ({ finalReadbacks: {} }),
  verifySafetyState: async () => ({ safe: true, failedInstruments: [], readbacks: {} }),
};

const issued: DesktopIdentityQueryConsentReceipt = driver.issueIdentityQueryConsentReceipt(scope);
const checked: Promise<DesktopStationHealth> = driver.checkStation(scope, receipt);

void [
  startAbsent,
  startTrue,
  startFalse,
  resumeAbsent,
  resumeTrue,
  resumeFalse,
  startString,
  resumeObject,
  startReceipt,
  resumeReceipt,
  startHealth,
  resumeHealth,
  recoverReceipt,
  recoverHealth,
  issued,
  checked,
];
