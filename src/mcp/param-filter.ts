/**
 * Parameter filter/screening for instrMCP.
 * Blocklist approach: everything visible by default, user hides what they don't need.
 * Config keyed by driver type (e.g., "MockDAC") so multiple instances share rules.
 * Stored in ~/.qdevbot/config/instrmcp.json under "paramFilter" key.
 */

import { loadInstrMCPConfig, saveInstrMCPConfig } from "../config.js";

export interface ParamFilterConfig {
  enabled: boolean;
  drivers: Record<string, DriverFilter>;  // keyed by driver type (e.g., "MockDAC")
}

export interface DriverFilter {
  hidden: string[]; // glob patterns like "*.dac_output", "ch01.smc"
}

/**
 * Load parameter filter from config.json.
 * Returns default (enabled, empty) config if not set.
 */
export function loadParamFilter(): ParamFilterConfig {
  const instrConfig = loadInstrMCPConfig();
  return {
    enabled: instrConfig.paramFilter?.enabled ?? true,
    drivers: instrConfig.paramFilter?.drivers ?? {},
  };
}

/**
 * Save parameter filter to config/instrmcp.json.
 */
export function saveParamFilter(filter: ParamFilterConfig): void {
  const instrConfig = loadInstrMCPConfig();
  instrConfig.paramFilter = {
    enabled: filter.enabled,
    drivers: filter.drivers,
  };
  saveInstrMCPConfig(instrConfig);
}

/**
 * Default empty config — everything visible.
 */
export function getDefaultParamFilter(): ParamFilterConfig {
  return {
    enabled: true,
    drivers: {},
  };
}

/**
 * Check if a parameter path matches a hidden pattern.
 *
 * Pattern syntax:
 * - Literal: "ch01.voltage" matches exactly "ch01.voltage"
 * - Wildcard: "*.voltage" matches "ch01.voltage", "ch02.voltage", etc.
 * - Segment-based: split on ".", "*" matches any single segment
 */
export function isParameterHidden(
  driverType: string,
  paramPath: string,
  config: ParamFilterConfig,
): boolean {
  if (!config.enabled) return false;

  const driverFilter = config.drivers[driverType];
  if (!driverFilter) return false;

  return driverFilter.hidden.some((pattern) => matchPattern(pattern, paramPath));
}

/**
 * Match a glob-like pattern against a parameter path.
 * Segments are split on ".":
 * - "*" matches exactly one segment
 * - "**" matches one or more segments (any depth)
 */
export function matchPattern(pattern: string, path: string): boolean {
  const patternParts = pattern.split(".");
  const pathParts = path.split(".");

  // Handle "**" — matches one or more segments
  const dsIdx = patternParts.indexOf("**");
  if (dsIdx >= 0) {
    const before = patternParts.slice(0, dsIdx);
    const after = patternParts.slice(dsIdx + 1);
    // Path must have at least before.length + 1 + after.length segments
    if (pathParts.length < before.length + 1 + after.length) return false;
    // Match prefix
    for (let i = 0; i < before.length; i++) {
      if (before[i] !== "*" && before[i] !== pathParts[i]) return false;
    }
    // Match suffix
    for (let i = 0; i < after.length; i++) {
      const pi = pathParts.length - after.length + i;
      if (after[i] !== "*" && after[i] !== pathParts[pi]) return false;
    }
    return true;
  }

  if (patternParts.length !== pathParts.length) return false;

  return patternParts.every(
    (pp, i) => pp === "*" || pp === pathParts[i],
  );
}

/**
 * Filter a list response (name: "*") — remove hidden parameters from all_parameters.
 *
 * The list response has this shape:
 * {
 *   "instruments": [
 *     {
 *       "name": "dac1", "type": "MockDAC",
 *       "all_parameters": ["ch01.voltage", "ch01.dac_output", ...],
 *       ...
 *     }
 *   ]
 * }
 */
export function filterInstrumentList(
  result: unknown,
  config: ParamFilterConfig,
): unknown {
  if (!config.enabled) return result;
  if (!result || typeof result !== "object") return result;

  // Handle MCP text content wrapper
  const res = result as Record<string, unknown>;
  if (Array.isArray(res.content)) {
    const content = res.content as Array<Record<string, unknown>>;
    const filtered = content.map((item) => {
      if (item.type === "text" && typeof item.text === "string") {
        try {
          const parsed = JSON.parse(item.text);
          const filteredParsed = filterInstrumentListInner(parsed, config);
          return { ...item, text: JSON.stringify(filteredParsed) };
        } catch {
          return item;
        }
      }
      return item;
    });
    return { ...res, content: filtered };
  }

  return filterInstrumentListInner(result, config);
}

