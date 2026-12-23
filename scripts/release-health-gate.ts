#!/usr/bin/env bun
/**
 * Release health gate (#737).
 *
 * Evaluates a metrics snapshot against docs/releases/health-gates.json and
 * prints the rollout decision as JSON. The deployment pipeline acts on the exit
 * code:
 *
 *   0   proceed    every gate is within its threshold
 *   10  pause      a pause gate is breached, or a gate has too little data
 *   20  rollback   a rollback gate is breached
 *   1   error      invalid policy or snapshot
 *
 * Missing or short metric data pauses the rollout. The gate fails closed rather
 * than assuming health.
 *
 * Usage:
 *   bun run scripts/release-health-gate.ts --metrics <snapshot.json>
 *     [--policy <file>] [--mode evaluate|resume]
 *
 * Snapshot format: { "<gate name>": [value, ...] }, one value per one-minute
 * window, oldest first.
 *
 * --mode evaluate (default) answers "is this release healthy right now?".
 * --mode resume answers "may a paused rollout continue?". Every gate that has a
 * recovery rule must be at or below its recovery threshold for its recovery
 * windows, and no gate may be breached. The snapshot does not record which gate
 * paused the rollout, so the check applies to all of them.
 *
 * Deployment smoke checks (#125):
 *   bun run scripts/release-health-gate.ts --smoke <smoke.json>
 *     [--metrics <snapshot.json>] [--policy <file>] [--mode evaluate|resume]
 *
 * Smoke checks verify API readiness, frontend availability, database
 * compatibility and payment configuration. They are environment-safe: they only
 * perform read-only requests and never create bookings or move funds. A failed
 * required smoke check blocks promotion (exit 10) or, when the check is marked
 * as a rollback trigger, requests rollback (exit 20). The combined report links
 * the release version, migration state and health results for the deployment
 * record.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type GateAction = 'pause' | 'rollback';
export type Decision = 'proceed' | 'pause' | 'rollback';
export type Mode = 'evaluate' | 'resume';

/**
 * Deployment manifest (#117) as recorded by the release tooling. Only the
 * fields needed to verify a rollout are modelled here; unknown fields are
 * ignored so the manifest can grow without breaking the gate.
 */
export interface ManifestContract {
  name: string;
  contract_id: string;
  wasm_sha256: string;
}

export interface DeploymentManifest {
  network: string;
  contracts: ManifestContract[];
}

/**
 * What the operator observes on the target network: the contract IDs and
 * artifact hashes actually deployed, keyed by contract name.
 */
export type DeployedContracts = Record<string, { contract_id: string; wasm_sha256: string }>;

export type ManifestStatus = 'ok' | 'mismatch' | 'missing_manifest' | 'missing_deployment';

export interface ManifestCheck {
  status: ManifestStatus;
  network: string | null;
  mismatches: string[];
}

export type SmokeCheckName =
  | 'api_readiness'
  | 'frontend_availability'
  | 'database_compatibility'
  | 'payment_configuration';

export type SmokeStatus = 'ok' | 'failed' | 'skipped';

export interface SmokeCheck {
  name: SmokeCheckName;
  status: SmokeStatus;
  required: boolean;
  action: GateAction;
  detail: string;
}

export interface SmokeReport {
  environment: string;
  version: string;
  migration_state: string;
  checks: SmokeCheck[];
}

export interface SmokeEvaluation {
  decision: Decision;
  checks: SmokeCheck[];
}

export interface Recovery {
  threshold: number;
  windows: number;
}

export interface Gate {
  name: string;
  threshold: number;
  consecutive_windows: number;
  action: GateAction;
  recovery: Recovery | null;
}

export interface Policy {
  policy_version: string;
  gates: Gate[];
}

export type Snapshot = Record<string, number[]>;

export type GateStatus = 'ok' | 'breached' | 'insufficient_data' | 'recovering';

export interface GateResult {
  name: string;
  action: GateAction;
  status: GateStatus;
  threshold: number;
  observed: number[];
}

export interface Evaluation {
  decision: Decision;
  gates: GateResult[];
}

export const EXIT_CODES: Record<Decision, number> = {
  proceed: 0,
  pause: 10,
  rollback: 20,
};

const ERROR_EXIT_CODE = 1;

