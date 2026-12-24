// Only used by CI to catch names used without being defined or imported.
import globals from "globals";

export default [
  {
    files: ["crates/tsukimi-app/ui/**/*.js"],
    languageOptions: { ecmaVersion: 2024, sourceType: "module", globals: { ...globals.browser } },
    rules: { "no-undef": "error" },
  },
];
