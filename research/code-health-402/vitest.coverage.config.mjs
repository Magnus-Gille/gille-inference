import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const repoRoot = resolve(process.cwd());
const outputDir = process.env.CODE_HEALTH_OUTPUT_DIR
  ? resolve(process.env.CODE_HEALTH_OUTPUT_DIR)
  : resolve(repoRoot, '.tmp-code-health-402');
const scope = JSON.parse(readFileSync(new URL('./coverage-scope.json', import.meta.url), 'utf8'));

export default defineConfig({
  root: repoRoot,
  test: {
    globals: true,
    include: scope.test_inventory,
    exclude: ['**/node_modules/**', '**/.claude/**', ...scope.test_exclusions],
    coverage: {
      enabled: true,
      provider: 'v8',
      reporter: ['json-summary'],
      reportsDirectory: resolve(outputDir, 'coverage'),
      include: scope.source_inventory,
      exclude: scope.source_exclusions,
    },
  },
});
