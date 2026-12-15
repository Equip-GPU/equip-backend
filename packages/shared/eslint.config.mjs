// ESLint flat config for the shared package (framework-free TypeScript).
import tseslint from 'typescript-eslint';

export default tseslint.config(
  ...tseslint.configs.recommended,
  { rules: { '@typescript-eslint/no-explicit-any': 'error' } },
  { ignores: ['coverage/**'] },
);
