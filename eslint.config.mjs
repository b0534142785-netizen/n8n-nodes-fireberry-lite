import { configWithoutCloudSupport } from '@n8n/node-cli/eslint';

// הנוד כתוב בעברית (כלל של בעל הפרויקט).
// הכללים האלה דורשים ניסוח מסוים באנגלית, ולכן הם כבויים.
export default [
	...configWithoutCloudSupport,
	{
		rules: {
			'n8n-nodes-base/node-param-display-name-wrong-for-dynamic-options': 'off',
			'n8n-nodes-base/node-param-description-wrong-for-dynamic-options': 'off',
			'n8n-nodes-base/node-param-description-wrong-for-dynamic-multi-options': 'off',
			'n8n-nodes-base/node-param-option-name-wrong-for-upsert': 'off',
			'n8n-nodes-base/node-param-description-wrong-for-upsert': 'off',
			'@n8n/community-nodes/operation-standard-action': 'off',
		},
	},
];
