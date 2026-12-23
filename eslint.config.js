import eslint from '@eslint/js';
import typescriptEslint from 'typescript-eslint';

export default typescriptEslint.config(
  { ignores: ['dist', 'node_modules', '.dependency-cruiser.cjs'] },
  eslint.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [typescriptEslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { project: './tsconfig.json' } },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true, varsIgnorePattern: '^_' }],
      // NestJS modules are classes that carry only their decorator.
      '@typescript-eslint/no-extraneous-class': 'off',
    },
  },
  {
    files: ['public/agent/*.js'],
    languageOptions: {
      globals: {
        AudioContext: 'readonly',
        AudioWorkletNode: 'readonly',
        AudioWorkletProcessor: 'readonly',
        URL: 'readonly',
        WebSocket: 'readonly',
        currentTime: 'readonly',
        document: 'readonly',
        location: 'readonly',
        navigator: 'readonly',
        registerProcessor: 'readonly',
        setTimeout: 'readonly',
      },
    },
  },
);
