/**
 * instrMCP exploration bar with tabbed interface.
 * Tab 1 (Tools): Navigable tool list with Enter for detail.
 * Tab 2 (Params): Parameter visibility configuration (driver-type based).
 * Ctrl+P toggles open/close, Tab switches tabs.
 */

import React, { useState, useEffect, useCallback } from "react";
import { Box, Text, useInput } from "ink";
import chalk from "chalk";
import type { InstrMCPAdapter, ToolSearchResult } from "../../mcp/instrmcp-adapter.js";
import type { ParamFilterConfig } from "../../mcp/param-filter.js";
import { matchPattern } from "../../mcp/param-filter.js";
import type { ToolAnnotations } from "../../mcp/types.js";

interface InstrMCPBarProps {
  active: boolean;
  adapter: InstrMCPAdapter | null;
  onExit: () => void;
  /** If set, open directly to this tab */
  initialTab?: "tools" | "params";
  focused?: boolean;
}

type Tab = "tools" | "params";
type ParamPage = "instruments" | "parameters" | "pattern";

interface ToolEntry {
  name: string;
  description: string;
  annotations?: ToolAnnotations;
  disabled?: boolean;
}

interface ParamEntry {
  path: string;
  hidden: boolean;
}

interface InstrumentEntry {
  name: string;
  driverType: string;
  totalParams: number;
  visibleParams: number;
  configured: boolean;
}

