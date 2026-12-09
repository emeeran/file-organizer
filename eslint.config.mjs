// Lint (T0.3): typescript-eslint recommended, plus the process boundaries the security
// model depends on (PRD §9/§10): the renderer and preload never reach Node or the
// engines directly, and the engines never depend on UI code or on Electron.
import tseslint from "typescript-eslint";

const nodeModules = ["node:*", "fs", "path", "child_process", "os", "crypto", "electron"];

export default tseslint.config(
  { ignores: ["dist/**", "dist-ui/**", "release/**", "src-tauri/**", "node_modules/**", "tests/tauri-smoke/**"] },
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["src/renderer/**/*.ts", "src/tauri/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          { group: nodeModules, message: "The renderer is sandboxed: go through window.organizer (preload)." },
          { group: ["**/main/**", "../main/*"], message: "The renderer must not import main-process engines." },
        ],
      }],
    },
  },
  {
    files: ["src/main/**/*.ts"],
    ignores: ["src/main/main.ts"], // the only main-process file that talks to Electron
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          { group: ["electron"], message: "Engines stay Electron-free (unit-testable); only main.ts uses Electron." },
          { group: ["**/renderer/**", "**/preload/**"], message: "Engines must not import UI code." },
        ],
      }],
    },
  },
);
