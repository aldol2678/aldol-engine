// ALDOL ENGINE NEXT M0.1 — capability detection with fail-closed decisions.
// A capability claim is only usable when (a) it says "supported" and (b) its evidence class is one
// the host explicitly accepted. "unknown" is never treated as "supported". Mock evidence is never
// reported as real evidence, and this lab build verifies no real driver at all.

import { ErrorCode } from './errors.mjs';

export const Support = Object.freeze({ SUPPORTED: 'supported', UNSUPPORTED: 'unsupported', UNKNOWN: 'unknown' });
export const Evidence = Object.freeze({ REAL: 'real', MOCK: 'mock', NONE: 'none' });

export const KNOWN_FEATURES = Object.freeze(['surface', 'instancing', 'depth-buffer', 'float-targets', 'webgl2', 'webgpu']);

// Driver kinds whose "real" evidence has been independently verified on hardware.
// M0.1 is Gate A only: the list is empty on purpose, so "real" claims are never honoured here.
export const VERIFIED_REAL_DRIVERS = Object.freeze([]);

export const REAL_GPU_STATUS = Object.freeze({ status: 'NOT_RUN', verified: false, note: 'no real WebGL2/WebGPU/native device was probed in M0.1' });

const SUPPORT_VALUES = new Set(Object.values(Support));

/**
 * Normalises whatever a driver's probe() reports. Never throws. Anything missing, malformed or
 * thrown becomes "unknown".
 */
export function detectCapabilities(driver) {
  let raw = null;
  let probeError = null;
  let kind = 'unknown';
  try {
    if (typeof driver.kind === 'string') kind = driver.kind;
    raw = driver.probe();
  } catch {
    probeError = 'PROBE_THREW';
  }
  // The probe is synchronous. A thenable is not an answer; its settlement is observed so that a
  // later rejection cannot escape, and everything stays unknown.
  try {
    if (raw !== null && (typeof raw === 'object' || typeof raw === 'function') && typeof raw.then === 'function') {
      const pending = raw;
      raw = null;
      probeError = 'PROBE_ASYNC_UNSUPPORTED';
      pending.then(() => {}, () => {});
    }
  } catch {
    raw = null;
    probeError = probeError ?? 'PROBE_HOSTILE';
  }
  let rawFeatures = null;
  let claimed = Evidence.NONE;
  try {
    if (raw !== null && typeof raw === 'object') {
      rawFeatures = raw.features !== null && typeof raw.features === 'object' ? raw.features : null;
      if (raw.evidence === Evidence.REAL || raw.evidence === Evidence.MOCK || raw.evidence === Evidence.NONE) claimed = raw.evidence;
      else probeError = probeError ?? 'EVIDENCE_MALFORMED';
    } else if (probeError === null) {
      probeError = 'PROBE_MALFORMED';
    }
  } catch {
    probeError = 'PROBE_HOSTILE';
    rawFeatures = null;
  }

  let evidence = claimed;
  let evidenceNote = null;
  if (claimed === Evidence.REAL && !VERIFIED_REAL_DRIVERS.includes(kind)) {
    evidence = Evidence.NONE;
    evidenceNote = 'UNVERIFIED_REAL_EVIDENCE';
  }

  const features = {};
  for (const name of KNOWN_FEATURES) {
    let v = Support.UNKNOWN;
    try {
      const claim = rawFeatures === null ? undefined : rawFeatures[name];
      if (probeError === null && SUPPORT_VALUES.has(claim)) v = claim;
    } catch {
      v = Support.UNKNOWN;
    }
    // A positive claim without usable evidence is not knowledge.
    if (v === Support.SUPPORTED && evidence === Evidence.NONE) v = Support.UNKNOWN;
    features[name] = v;
  }

  return Object.freeze({
    backendKind: kind,
    evidence,
    claimedEvidence: claimed,
    evidenceNote,
    probeError,
    features: Object.freeze(features),
    realGpu: REAL_GPU_STATUS,
  });
}

/**
 * Fail-closed decision. `required` and `acceptEvidence` are already-validated string arrays.
 * @returns {{ok:true}|{ok:false,code:string,reason:string,feature:string}}
 */
export function decideCapabilities(report, required, acceptEvidence) {
  for (const feature of [...required].sort()) {
    const status = report.features[feature];
    if (status === Support.UNSUPPORTED) {
      return Object.freeze({ ok: false, code: ErrorCode.CAPABILITY_UNSUPPORTED, reason: 'FEATURE_UNSUPPORTED', feature });
    }
    if (status !== Support.SUPPORTED) {
      return Object.freeze({ ok: false, code: ErrorCode.CAPABILITY_UNKNOWN, reason: report.evidenceNote ?? 'FEATURE_UNKNOWN', feature });
    }
    if (!acceptEvidence.includes(report.evidence)) {
      return Object.freeze({ ok: false, code: ErrorCode.CAPABILITY_UNKNOWN, reason: 'EVIDENCE_NOT_ACCEPTED', feature });
    }
  }
  return Object.freeze({ ok: true });
}
