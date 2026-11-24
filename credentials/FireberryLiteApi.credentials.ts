import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class FireberryLiteApi implements ICredentialType {
	name = 'fireberryLiteApi';

	displayName = 'פייערבערי (חסכוני) API';

	icon = 'file:../nodes/FireberryLite/fireberry.svg' as const;

	documentationUrl = 'https://developers.fireberry.com/docs/getting-started';

	properties: INodeProperties[] = [
		{
			displayName: 'מפתח גישה (Token)',
			name: 'apiToken',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description:
				'המפתח של החשבון בפייערבערי. נמצא בהגדרות ← אינטגרציות ← API ← המפתח שלי (My Token).',
		},
		{
			displayName: 'כתובת השרת',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.fireberry.com',
			description: 'לא לשנות, אלא אם פייערבערי ביקשו',
		},
		{
			displayName: 'כמה דקות לזכור את רשימת השדות',
			name: 'cacheMinutes',
			type: 'number',
			typeOptions: { minValue: 0 },
			default: 240,
			description:
				'הנוד שומר בזיכרון את רשימות השדות והבחירות, כדי לא לשאול את פייערבערי שוב ושוב. 0 = לא לשמור.',
		},
		{
			displayName: 'עצירה אחרי מספר קריאות ביום',
			name: 'dailyGuard',
			type: 'number',
			typeOptions: { minValue: 0 },
			default: 0,
			description:
				'שמירה על המכסה היומית. בחשבון חינמי מותרות 500 קריאות ביום. למשל 450 = הנוד יעצור לפני שהמכסה נגמרת. 0 = בלי עצירה. נספרות רק הקריאות של הנוד הזה.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				tokenid: '={{$credentials.apiToken}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl}}',
			url: '/metadata/records',
			method: 'GET',
		},
	};
}