function fail(message: string): never {
  throw new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parsePolicy(raw: unknown): Policy {
  if (!isRecord(raw) || typeof raw.policy_version !== 'string' || !Array.isArray(raw.gates)) {
    fail('policy must contain policy_version and a gates array');
  }

  const gates = raw.gates.map((entry, index): Gate => {
    if (!isRecord(entry)) fail(`gates[${index}] must be an object`);
    const { name, threshold, consecutive_windows, action, recovery } = entry;
    if (typeof name !== 'string' || name === '')
      fail(`gates[${index}].name must be a non-empty string`);
    if (typeof threshold !== 'number' || !Number.isFinite(threshold)) {
      fail(`gate ${String(name)} threshold must be a finite number`);
    }
    if (!Number.isInteger(consecutive_windows) || (consecutive_windows as number) < 1) {
      fail(`gate ${String(name)} consecutive_windows must be an integer >= 1`);
    }
    if (action !== 'pause' && action !== 'rollback') {
      fail(`gate ${String(name)} action must be "pause" or "rollback"`);
    }

    let parsedRecovery: Recovery | null = null;
    if (recovery !== null && recovery !== undefined) {
      if (
        !isRecord(recovery) ||
        typeof recovery.threshold !== 'number' ||
        !Number.isInteger(recovery.windows)
      ) {
        fail(`gate ${String(name)} recovery must have a numeric threshold and integer windows`);
      }
      parsedRecovery = {
        threshold: recovery.threshold as number,
        windows: recovery.windows as number,
      };
    }

    return {
      name: name as string,
      threshold,
      consecutive_windows: consecutive_windows as number,
      action,
      recovery: parsedRecovery,
    };
  });

  return { policy_version: raw.policy_version, gates };
}

export function parseSnapshot(raw: unknown): Snapshot {
  if (!isRecord(raw)) fail('metrics snapshot must be a JSON object keyed by gate name');

  const snapshot: Snapshot = {};
  for (const [name, values] of Object.entries(raw)) {
    if (
      !Array.isArray(values) ||
      !values.every((v) => typeof v === 'number' && Number.isFinite(v))
    ) {
      fail(`metric ${name} must be an array of finite numbers`);
    }
    snapshot[name] = values as number[];
  }
  return snapshot;
}

/**
 * Evaluates the rollout. A gate is breached when its most recent
 * `consecutive_windows` values are all above the threshold.
 */
export function evaluate(policy: Policy, snapshot: Snapshot): Evaluation {
  const gates = policy.gates.map((gate): GateResult => {
    const values = snapshot[gate.name] ?? [];
    if (values.length < gate.consecutive_windows) {
      return {
        name: gate.name,
        action: gate.action,
        status: 'insufficient_data',
        threshold: gate.threshold,
        observed: values,
      };
    }

    const observed = values.slice(-gate.consecutive_windows);
    const breached = observed.every((value) => value > gate.threshold);
    return {
      name: gate.name,
      action: gate.action,
      status: breached ? 'breached' : 'ok',
      threshold: gate.threshold,
      observed,
    };
  });

  return { decision: decide(gates), gates };
}

function decide(gates: GateResult[]): Decision {
  if (gates.some((g) => g.status === 'breached' && g.action === 'rollback')) return 'rollback';
  if (gates.some((g) => g.status !== 'ok')) return 'pause';
  return 'proceed';
}

/**
 * Decides whether a paused rollout may continue. Each gate with a recovery rule
 * needs its last `recovery.windows` values at or below `recovery.threshold`.
 * Gates without a recovery rule must be healthy in the current window. A gate
 * with too few windows is treated as still recovering.
 */
export function evaluateResume(policy: Policy, snapshot: Snapshot): Evaluation {
  const current = evaluate(policy, snapshot);
  const gates = current.gates.map((result): GateResult => {
    const gate = policy.gates.find((g) => g.name === result.name);
    if (!gate || result.status !== 'ok' || !gate.recovery) return result;

    const values = snapshot[gate.name] ?? [];
    const recent = values.slice(-gate.recovery.windows);
    const recovered =
      recent.length === gate.recovery.windows && recent.every((v) => v <= gate.recovery!.threshold);
    return recovered ? result : { ...result, status: 'recovering', observed: recent };
  });

  return { decision: decide(gates), gates };
}

export function evaluateMode(policy: Policy, snapshot: Snapshot, mode: Mode): Evaluation {
  return mode === 'resume' ? evaluateResume(policy, snapshot) : evaluate(policy, snapshot);
}

const SMOKE_CHECK_NAMES: readonly SmokeCheckName[] = [
  'api_readiness',
  'frontend_availability',
  'database_compatibility',
  'payment_configuration',
];

/**
 * Parses a smoke-check report. Every documented check must be present exactly
 * once so a missing check cannot silently pass the gate.
 */
export function parseSmokeReport(raw: unknown): SmokeReport {
  if (!isRecord(raw)) fail('smoke report must be a JSON object');
  const { environment, version, migration_state, checks } = raw;
  if (typeof environment !== 'string' || environment === '')
    fail('smoke report environment must be a non-empty string');
  if (typeof version !== 'string' || version === '')
    fail('smoke report version must be a non-empty string');
  if (typeof migration_state !== 'string' || migration_state === '')
    fail('smoke report migration_state must be a non-empty string');
  if (!Array.isArray(checks)) fail('smoke report checks must be an array');

  const parsed = checks.map((entry, index): SmokeCheck => {
    if (!isRecord(entry)) fail(`checks[${index}] must be an object`);
    const { name, status, required, action, detail } = entry;
    if (!SMOKE_CHECK_NAMES.includes(name as SmokeCheckName)) {
      fail(`checks[${index}].name must be one of ${SMOKE_CHECK_NAMES.join(', ')}`);
    }
    if (status !== 'ok' && status !== 'failed' && status !== 'skipped') {
      fail(`check ${String(name)} status must be "ok", "failed" or "skipped"`);
    }
    if (typeof required !== 'boolean') fail(`check ${String(name)} required must be a boolean`);
    if (action !== 'pause' && action !== 'rollback') {
      fail(`check ${String(name)} action must be "pause" or "rollback"`);
    }
    if (typeof detail !== 'string') fail(`check ${String(name)} detail must be a string`);
    return {
      name: name as SmokeCheckName,
      status,
      required,
      action,
      detail,
    };
  });

  const seen = new Set<SmokeCheckName>();
  for (const check of parsed) {
    if (seen.has(check.name)) fail(`smoke report contains duplicate check ${check.name}`);
    seen.add(check.name);
  }
  for (const name of SMOKE_CHECK_NAMES) {
    if (!seen.has(name)) fail(`smoke report is missing required check ${name}`);
  }

  return { environment, version, migration_state, checks: parsed };
}

/**
 * Evaluates smoke checks. A failed required check blocks promotion; a failed
 * required check whose action is "rollback" requests rollback. Skipped required
 * checks fail closed to pause. Optional checks never block.
 */
export function evaluateSmoke(report: SmokeReport): SmokeEvaluation {
  const blocking = report.checks.filter(
    (check) => check.required && (check.status === 'failed' || check.status === 'skipped')
  );

  let decision: Decision = 'proceed';
  if (blocking.some((check) => check.status === 'failed' && check.action === 'rollback')) {
    decision = 'rollback';
  } else if (blocking.length > 0) {
    decision = 'pause';
  }

  return { decision, checks: report.checks };
}

/**
 * Combines the metrics evaluation with the smoke evaluation. The most severe
 * decision wins (rollback > pause > proceed).
 */
export function combineDecisions(...decisions: Decision[]): Decision {
  if (decisions.includes('rollback')) return 'rollback';
  if (decisions.includes('pause')) return 'pause';
  return 'proceed';
}

function normalizeHash(value: string): string {
  return value.trim().toLowerCase().replace(/^sha256:/, '');
}

export function parseManifest(raw: unknown): DeploymentManifest {
  if (!isRecord(raw) || typeof raw.network !== 'string' || !Array.isArray(raw.contracts)) {
    fail('manifest must contain a network and a contracts array');
  }

  const contracts = raw.contracts.map((entry, index): ManifestContract => {
    if (!isRecord(entry)) fail(`contracts[${index}] must be an object`);
    const { name, contract_id, wasm_sha256 } = entry;
    if (typeof name !== 'string' || name === '')
      fail(`contracts[${index}].name must be a non-empty string`);
    if (typeof contract_id !== 'string' || contract_id === '')
      fail(`contract ${name} contract_id must be a non-empty string`);
    if (typeof wasm_sha256 !== 'string' || wasm_sha256 === '')
      fail(`contract ${name} wasm_sha256 must be a non-empty string`);
    return { name, contract_id, wasm_sha256 };
  });

  return { network: raw.network, contracts };
}

/**
 * Compares the deployed contract IDs and artifact hashes against the release
 * manifest. Any difference is a mismatch; a manifest contract that is not
 * deployed is reported as missing. The check fails closed: a missing manifest
 * or deployment record is never treated as healthy.
 */
export function verifyManifest(
  manifest: DeploymentManifest | null,
  deployed: DeployedContracts | null
): ManifestCheck {
  if (!manifest) return { status: 'missing_manifest', network: null, mismatches: [] };
  if (!deployed) return { status: 'missing_deployment', network: manifest.network, mismatches: [] };

  const mismatches: string[] = [];
  for (const contract of manifest.contracts) {
    const actual = deployed[contract.name];
    if (!actual) {
      mismatches.push(`${contract.name}: not deployed`);
      continue;
    }
    if (actual.contract_id !== contract.contract_id) {
      mismatches.push(
        `${contract.name}: contract_id ${actual.contract_id} != ${contract.contract_id}`
      );
    }
    if (normalizeHash(actual.wasm_sha256) !== normalizeHash(contract.wasm_sha256)) {
      mismatches.push(`${contract.name}: wasm_sha256 ${actual.wasm_sha256} != ${contract.wasm_sha256}`);
    }
  }

  return {
    status: mismatches.length === 0 ? 'ok' : 'mismatch',
    network: manifest.network,
    mismatches,
  };
}

function parseArgs(argv: string[]): {
  metrics: string | undefined;
  smoke: string | undefined;
  policy: string;
  mode: Mode;
  manifest?: string;
  deployed?: string;
} {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };

  const metrics = value('--metrics');
  const smoke = value('--smoke');
  if (!metrics && !smoke) fail('--metrics <snapshot.json> or --smoke <smoke.json> is required');

  const mode = value('--mode') ?? 'evaluate';
  if (mode !== 'evaluate' && mode !== 'resume') fail('--mode must be "evaluate" or "resume"');

  const defaultPolicy = resolve(import.meta.dir, '../docs/releases/health-gates.json');
  return {
    metrics,
    smoke,
    policy: value('--policy') ?? defaultPolicy,
    mode,
    manifest: value('--manifest'),
    deployed: value('--deployed'),
  };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

function main(): number {
  const {
    metrics,
    smoke,
    policy: policyPath,
    mode,
    manifest: manifestPath,
    deployed: deployedPath,
  } = parseArgs(process.argv.slice(2));

  const policyText = readFileSync(policyPath, 'utf-8');
  const policy = parsePolicy(JSON.parse(policyText));

  const decisions: Decision[] = [];
  let metricsResult: Evaluation | undefined;
  if (metrics) {
    const snapshot = parseSnapshot(readJson(metrics));
    metricsResult = evaluateMode(policy, snapshot, mode);
    decisions.push(metricsResult.decision);
  }

  let smokeReport: SmokeReport | undefined;
  let smokeResult: SmokeEvaluation | undefined;
  if (smoke) {
    smokeReport = parseSmokeReport(readJson(smoke));
    smokeResult = evaluateSmoke(smokeReport);
    decisions.push(smokeResult.decision);
  }

  // When a manifest is supplied the rollout also requires the deployed
  // contracts to match it. A mismatch pauses the rollout regardless of metrics.
  let manifestCheck: ManifestCheck | null = null;
  if (manifestPath) {
    const manifest = parseManifest(readJson(manifestPath));
    const deployed = deployedPath ? (readJson(deployedPath) as DeployedContracts) : null;
    manifestCheck = verifyManifest(manifest, deployed);
    if (manifestCheck.status !== 'ok') decisions.push('pause');
  }

  const decision = combineDecisions(...decisions);

  const report = {
    mode,
    decision,
    policy_version: policy.policy_version,
    policy_sha256: createHash('sha256').update(policyText).digest('hex'),
    evaluated_at: new Date().toISOString(),
    release: smokeReport
      ? {
          environment: smokeReport.environment,
          version: smokeReport.version,
          migration_state: smokeReport.migration_state,
        }
      : null,
    gates: metricsResult?.gates ?? [],
    smoke_checks: smokeResult?.checks ?? [],
    ...(manifestCheck ? { manifest: manifestCheck } : {}),
  };
  console.log(JSON.stringify(report, null, 2));
  return EXIT_CODES[decision];
}

if (import.meta.main) {
  try {
    process.exit(main());
  } catch (error) {
    console.error(`release-health-gate: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(ERROR_EXIT_CODE);
  }
}
