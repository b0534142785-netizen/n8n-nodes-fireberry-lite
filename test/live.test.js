// בדיקה מול פייערבערי האמיתי.
// תקרה קשיחה: 45 קריאות בסך הכל, גם על פני כמה הרצות (נספר בקובץ test/.live-calls.json).
// יוצרת רק לקוחות ששמם מתחיל ב"בדיקת נוד", ומוחקת בסוף רק את מה שהיא עצמה יצרה.
// הרצה: npm run build ואז node test/live.test.js
const fs = require('node:fs');
const path = require('node:path');
const { FireberryLite } = require('../dist/nodes/FireberryLite/FireberryLite.node.js');

const HARD_CAP = 45;
const root = path.join(__dirname, '..');
const counterFile = path.join(__dirname, '.live-calls.json');
const logFile = path.join(__dirname, '.live-log.json');

const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
const TOKEN = (env.match(/FIREBERRY_TOKEN=(\S+)/) || [])[1];
if (!TOKEN) throw new Error('אין מפתח בקובץ .env');

const state = fs.existsSync(counterFile)
	? JSON.parse(fs.readFileSync(counterFile, 'utf8'))
	: { total: 0, runs: 0 };
state.runs++;
const log = [];
const saveAll = () => {
	fs.writeFileSync(counterFile, JSON.stringify(state, null, 2));
	fs.writeFileSync(logFile, JSON.stringify(log, null, 2));
};

async function realRequest(_cred, options) {
	if (state.total >= HARD_CAP) throw new Error(`עצירה: הגענו לתקרה של ${HARD_CAP} קריאות`);
	state.total++;
	const res = await fetch(options.url, {
		method: options.method,
		headers: { ...(options.headers || {}), tokenid: TOKEN, Accept: 'application/json' },
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
	});
	const text = await res.text();
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		body = text;
	}
	log.push({
		call: state.total,
		request: `${options.method} ${options.url.replace(/^https:\/\/[^/]+/, '')}`,
		sent: options.body,
		status: res.status,
		answer: JSON.stringify(body).slice(0, 3000),
	});
	saveAll();
	if (!res.ok) {
		const e = new Error(typeof body === 'object' ? JSON.stringify(body) : String(body));
		e.httpCode = String(res.status);
		e.response = { status: res.status, body };
		throw e;
	}
	return body;
}

