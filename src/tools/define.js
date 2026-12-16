/**
 * Single barrel for the tool-definition factory (v0.7.4, design §6.1 / S-1).
 *
 * Every tool module imports `defineTool` from HERE instead of straight from
 * "@deepseek-ai/dsh-tools". The host build bundles with esbuild splitting and
 * keeps @deepseek-ai/* external: with eight modules importing the same symbol,
 * each module keeps its own external import and esbuild renames the duplicates
 * (defineTool2, defineTool3, …). skillmcp's ownership scan matches the bare
 * `defineTool({` literal, so every renamed call site lost its tool name and 40
 * of fleet's 51 tools fell into the "built-in" group. One barrel → one external
 * import → every call site stays a bare `defineTool({` in the artifact.
 */
export { defineTool } from "@deepseek-ai/dsh-tools";
