import config from "@iobroker/ox-config";

export default {
	...config,
	// Preserve the existing repository-specific JSDoc setting.
	rules: { "jsdoc/no-blank-blocks": "off" },
	ignorePatterns: [
		".dev-server/",
		".vscode/",
		"admin/custom/",
		"src-admin/vite.config.ts",
		"src-admin/test/",
		"*.test.js",
		"test/**/*.js",
		"*.config.mjs",
		"build/",
		"dist/",
		"admin/words.js",
		"admin/admin.d.ts",
		"admin/blockly.js",
		"**/adapter-config.d.ts",
		"widgets/**/*.js",
	],
};
