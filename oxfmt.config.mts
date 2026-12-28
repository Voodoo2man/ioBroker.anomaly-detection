import config from "@iobroker/ox-config/oxfmt.config.mjs";

export default {
	...config,
	useTabs: true,
	singleQuote: false,
	ignorePatterns: [
		...config.ignorePatterns,
		".dev-server/",
		".vscode/",
		"admin/custom/",
		"src-admin/vite.config.ts",
		"src-admin/test/",
		"*.test.js",
		"test/**/*.js",
		"build/",
		"dist/",
		"admin/words.js",
		"admin/admin.d.ts",
		"admin/blockly.js",
		"**/adapter-config.d.ts",
		"widgets/**/*.js",
	],
};