function getPath(obj, p) {
	return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function ctx(params, items = [{ json: {} }], currentField) {
	return {
		getInputData: () => items,
		getNodeParameter: (name, i, fallback) => {
			const v = params.perItem && params.perItem[name] ? params.perItem[name][i] : getPath(params, name);
			return v === undefined ? fallback : v;
		},
		getCurrentNodeParameter: (name) => (name === '&field' ? currentField : getPath(params, name)),
		getCredentials: async () => ({
			apiToken: TOKEN,
			baseUrl: 'https://api.fireberry.com',
			cacheMinutes: 240,
			dailyGuard: 0,
		}),
		helpers: { httpRequestWithAuthentication: realRequest },
		continueOnFail: () => false,
		getNode: () => ({ name: 'פייערבערי' }),
		addExecutionHints: (h) => console.log('   הודעה:', h.message),
	};
}

const node = new FireberryLite();
const results = [];
const createdIds = new Set();
const NAME = 'בדיקת נוד';

async function step(title, fn) {
	const before = state.total;
	try {
		const info = await fn();
		results.push({ title, ok: true, calls: state.total - before, info });
		console.log(`✓ ${title} (${state.total - before} קריאות) ${info ? JSON.stringify(info).slice(0, 300) : ''}`);
	} catch (e) {
		results.push({ title, ok: false, calls: state.total - before, error: e.message });
		console.log(`✗ ${title} (${state.total - before} קריאות): ${e.message.slice(0, 500)}`);
	}
}

const idOf = (rec) => rec.accountid || rec._id || rec.id;

(async () => {
	console.log(`נוצלו עד עכשיו ${state.total} מתוך ${HARD_CAP}`);
	let fields = [];

	await step('רשימת סוגי רשומות', async () => {
		const o = await node.methods.loadOptions.getObjects.call(ctx({}));
		return { count: o.length, first: o.slice(0, 3) };
	});
	await step('רשימת השדות של לקוח (פעמיים, אמור לעלות קריאה אחת)', async () => {
		const c = ctx({ objectType: '1' });
		fields = await node.methods.loadOptions.getFieldOptions.call(c);
		await node.methods.loadOptions.getFieldOptions.call(c);
		return { count: fields.length, kinds: [...new Set(fields.map((f) => f.value.split('|')[1]))] };
	});
	const picklist = fields.find((f) => f.value.endsWith('|picklist'));
	await step('אפשרויות של רשימת בחירה', async () => {
		if (!picklist) return 'אין שדה רשימה';
		const v = await node.methods.loadOptions.getPicklistOptions.call(ctx({ objectType: '1' }, undefined, picklist.value));
		return { field: picklist.value, values: v.slice(0, 5) };
	});

	await step('יצירת לקוח אחד', async () => {
		const [out] = await node.execute.call(
			ctx({ operation: 'create', objectType: '1', dataMode: 'json' }, [{ json: { accountname: `${NAME} 1`, telephone1: '0500000001' } }]),
		);
		const id = idOf(out[0].json);
		if (!id) throw new Error(`לא נמצא מזהה בתשובה: ${JSON.stringify(out[0].json).slice(0, 300)}`);
		createdIds.add(id);
		return { id };
	});
	const firstId = [...createdIds][0];

	await step('קבלת הלקוח לפי מזהה', async () => {
		if (!firstId) throw new Error('אין מזהה');
		const [out] = await node.execute.call(ctx({ operation: 'get', objectType: '1', recordId: firstId }));
		if (out[0].json.accountname !== `${NAME} 1`) throw new Error(`השם לא תואם: ${out[0].json.accountname}`);
		return { name: out[0].json.accountname };
	});

	await step('עדכון הלקוח (שדות שנבחרו ידנית)', async () => {
		if (!firstId) throw new Error('אין מזהה');
		const [out] = await node.execute.call(
			ctx({ operation: 'update', objectType: '1', recordId: firstId, dataMode: 'manual', fieldsUi: { field: [{ field: 'telephone1|text', value: '0500000009' }] } }),
		);
		return { phone: out[0].json.telephone1 };
	});

	await step('יצירת 3 לקוחות ביחד', async () => {
		const [out] = await node.execute.call(
			ctx({ operation: 'create', objectType: '1', dataMode: 'json' }, [2, 3, 4].map((n) => ({ json: { accountname: `${NAME} ${n}`, telephone1: `050000000${n}` } }))),
		);
		const ids = out.map((o) => idOf(o.json)).filter(Boolean);
		ids.forEach((id) => createdIds.add(id));
		return { ids: ids.length, sample: out[0].json };
	});

	await step('חיפוש הלקוחות של הבדיקה', async () => {
		const [out] = await node.execute.call(
			ctx({ operation: 'search', objectType: '1', filtersUi: { condition: [{ field: 'accountname|text', operator: 'start-with', value: NAME }] }, combine: 'AND', returnFields: ['accountname|text', 'telephone1|text'], returnAll: false, limit: 50, sortField: '', sortOrder: 'desc' }),
		);
		out.forEach((o) => {
			const id = idOf(o.json);
			if (id && String(o.json.accountname || '').startsWith(NAME)) createdIds.add(id);
		});
		return { found: out.length, sample: out[0] && out[0].json };
	});

	await step('יצירה או עדכון לפי טלפון (אחד קיים, אחד חדש)', async () => {
		const [out] = await node.execute.call(
			ctx({ operation: 'upsert', objectType: '1', dataMode: 'json', matchField: 'telephone1|text' }, [
				{ json: { telephone1: '0500000002', accountname: `${NAME} 2 עודכן` } },
				{ json: { telephone1: '0500000005', accountname: `${NAME} 5` } },
			]),
		);
		out.forEach((o) => idOf(o.json) && createdIds.add(idOf(o.json)));
		const actions = out.map((o) => o.json._action);
		if (actions.join() !== 'updated,created') throw new Error(`יצא: ${actions.join()}`);
		return { actions };
	});

	// ניקוי: גם אם משהו נכשל קודם. חיפוש אחד כדי לתפוס הכל, ואז מחיקה.
	await step('איסוף אחרון לפני המחיקה', async () => {
		const [out] = await node.execute.call(
			ctx({ operation: 'search', objectType: '1', filtersUi: { condition: [{ field: 'accountname|text', operator: 'start-with', value: NAME }] }, combine: 'AND', returnFields: ['accountname|text'], returnAll: false, limit: 50, sortField: '', sortOrder: 'desc' }),
		);
		out.forEach((o) => {
			const id = idOf(o.json);
			if (id && String(o.json.accountname || '').startsWith(NAME)) createdIds.add(id);
		});
		return { toDelete: createdIds.size };
	});
	await step('מחיקת כל לקוחות הבדיקה', async () => {
		const ids = [...createdIds];
		if (!ids.length) return 'אין מה למחוק';
		const [out] = await node.execute.call(
			ctx({ operation: 'delete', objectType: '1', perItem: { recordId: ids } }, ids.map(() => ({ json: {} }))),
		);
		return { deleted: out.length };
	});

	saveAll();
	fs.writeFileSync(path.join(__dirname, '.live-results.json'), JSON.stringify({ state, results }, null, 2));
	console.log(`\nסך הכל נוצלו ${state.total} מתוך ${HARD_CAP}`);
})();
