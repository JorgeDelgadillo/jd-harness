import type { Tool } from "../types";
import { editFileTool, readFileTool, writeFileTool } from "./files";
import { bashTool } from "./shell";
import { globTool, grepTool } from "./search";
import { webFetchTool } from "./web";

export { readFileTool, writeFileTool, editFileTool, bashTool, grepTool, globTool, webFetchTool };

/**
 * The deliberate Phase 1 set. Anything beyond this belongs in an MCP
 * server, not the core — resist adding tools here.
 */
export function createNativeTools(): Map<string, Tool> {
  const tools: Tool[] = [
    readFileTool,
    writeFileTool,
    editFileTool,
    bashTool,
    grepTool,
    globTool,
    webFetchTool,
  ];
  return new Map(tools.map((tool) => [tool.name, tool]));
}
