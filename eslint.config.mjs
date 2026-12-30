import tsParser from "@typescript-eslint/parser";
import { lazypiCommentsPlugin } from "./eslint-rules/no-comments-ratchet.mjs";

export default [
	{
		ignores: [
			"node_modules/**",
			"dist/**",
			".devenv/**",
			".direnv/**",
			".git/**",
			".pi/**",
		],
	},
	{
		files: ["extensions/**/*.ts", "tests/**/*.ts"],
		languageOptions: {
			parser: tsParser,
			ecmaVersion: "latest",
			sourceType: "module",
		},
		plugins: {
			lazypi: lazypiCommentsPlugin,
		},
		rules: {
			"lazypi/no-comments-ratchet": ["error", { ratchetFile: ".comment-ratchet.json" }],
		},
	},
	{
		files: ["tests/**/*.mjs", "scripts/**/*.mjs", "eslint-rules/**/*.mjs", "eslint.config.mjs"],
		languageOptions: {
			ecmaVersion: "latest",
			sourceType: "module",
		},
		plugins: {
			lazypi: lazypiCommentsPlugin,
		},
		rules: {
			"lazypi/no-comments-ratchet": ["error", { ratchetFile: ".comment-ratchet.json" }],
		},
	},
];