function filterInstrumentListInner(
  result: unknown,
  config: ParamFilterConfig,
): unknown {
  if (!result || typeof result !== "object") return result;
  const obj = result as Record<string, unknown>;

  if (!Array.isArray(obj.instruments)) return result;

  const filteredInstruments = (obj.instruments as Array<Record<string, unknown>>).map((instr) => {
    const driverType = instr.type as string | undefined;
    if (!driverType || !config.drivers[driverType]) return instr;

    const out = { ...instr };

    // Filter all_parameters array
    if (Array.isArray(out.all_parameters)) {
      out.all_parameters = (out.all_parameters as string[]).filter(
        (paramPath) => !isParameterHidden(driverType, paramPath, config),
      );
    }

    // Filter channel_parameters: { ch01: ["voltage", "dac_output", ...] }
    if (out.channel_parameters && typeof out.channel_parameters === "object") {
      const cp = out.channel_parameters as Record<string, unknown>;
      const filtered: Record<string, unknown> = {};
      for (const [chName, params] of Object.entries(cp)) {
        if (Array.isArray(params)) {
          filtered[chName] = (params as string[]).filter(
            (paramName) => !isParameterHidden(driverType, `${chName}.${paramName}`, config),
          );
        } else {
          filtered[chName] = params;
        }
      }
      out.channel_parameters = filtered;
    }

    return out;
  });

  return { ...obj, instruments: filteredInstruments };
}

/**
 * Filter a detail response (single instrument) — remove hidden parameters from submodules.
 *
 * The detail response has this shape:
 * {
 *   "__class__": "qcodes.instrument_drivers.mock_instruments.MockDAC",
 *   "submodules": {
 *     "ch01": { "parameters": { "voltage": {...}, "dac_output": {...}, ... } },
 *     ...
 *   }
 * }
 *
 * Requires driverType to look up the filter rules.
 */
export function filterInstrumentInfo(
  result: unknown,
  config: ParamFilterConfig,
  driverType?: string,
): unknown {
  if (!config.enabled) return result;
  if (!driverType) return result;
  if (!config.drivers[driverType]) return result;
  if (!result || typeof result !== "object") return result;

  // Handle MCP text content wrapper
  const res = result as Record<string, unknown>;
  if (Array.isArray(res.content)) {
    const content = res.content as Array<Record<string, unknown>>;
    const filtered = content.map((item) => {
      if (item.type === "text" && typeof item.text === "string") {
        try {
          const parsed = JSON.parse(item.text);
          const filteredParsed = filterInstrumentInfoInner(parsed, config, driverType);
          return { ...item, text: JSON.stringify(filteredParsed) };
        } catch {
          return item;
        }
      }
      return item;
    });
    return { ...res, content: filtered };
  }

  return filterInstrumentInfoInner(result, config, driverType);
}

function filterInstrumentInfoInner(
  result: unknown,
  config: ParamFilterConfig,
  driverType: string,
): unknown {
  if (!result || typeof result !== "object") return result;
  const obj = result as Record<string, unknown>;
  const out = { ...obj };

  // Filter top-level parameters
  if (out.parameters) {
    if (Array.isArray(out.parameters)) {
      // Flat array format: ["ch01.voltage", "ch01.dac_output", ...]
      out.parameters = (out.parameters as string[]).filter(
        (paramPath) => !isParameterHidden(driverType, paramPath, config),
      );
    } else if (typeof out.parameters === "object") {
      // Object map format: { voltage: {...}, dac_output: {...} }
      out.parameters = filterParamMap(
        out.parameters as Record<string, unknown>,
        driverType,
        null,
        config,
      );
    }
  }

  // Update parameter_summary to reflect filtered count
  if (out.parameter_summary && typeof out.parameter_summary === "object") {
    const summary = { ...(out.parameter_summary as Record<string, unknown>) };
    if (Array.isArray(out.parameters)) {
      summary.total_count = (out.parameters as unknown[]).length;
    }
    out.parameter_summary = summary;
  }

  // Filter submodule parameters
  if (out.submodules && typeof out.submodules === "object") {
    const subs = out.submodules as Record<string, unknown>;
    const filteredSubs: Record<string, unknown> = {};
    for (const [subName, subValue] of Object.entries(subs)) {
      if (subValue && typeof subValue === "object") {
        const sub = { ...(subValue as Record<string, unknown>) };
        if (sub.parameters && typeof sub.parameters === "object") {
          sub.parameters = filterParamMap(
            sub.parameters as Record<string, unknown>,
            driverType,
            subName,
            config,
          );
        }
        filteredSubs[subName] = sub;
      } else {
        filteredSubs[subName] = subValue;
      }
    }
    out.submodules = filteredSubs;
  }

  return out;
}

/**
 * Filter a parameter map, removing entries that match hidden patterns.
 */
function filterParamMap(
  params: Record<string, unknown>,
  driverType: string,
  submoduleName: string | null,
  config: ParamFilterConfig,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [paramName, paramValue] of Object.entries(params)) {
    const path = submoduleName ? `${submoduleName}.${paramName}` : paramName;
    if (!isParameterHidden(driverType, path, config)) {
      filtered[paramName] = paramValue;
    }
  }
  return filtered;
}
