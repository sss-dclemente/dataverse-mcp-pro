#!/usr/bin/env node
// Builds dataverse-ops-mcp-<version>.mcpb, the Claude Desktop extension.
// Run `npm run build` first (`npm run build:mcpb` does both).
//
// Staged outside the repo on purpose: the boot check then resolves dependencies
// from the bundle's own node_modules, as Claude Desktop will.

import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MCPB_CLI = "@anthropic-ai/mcpb@2.1.2";
const root = resolve(import.meta.dirname, "..");
const readJson = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const shell = process.platform === "win32"; // npm and npx are .cmd files there

const { version } = readJson("package.json");
const { tools } = await import(pathToFileURL(join(root, "dist/tools/index.js")).href);
const stage = mkdtempSync(join(tmpdir(), "mcpb-"));

try {
  for (const path of ["dist", "package.json", "package-lock.json", "README.md", "LICENSE"]) {
    cpSync(join(root, path), join(stage, path), { recursive: true });
  }
  const manifest = {
    ...readJson("mcpb/manifest.json"),
    version,
    tools: tools.map(({ name, description }) => ({ name, description })),
  };
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2));
  execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: stage,
    stdio: "inherit",
    shell,
  });

  const messages = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "build-mcpb", version: "0.0.0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  ];
  const boot = spawnSync(process.execPath, [join(stage, "dist/server.js")], {
    input: messages.map((m) => `${JSON.stringify(m)}\n`).join(""),
    encoding: "utf8",
    timeout: 30_000,
  });
  const reply = boot.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === 2);
  if (reply?.result?.tools?.length !== tools.length) {
    throw new Error(`bundled server did not list ${tools.length} tools.\n${boot.stderr}`);
  }

  const output = join(root, `dataverse-ops-mcp-${version}.mcpb`);
  execFileSync("npx", ["-y", MCPB_CLI, "pack", stage, output], { stdio: "inherit", shell });
  console.log(`\n${output}: boots and lists ${tools.length} tools.`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