export function InstrMCPBar({ active, adapter, onExit, initialTab, focused }: InstrMCPBarProps) {
  const [tab, setTab] = useState<Tab>(initialTab || "tools");

  // --- Tools tab state ---
  const [tools, setTools] = useState<ToolEntry[]>([]);
  const [toolIndex, setToolIndex] = useState(0);
  const [detailTool, setDetailTool] = useState<string | null>(null);
  const [detailText, setDetailText] = useState<string>("");

  // --- Params tab state ---
  const [paramPage, setParamPage] = useState<ParamPage>("instruments");
  const [instruments, setInstruments] = useState<InstrumentEntry[]>([]);
  const [instrIndex, setInstrIndex] = useState(0);
  const [selectedInstrument, setSelectedInstrument] = useState<string>("");
  const [selectedDriverType, setSelectedDriverType] = useState<string>("");
  const [params, setParams] = useState<ParamEntry[]>([]);
  const [paramIndex, setParamIndex] = useState(0);
  const [filterConfig, setFilterConfig] = useState<ParamFilterConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [patternInput, setPatternInput] = useState("");

  // Refresh when entering panel
  useEffect(() => {
    if (!active || !adapter) return;
    setTab(initialTab || "tools");

    // Load tools (searchAll includes disabled tools for TUI display)
    const searchResults = adapter.searchAll("");
    const annotations = adapter.getAnnotations();
    const entries: ToolEntry[] = searchResults.map((t) => ({
      name: t.name,
      description: t.description,
      annotations: annotations.get(t.name),
      disabled: adapter.isToolDisabled(t.name),
    }));
    setTools(entries);
    setToolIndex(0);
    setDetailTool(null);
    setDetailText("");

    // Load param filter
    const config = adapter.getParamFilter();
    setFilterConfig(config);
    setParamPage("instruments");
    setInstrIndex(0);
    setDirty(false);
  }, [active, adapter, initialTab]);

  // Discover instruments when switching to params tab
  useEffect(() => {
    if (!active || !adapter || tab !== "params") return;
    discoverInstruments(adapter);
  }, [active, adapter, tab]);

  const discoverInstruments = useCallback(
    async (adp: InstrMCPAdapter) => {
      setLoading(true);
      try {
        // Use callUnfiltered so TUI sees accurate total param counts
        const result = (await adp.callUnfiltered("qcodes_instrument_info", { name: "*" })) as unknown;
        const config = adp.getParamFilter();
        const entries = parseInstrumentList(result, config);
        setInstruments(entries);
      } catch {
        setInstruments([]);
      }
      setLoading(false);
    },
    [],
  );

  const loadInstrumentParams = useCallback(
    async (adp: InstrMCPAdapter, instrName: string) => {
      setLoading(true);
      try {
        // Use callUnfiltered so TUI shows ALL params (including hidden ones for toggling)
        const result = (await adp.callUnfiltered("qcodes_instrument_info", { name: instrName })) as unknown;
        const config = adp.getParamFilter();
        const driverType = adp.getDriverType(instrName) || "";
        const entries = parseParameterList(result, driverType, config);
        setParams(entries);
        setParamIndex(0);
      } catch {
        setParams([]);
      }
      setLoading(false);
    },
    [],
  );

  const saveConfig = useCallback(() => {
    if (!adapter || !filterConfig) return;
    adapter.setParamFilter(filterConfig);
    setDirty(false);
  }, [adapter, filterConfig]);

  const toggleParam = useCallback(
    (paramPath: string) => {
      if (!filterConfig || !selectedDriverType) return;
      const config = { ...filterConfig };
      if (!config.drivers[selectedDriverType]) {
        config.drivers[selectedDriverType] = { hidden: [] };
      }
      const driverFilter = config.drivers[selectedDriverType];
      const idx = driverFilter.hidden.indexOf(paramPath);
      if (idx >= 0) {
        driverFilter.hidden = driverFilter.hidden.filter((p) => p !== paramPath);
      } else {
        driverFilter.hidden.push(paramPath);
      }
      setFilterConfig(config);
      setDirty(true);
      setParams((prev) =>
        prev.map((p) => p.path === paramPath ? { ...p, hidden: idx < 0 } : p),
      );
    },
    [filterConfig, selectedDriverType],
  );

  const toggleAllParams = useCallback(() => {
    if (!filterConfig || !selectedDriverType) return;
    const allHidden = params.every((p) => p.hidden);
    const config = { ...filterConfig };
    if (!config.drivers[selectedDriverType]) {
      config.drivers[selectedDriverType] = { hidden: [] };
    }
    if (allHidden) {
      config.drivers[selectedDriverType].hidden = [];
    } else {
      config.drivers[selectedDriverType].hidden = params.map((p) => p.path);
    }
    setFilterConfig(config);
    setDirty(true);
    setParams((prev) => prev.map((p) => ({ ...p, hidden: !allHidden })));
  }, [filterConfig, selectedDriverType, params]);

  const applyPattern = useCallback(
    (pattern: string) => {
      if (!filterConfig || !selectedDriverType || !pattern) return;
      const config = { ...filterConfig };
      if (!config.drivers[selectedDriverType]) {
        config.drivers[selectedDriverType] = { hidden: [] };
      }
      const driverFilter = config.drivers[selectedDriverType];
      const idx = driverFilter.hidden.indexOf(pattern);
      if (idx >= 0) {
        driverFilter.hidden = driverFilter.hidden.filter((p) => p !== pattern);
      } else {
        driverFilter.hidden.push(pattern);
      }
      setFilterConfig(config);
      setDirty(true);
      setParams((prev) =>
        prev.map((p) => ({
          ...p,
          hidden: driverFilter.hidden.some((h) => matchPattern(h, p.path)),
        })),
      );
    },
    [filterConfig, selectedDriverType],
  );

  useInput(
    (input, key) => {
      // --- Pattern input mode (params tab) ---
      if (tab === "params" && paramPage === "pattern") {
        if (key.escape) { setParamPage("parameters"); return; }
        if (key.return) { applyPattern(patternInput); setParamPage("parameters"); return; }
        if (key.backspace || key.delete) { setPatternInput((prev) => prev.slice(0, -1)); return; }
        if (input && !key.ctrl && !key.meta) { setPatternInput((prev) => prev + input); return; }
        return;
      }

      // --- Tab switching: right/left arrow at top level ---
      if (key.rightArrow && tab === "tools" && !detailTool) {
        setTab("params");
        return;
      }
      if (key.leftArrow && tab === "params" && paramPage === "instruments") {
        setTab("tools");
        return;
      }

      // --- Close panel ---
      if (key.escape || (key.ctrl && input === "i") || (key.tab && !key.shift)) {
        if (tab === "tools" && detailTool) {
          setDetailTool(null);
          setDetailText("");
          return;
        }
        if (tab === "params" && paramPage === "parameters") {
          setParamPage("instruments");
          return;
        }
        onExit();
        return;
      }

      // --- Tools tab ---
      if (tab === "tools") {
        if (detailTool) {
          // Space toggles disabled state in detail view
          if (input === " " && adapter) {
            const nowDisabled = adapter.toggleTool(detailTool);
            setTools((prev) =>
              prev.map((t) => t.name === detailTool ? { ...t, disabled: nowDisabled } : t),
            );
          }
          return;
        }
        if (key.upArrow) { setToolIndex((prev) => (prev - 1 + tools.length) % tools.length); return; }
        if (key.downArrow) { setToolIndex((prev) => (prev + 1) % tools.length); return; }
        if (key.return && tools.length > 0 && adapter) {
          const toolName = tools[toolIndex].name;
          setDetailTool(toolName);
          adapter.describe(toolName).then((desc) => {
            if (desc) {
              setDetailText(`${desc.description}\n\n${JSON.stringify(desc.inputSchema, null, 2)}`);
            } else {
              setDetailText("No schema available.");
            }
          });
          return;
        }
        return;
      }

      // --- Params tab ---
      if (tab === "params") {
        if (input === "s" && !key.ctrl && dirty) { saveConfig(); return; }

        if (paramPage === "instruments") {
          if (key.upArrow) { setInstrIndex((prev) => (prev - 1 + instruments.length) % instruments.length); return; }
          if (key.downArrow) { setInstrIndex((prev) => (prev + 1) % instruments.length); return; }
          if (key.return && instruments.length > 0 && adapter) {
            const instr = instruments[instrIndex];
            setSelectedInstrument(instr.name);
            setSelectedDriverType(instr.driverType);
            setParamPage("parameters");
            loadInstrumentParams(adapter, instr.name);
            return;
          }
          return;
        }

        if (paramPage === "parameters") {
          if (key.upArrow) { setParamIndex((prev) => (prev - 1 + params.length) % params.length); return; }
          if (key.downArrow) { setParamIndex((prev) => (prev + 1) % params.length); return; }
          if (input === " " && params.length > 0) { toggleParam(params[paramIndex].path); return; }
          if (input === "a") { toggleAllParams(); return; }
          if (input === "p") { setPatternInput(""); setParamPage("pattern"); return; }
          return;
        }
      }
    },
    { isActive: active },
  );

  if (!adapter) {
    if (!active) return null;
    return (
      <Box borderStyle="single" borderColor="gray" paddingLeft={1} paddingRight={1}>
        <Text dimColor>instrMCP not configured</Text>
      </Box>
    );
  }

  // Collapsed state
  if (!active) {
    const connected = adapter.isConnected();
    const dot = connected ? chalk.green("\u25CF") : chalk.red("\u25CF");
    return (
      <Box>
        <Box width={2} flexShrink={0}>
          <Text>{focused ? chalk.cyan.bold("> ") : dot}</Text>
        </Box>
        <Box flexGrow={1}>
          <Text dimColor={!focused} bold={focused}>instrMCP  {chalk.dim("ctrl+p")}</Text>
        </Box>
      </Box>
    );
  }

  const status = adapter.status();
  const dot = status.connected ? chalk.green("\u25CF") : chalk.red("\u25CF");

  // Tab header
  const tabHeader = (
    <Text>
      {dot}{" "}
      {tab === "tools"
        ? chalk.cyan.bold.underline("Tools")
        : chalk.dim("Tools")}
      {"  "}
      {tab === "params"
        ? chalk.cyan.bold.underline("Params")
        : chalk.dim("Params")}
      {"  "}
      <Text dimColor>{`${status.toolCount} tools | ${status.serverUrl || "N/A"}`}</Text>
      {dirty ? chalk.yellow(" [unsaved]") : ""}
    </Text>
  );

  // --- Tools tab: detail view ---
  if (tab === "tools" && detailTool) {
    const toolEntry = tools.find((t) => t.name === detailTool);
    const isDisabled = toolEntry?.disabled ?? false;
    const badge = isDisabled
      ? chalk.red("[DISABLED]")
      : chalk.green("[ENABLED]");
    return (
      <Box borderStyle="single" borderColor="cyan" flexDirection="column" paddingLeft={1} paddingRight={1}>
        {tabHeader}
        <Text>
          {chalk.cyan.bold(detailTool)}
          {" "}{badge}
        </Text>
        <Text dimColor>{"space toggle  esc back"}</Text>
        <Text>{detailText || "Loading..."}</Text>
      </Box>
    );
  }

  // --- Tools tab: list ---
  if (tab === "tools") {
    const maxVisible = 12;
    const startIdx = Math.max(0, toolIndex - maxVisible + 1);
    const visibleTools = tools.slice(startIdx, startIdx + maxVisible);
    return (
      <Box borderStyle="single" borderColor="cyan" flexDirection="column" paddingLeft={1} paddingRight={1}>
        {tabHeader}
        <Text dimColor>{"\u2191\u2193 navigate  \u23CE describe  \u2192 params  esc close"}</Text>
        {visibleTools.map((tool, i) => {
          const realIndex = startIdx + i;
          const isSelected = realIndex === toolIndex;
          let markers = "";
          if (tool.annotations?.readOnlyHint) markers += "\u{1F512}";
          if (tool.annotations?.destructiveHint) markers += "\u26A0\uFE0F";
          const disabledBadge = tool.disabled ? chalk.red(" [disabled]") : "";
          return (
            <Box key={tool.name}>
              <Text>
                {isSelected ? chalk.cyan.bold("> ") : "  "}
                {tool.disabled
                  ? (isSelected ? chalk.dim.bold(tool.name) : chalk.dim(tool.name))
                  : (isSelected ? chalk.cyan.bold(tool.name) : chalk.cyan(tool.name))}
                {markers ? " " + markers : ""}
                {disabledBadge}
              </Text>
            </Box>
          );
        })}
        {tools.length === 0 && <Text dimColor>No tools discovered.</Text>}
      </Box>
    );
  }

  // --- Params tab: pattern input ---
  if (paramPage === "pattern") {
    return (
      <Box borderStyle="single" borderColor="yellow" flexDirection="column" paddingLeft={1} paddingRight={1}>
        {tabHeader}
        <Text>{chalk.yellow.bold("Enter pattern")} <Text dimColor>(e.g., *.voltage, ch01.*)</Text></Text>
        <Text>{">"} {patternInput}<Text color="yellow">|</Text></Text>
        <Text dimColor>enter apply  esc cancel</Text>
      </Box>
    );
  }

  // --- Params tab: loading ---
  if (loading) {
    return (
      <Box borderStyle="single" borderColor="cyan" flexDirection="column" paddingLeft={1} paddingRight={1}>
        {tabHeader}
        <Text color="yellow">Loading instrument data...</Text>
      </Box>
    );
  }

  // --- Params tab: instrument list ---
  if (paramPage === "instruments") {
    const maxVisible = 15;
    const startIdx = Math.max(0, instrIndex - maxVisible + 1);
    const visibleInstruments = instruments.slice(startIdx, startIdx + maxVisible);
    return (
      <Box borderStyle="single" borderColor="cyan" flexDirection="column" paddingLeft={1} paddingRight={1}>
        {tabHeader}
        <Text dimColor>{"\u2191\u2193 navigate  \u23CE configure  \u2190 tools  s save  esc close"}</Text>
        {visibleInstruments.map((instr, i) => {
          const realIndex = startIdx + i;
          const isSelected = realIndex === instrIndex;
          const prefix = isSelected ? chalk.cyan.bold("> ") : "  ";
          const label = `${instr.name} (${instr.driverType})`;
          const name = isSelected ? chalk.cyan.bold(label.padEnd(30)) : chalk.cyan(label.padEnd(30));
          const stats = `${instr.visibleParams}/${instr.totalParams} visible`;
          const badge = instr.configured ? chalk.yellow(" [configured]") : "";
          return (
            <Box key={instr.name}>
              <Text>{prefix}{name}<Text dimColor>{stats}</Text>{badge}</Text>
            </Box>
          );
        })}
        {instruments.length === 0 && <Text dimColor>No instruments found. (Is instrMCP connected?)</Text>}
      </Box>
    );
  }

  // --- Params tab: parameter list ---
  const maxVisible = 20;
  const startIdx = Math.max(0, paramIndex - maxVisible + 1);
  const visibleParams = params.slice(startIdx, startIdx + maxVisible);
  return (
    <Box borderStyle="single" borderColor="cyan" flexDirection="column" paddingLeft={1} paddingRight={1}>
      {tabHeader}
      <Text>
        {chalk.cyan.bold(selectedInstrument)}
        {selectedDriverType ? chalk.dim(` (${selectedDriverType})`) : ""}
        {" — Parameters"}
      </Text>
      <Text dimColor>{"\u2191\u2193 navigate  space toggle  a toggle all  p pattern  s save  esc back"}</Text>
      {visibleParams.map((param, i) => {
        const realIndex = startIdx + i;
        const isSelected = realIndex === paramIndex;
        const prefix = isSelected ? chalk.cyan.bold("> ") : "  ";
        const checkbox = param.hidden ? "[ ]" : "[x]";
        const nameStr = isSelected ? chalk.cyan.bold(param.path) : param.path;
        const hiddenLabel = param.hidden ? chalk.dim(" (hidden)") : "";
        return (
          <Box key={param.path}>
            <Text>{prefix}{checkbox} {nameStr}{hiddenLabel}</Text>
          </Box>
        );
      })}
      {params.length === 0 && <Text dimColor>No parameters found.</Text>}
    </Box>
  );
}

