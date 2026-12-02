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
				{ fieldName: 'accountid', label: 'לקוח', systemFieldTypeId: 'a8fcdf65-91bc-46fd-82f6-1234758345a1', systemName: 'Account' },
				{ fieldName: 'createdon', label: 'נוצר בתאריך', systemFieldTypeId: 'ce972d02-5013-46d4-9d1d-f09df1ac346a', systemName: 'Account' },
				{ fieldName: 'pcftotal', label: 'סכום מחושב', systemFieldTypeId: '11111111-2222-3333-4444-555555555555', systemName: 'Account' },
				{ fieldName: 'description', label: 'תיאור', systemFieldTypeId: 'ed2ad39d-32fc-4585-8f5b-2e93463f050a', systemName: 'Account' },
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
	if (path === '/api/record/note') return { success: true, data: { Record: { noteid: 'n1', ...options.body } } };
	if (path.endsWith('/files')) {
		if (!(options.body instanceof FormData) || !options.body.get('file')) throw new Error('הקובץ לא נשלח כטופס');
		return { success: true };
	}
	if (options.method === 'POST' && /^\/api\/record\/\d+$/.test(path)) return { success: true, data: { Record: { accountid: 'x', ...options.body } } };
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

function withBinary(ctx) {
	ctx.helpers.assertBinaryData = () => ({ fileName: 'a.pdf', mimeType: 'application/pdf' });
	ctx.helpers.getBinaryDataBuffer = async () => Buffer.from('PDF');
	return ctx;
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

	await scenario('רשימות השדות: לכתיבה מוסתרים מזהה, תאריך יצירה ושדה מחושב', async () => {
		const ctx = makeContext({ objectType: '1', fieldsUi }, []);
		const all = (await node.methods.loadOptions.getFieldOptions.call(ctx)).map((o) => o.value);
		const writable = (await node.methods.loadOptions.getWritableFieldOptions.call(ctx)).map((o) => o.value);
		assert.ok(all.includes('accountid|lookup') && all.includes('pcftotal|computed') && all.includes('createdon|datetime'));
		assert.ok(!writable.some((v) => /^(accountid|createdon|pcftotal)\|/.test(v)), writable.join());
		assert.ok(writable.includes('description|html'));
	}, 0);

	await scenario('מצב JSON: שדות שפייערבערי ממלאים לבד לא נשלחים', async () => {
		const [out] = await node.execute.call(makeContext({ operation: 'create', objectType: '1', dataMode: 'json' }, [
			{ json: { _id: 'x', accountname: 'דני', createdon: '2026-01-01', ownerid: '3b6b3b37-41fa-413e-bb42-f802128cc092', owneridname: 'משה', statuscode: '1', statuscodename: 'פעיל' } },
		]));
		const sent = out[0].json;
		assert.deepStrictEqual(Object.keys(sent).filter((k) => k !== 'accountid').sort(), ['accountname', 'ownerid', 'statuscode']);
	}, 1);

	await scenario('מחיקת חשבונית: נעצר בלי לשלוח קריאה', async () => {
		await assert.rejects(() => node.execute.call(makeContext({ operation: 'delete', objectType: '81', recordId: 'a' }, items(1, () => ({})))), /לא מאפשרים למחוק/);
	}, 0);

	await scenario('הוספת הערה לרשומה', async () => {
		const [out] = await node.execute.call(makeContext({ operation: 'createNote', objectType: '1', recordId: 'abc', noteText: '<b>שלום</b>' }, items(1, () => ({}))));
		assert.strictEqual(out[0].json.objectid, 'abc');
		assert.strictEqual(out[0].json.objecttypecode, 1);
	}, 1);

	await scenario('העלאת קובץ לרשומה', () =>
		node.execute.call(withBinary(makeContext({ operation: 'uploadFile', objectType: '1', recordId: 'abc', binaryPropertyName: 'data' }, items(1, () => ({}))))), 1);

	const meeting = (rows) =>
		node.execute.call(makeContext({ operation: 'create', objectType: '6', dataMode: 'manual', fieldsUi: { field: rows } }, items(1, () => ({}))));
	const linked = { field: 'objectid|lookup', value: 'd31746ed-a6b4-4339-b228-dae1139529ba' };

	await scenario('משויך ל: בוחרים סוג רשומה, והנוד שולח גם את הסוג', async () => {
		const [out] = await meeting([{ field: 'subject|text', value: 'פגישה' }, { ...linked, linkedObjectType: '1' }]);
		assert.strictEqual(out[0].json.objectid, linked.value);
		assert.strictEqual(out[0].json.objecttypecode, 1);
	}, 1);

	await scenario('משויך ל בוורקפלואו קיים, בלי סוג: נשלח בדיוק כמו קודם', async () => {
		const [out] = await meeting([{ field: 'subject|text', value: 'פגישה' }, linked]);
		assert.strictEqual(out[0].json.objectid, linked.value);
		assert.ok(!('objecttypecode' in out[0].json));
	}, 1);

	await scenario('סוג רשומה בשורה נפרדת (וורקפלואו קיים) קובע, גם אם נבחר סוג אחר', async () => {
		const [out] = await meeting([{ ...linked, linkedObjectType: '1' }, { field: 'objecttypecode|picklist', picklistValue: '2' }]);
		assert.strictEqual(out[0].json.objecttypecode, 2);
	}, 1);

	console.log('\nכל הבדיקות עברו');
})().catch((e) => {
	console.error(e.message);
	process.exit(1);
});
