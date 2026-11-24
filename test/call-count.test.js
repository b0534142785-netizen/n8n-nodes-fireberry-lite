// בדיקה: כמה קריאות הנוד שולח לפייערבערי, מול פייערבערי מדומה.
// הרצה: npm run build ואחר כך node test/call-count.test.js
const assert = require('node:assert');
const { FireberryLite } = require('../dist/nodes/FireberryLite/FireberryLite.node.js');

const node = new FireberryLite();
let calls = [];
let batchAllowedOnServer = true;
let existing = new Map(); // phone -> id
let totalRecords = 0;

function fakeFireberry(_cred, options) {
	const path = options.url.replace('https://api.fireberry.com', '');
	calls.push(`${options.method} ${path}`);
	if (path === '/metadata/records') return { success: true, data: [{ name: 'לקוח', objectType: '1' }] };
	if (path === '/metadata/records/1/fields')
		return {
			success: true,
			data: [
				{ fieldName: 'accountname', label: 'שם לקוח', systemFieldTypeId: 'a1e7ed6f-5083-477b-b44c-9943a6181359' },
				{ fieldName: 'telephone1', label: 'טלפון', systemFieldTypeId: '3f62f67a-1cee-403a-bec6-aa02a9804edb' },
				{ fieldName: 'statuscode', label: 'סטטוס', systemFieldTypeId: 'b4919f2e-2996-48e4-a03c-ba39fb64386c' },
			],
		};
	if (path.endsWith('/values')) return { success: true, data: { values: [{ name: 'פעיל', value: '1' }] } };
	if (path.includes('/batch/')) {
		if (!batchAllowedOnServer) {
			const e = new Error('Forbidden');
			e.httpCode = '403';
			throw e;
		}
		return { success: true, data: { Records: options.body.data.map((r, k) => ({ accountid: `id-${k}`, ...r })) } };
	}
	if (path === '/api/v3/query') {
		const b = options.body;
		const cond = b.filter?.[0]?.conditions?.[0];
		if (cond?.operator === 'eq-in') {
			const data = cond.value.filter((v) => existing.has(v)).map((v) => ({ _id: existing.get(v), telephone1: v }));
			return { success: true, data, isLastPage: true };
		}
		const start = (b.pageNumber - 1) * b.pageSize;
		const n = Math.max(0, Math.min(b.pageSize, totalRecords - start));
		return {
			success: true,
			data: Array.from({ length: n }, (_, k) => ({ _id: `r${start + k}` })),
			isLastPage: start + n >= totalRecords,
		};
	}
	if (options.method === 'POST' && path === '/api/record/1') return { success: true, data: { Record: { accountid: 'x', ...options.body } } };
	if (options.method === 'PUT') return { success: true, data: { Record: options.body } };
	throw new Error(`לא צפוי: ${path}`);
}

function getPath(obj, path) {
	return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function makeContext(params, items) {
	return {
		getInputData: () => items,
		getNodeParameter: (name, _i, fallback) => {
			const v = getPath(params, name);
			return v === undefined ? fallback : v;
		},
		getCurrentNodeParameter: (name) => getPath(params, name.replace('&', 'fieldsUi.field.2.')),
		getCredentials: async () => ({ apiToken: 'TEST', baseUrl: 'https://api.fireberry.com', cacheMinutes: 240, dailyGuard: 0 }),
		helpers: { httpRequestWithAuthentication: async (c, o) => fakeFireberry(c, o) },
		continueOnFail: () => false,
		getNode: () => ({ name: 'פייערבערי' }),
		addExecutionHints: () => {},
	};
}

const items = (n, fn) => Array.from({ length: n }, (_, i) => ({ json: fn(i) }));
const fieldsUi = { field: [{ field: 'accountname|text', value: 'דני' }, { field: 'telephone1|text', value: '050' }, { field: 'statuscode|picklist', picklistValue: '1' }] };

async function scenario(title, fn, expected) {
	calls = [];
	await fn();
	console.log(`${calls.length === expected ? '✓' : '✗'} ${title}: ${calls.length} קריאות`);
	assert.strictEqual(calls.length, expected, calls.join('\n'));
}

(async () => {
	const editor = makeContext({ objectType: '1', fieldsUi }, []);
	await scenario(
		'פתיחת הנוד בעורך 3 פעמים (רשימת אובייקטים, 5 רשימות שדות, רשימת בחירה)',
		async () => {
			for (let k = 0; k < 3; k++) {
				await Promise.all([
					node.methods.loadOptions.getObjects.call(editor),
					...Array.from({ length: 5 }, () => node.methods.loadOptions.getFieldOptions.call(editor)),
					node.methods.loadOptions.getPicklistOptions.call(editor),
				]);
			}
		},
		3,
	);

	const create100 = makeContext({ operation: 'create', objectType: '1', dataMode: 'manual', fieldsUi }, items(100, () => ({})));
	await scenario('יצירת 100 רשומות', () => node.execute.call(create100), 5);

	await scenario('יצירת 100 רשומות במצב JSON', () =>
		node.execute.call(makeContext({ operation: 'create', objectType: '1', dataMode: 'json' }, items(100, (i) => ({ accountname: `לקוח ${i}` })))), 5);

	existing = new Map(Array.from({ length: 40 }, (_, i) => [`05${i}`, `id-${i}`]));
	const upsert = makeContext(
		{ operation: 'upsert', objectType: '1', dataMode: 'json', matchField: 'telephone1|text' },
		items(100, (i) => ({ telephone1: `05${i}`, accountname: `לקוח ${i}` })),
	);
	await scenario('יצירה או עדכון של 100 (40 קיימים)', async () => {
		const [out] = await node.execute.call(upsert);
		assert.strictEqual(out.filter((o) => o.json._action === 'updated').length, 40);
		assert.strictEqual(out.filter((o) => o.json._action === 'created').length, 60);
	}, 1 + 3 + 2);

	totalRecords = 1200;
	await scenario('חיפוש של כל 1,200 הרשומות', async () => {
		const [out] = await node.execute.call(makeContext({ operation: 'search', objectType: '1', returnAll: true, returnFields: ['accountname|text'] }, items(1, () => ({}))));
		assert.strictEqual(out.length, 1200);
	}, 3);

	batchAllowedOnServer = false;
	await scenario('יצירת 30 כשהחשבון לא מאפשר שליחה ביחד (נבדק פעם אחת)', () =>
		node.execute.call(makeContext({ operation: 'create', objectType: '1', dataMode: 'json' }, items(30, (i) => ({ accountname: `${i}` })))), 1 + 30);
	await scenario('אחר כך, עוד 30: בלי לנסות שוב', () =>
		node.execute.call(makeContext({ operation: 'create', objectType: '1', dataMode: 'json' }, items(30, (i) => ({ accountname: `${i}` })))), 30);

	console.log('\nכל הבדיקות עברו');
})().catch((e) => {
	console.error(e.message);
	process.exit(1);
});
