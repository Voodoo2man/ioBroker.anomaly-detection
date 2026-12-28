import { esmConfig, reactConfig } from "@iobroker/ox-config";

export default {
	...reactConfig,
	options: undefined,
	extends: [...esmConfig.extends, ...reactConfig.extends],
	ignorePatterns: ["build/", "dist/", "vite.config.ts", "test/"],
	rules: { "react/react-in-jsx-scope": "off", "jsdoc/no-blank-blocks": "off" },
};
