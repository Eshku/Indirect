module.exports = [
	{
		ignores: [
			'node_modules/**',
			'.git/**',
			'app/client/assets/**',
			'Concept/**',
			'Reference/**',
			'results/**',
			'exe/**',
			'git/**',
			'chrome/**',
			'dist/**',
			'build/**',
		],
	},
	{
		files: ['app/**/*.js', '*.js'],
		languageOptions: {
			sourceType: 'script',
			ecmaVersion: 'latest',
		},
	},
	{
		files: ['app/client/**/*.js'],
		languageOptions: {
			sourceType: 'module',
			ecmaVersion: 'latest',
		},
	},
]
