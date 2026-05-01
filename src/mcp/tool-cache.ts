/**
 * Tool metadata cache for MCP servers.
 * Caches tool info to disk for offline search and instant startup.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import type { MCPToolInfo, MCPResource } from "./types.js";

interface CacheData {
  version: 1;
  timestamp: string;
  serverUrl: string;
  tools: MCPToolInfo[];
  resources?: MCPResource[];
}

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

export class ToolMetadataCache {
  private data: CacheData | null = null;

  constructor(
    private cachePath: string,
    private serverUrl: string = "",
  ) {
    this.load();
  }

  /**
   * Save tool and resource metadata to cache file.
   */
  save(tools: MCPToolInfo[], resources: MCPResource[] = []): void {
    this.data = {
      version: 1,
      timestamp: new Date().toISOString(),
      serverUrl: this.serverUrl,
      tools,
      resources,
    };
    const dir = dirname(this.cachePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(this.cachePath, JSON.stringify(this.data, null, 2), "utf-8");
  }

  /**
   * Load cache from disk. Returns tools or null if no cache.
   */
  load(): MCPToolInfo[] | null {
    if (!existsSync(this.cachePath)) {
      this.data = null;
      return null;
    }
    try {
      const raw = readFileSync(this.cachePath, "utf-8");
      this.data = JSON.parse(raw) as CacheData;
      return this.data.tools;
    } catch {
      this.data = null;
      return null;
    }
  }

  /**
   * Search cached tools by keyword. Fuzzy matches on name and description.
   */
  search(query: string): MCPToolInfo[] {
    if (!this.data) return [];
    const terms = query.toLowerCase().split(/[\s_-]+/).filter(Boolean);
    return this.data.tools.filter((tool) => {
      const text = `${tool.name} ${tool.description || ""}`.toLowerCase();
      return terms.every((term) => text.includes(term));
    });
  }

  /**
   * Get all cached tools.
   */
  getTools(): MCPToolInfo[] {
    return this.data?.tools || [];
  }

  /**
   * Get all cached resources. Returns [] when the cache predates resource support.
   */
  getResources(): MCPResource[] {
    return this.data?.resources || [];
  }

  /**
   * Search cached resources by URI / name / description. All terms must match.
   */
  searchResources(query: string): MCPResource[] {
    if (!this.data) return [];
    const resources = this.data.resources || [];
    const terms = query.toLowerCase().split(/[\s_-]+/).filter(Boolean);
    return resources.filter((r) => {
      const text = `${r.uri} ${r.name} ${r.description || ""}`.toLowerCase();
      return terms.every((term) => text.includes(term));
    });
  }

  /**
   * Check if cache is stale.
   */
  isStale(maxAgeMs: number = DEFAULT_MAX_AGE_MS): boolean {
    if (!this.data) return true;
    const age = Date.now() - new Date(this.data.timestamp).getTime();
    return age > maxAgeMs;
  }

  /**
   * Whether any cached data exists.
   */
  hasCache(): boolean {
    return this.data !== null && this.data.tools.length > 0;
  }
}
