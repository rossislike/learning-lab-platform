import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";

export default [
  {
    ignores: [
      "dist",
      "build",
      "control-plane/adapters/events/appsyncChannelHandler.js",
      "scenarios/**/workspace/**",
      "scenarios/**/solution/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: "latest",
        ecmaFeatures: { jsx: true },
        sourceType: "module",
      },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": [
        "warn",
        { allowConstantExport: true },
      ],
    },
  },
  {
    files: ["control-plane/**/*.ts"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.node,
    },
  },
  {
    files: [
      "control-plane/**/*.test.mjs",
      "scripts/**/*.mjs",
      "runner/**/*.mjs",
      "scenarios/**/*.mjs",
      "src/**/*.test.mjs",
      "infra/**/*.mjs",
      "*.config.js",
    ],
    languageOptions: {
      globals: globals.node,
    },
  },
];