// --- Helper functions for parsing instrMCP responses ---

function parseInstrumentList(result: unknown, config: ParamFilterConfig): InstrumentEntry[] {
  const data = unwrapMCPResult(result);
  if (!data || typeof data !== "object") return [];

  const obj = data as Record<string, unknown>;

  // Handle real format: { instruments: [{ name, type, all_parameters, ... }] }
  if (obj.instruments && Array.isArray(obj.instruments)) {
    return (obj.instruments as Array<Record<string, unknown>>).map((instr) => {
      const name = (instr.name as string) || "";
      const driverType = (instr.type as string) || "";
      const allParams = Array.isArray(instr.all_parameters) ? instr.all_parameters as string[] : [];
      const totalParams = allParams.length;
      const hiddenPatterns = config.drivers[driverType]?.hidden || [];
      const visibleParams = allParams.filter(
        (p) => !hiddenPatterns.some((h) => matchPattern(h, p)),
      ).length;
      return {
        name,
        driverType,
        totalParams,
        visibleParams,
        configured: !!config.drivers[driverType],
      };
    });
  }

  // Fallback: array of strings
  if (Array.isArray(data)) {
    return (data as string[])
      .filter((item): item is string => typeof item === "string")
      .map((name) => ({ name, driverType: "", totalParams: 0, visibleParams: 0, configured: false }));
  }

  return [];
}

