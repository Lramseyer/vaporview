import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';

export default [
	{
		ignores: [
			'node_modules/**',
			'client/node_modules/**',
			'client/out/**',
			'server/node_modules/**',
			'server/out/**',
			'bin/**',
		],
	},
	{
		files: ['**/*.ts'],
		...js.configs.recommended,
	},
	...tsPlugin.configs['flat/recommended'],
	{
		files: ['**/*.ts'],
		rules: {
			'semi': [2, 'always'],
			'@typescript-eslint/no-unused-vars': 0,
			'@typescript-eslint/no-explicit-any': 'error',
			'@typescript-eslint/explicit-module-boundary-types': 0,
			'@typescript-eslint/no-non-null-assertion': 0,
			'@typescript-eslint/no-namespace': 'off',
			// New in eslint:recommended as of ESLint 10; disabled to keep the
			// v8 -> v10 migration behavior-neutral. Re-enable once existing
			// dead initializers are cleaned up.
			'no-useless-assignment': 'off',
		},
	},
];