function parseParameterList(result: unknown, driverType: string, config: ParamFilterConfig): ParamEntry[] {
  const data = unwrapMCPResult(result);
  if (!data || typeof data !== "object") return [];
  const obj = data as Record<string, unknown>;
  const entries: ParamEntry[] = [];
  const hiddenPatterns = config.drivers[driverType]?.hidden || [];

  if (obj.parameters) {
    if (Array.isArray(obj.parameters)) {
      // Flat array format: ["ch01.voltage", "ch01.dac_output", ...]
      for (const paramPath of obj.parameters as string[]) {
        entries.push({ path: paramPath, hidden: hiddenPatterns.some((p) => matchPattern(p, paramPath)) });
      }
    } else if (typeof obj.parameters === "object") {
      // Object map format: { voltage: {...}, dac_output: {...} }
      for (const paramName of Object.keys(obj.parameters as Record<string, unknown>)) {
        entries.push({ path: paramName, hidden: hiddenPatterns.some((p) => matchPattern(p, paramName)) });
      }
    }
  }
  if (obj.submodules && typeof obj.submodules === "object") {
    for (const [subName, subValue] of Object.entries(obj.submodules as Record<string, unknown>)) {
      if (subValue && typeof subValue === "object") {
        const sub = subValue as Record<string, unknown>;
        if (sub.parameters && typeof sub.parameters === "object") {
          for (const paramName of Object.keys(sub.parameters as Record<string, unknown>)) {
            const path = `${subName}.${paramName}`;
            entries.push({ path, hidden: hiddenPatterns.some((p) => matchPattern(p, path)) });
          }
        }
      }
    }
  }
  return entries;
}

function unwrapMCPResult(result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const obj = result as Record<string, unknown>;
  if (Array.isArray(obj.content)) {
    for (const item of obj.content as Array<Record<string, unknown>>) {
      if (item.type === "text" && typeof item.text === "string") {
        try { return JSON.parse(item.text); } catch { return item.text; }
      }
    }
  }
  return result;
}
