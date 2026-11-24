// בדיקה מול פייערבערי האמיתי: הוספת הערה והעלאת קובץ.
// משתמשת באותו מונה ובאותה תקרה כמו live.test.js (45 קריאות בסך הכל).
// יוצרת לקוח "בדיקת נוד הערה", מצמידה לו הערה וקובץ, ובסוף מוחקת את ההערה ואת הלקוח.
// הרצה: npm run build ואז node test/live-notes.test.js
const fs = require('node:fs');
const path = require('node:path');
const { FireberryLite } = require('../dist/nodes/FireberryLite/FireberryLite.node.js');

const HARD_CAP = 45;
const counterFile = path.join(__dirname, '.live-calls.json');
const logFile = path.join(__dirname, '.live-notes-log.json');
const TOKEN = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/FIREBERRY_TOKEN=(\S+)/) || [])[1];
if (!TOKEN) throw new Error('אין מפתח בקובץ .env');

const state = fs.existsSync(counterFile) ? JSON.parse(fs.readFileSync(counterFile, 'utf8')) : { total: 0, runs: 0 };
state.runs++;
const log = [];
const save = () => {
	fs.writeFileSync(counterFile, JSON.stringify(state, null, 2));
	fs.writeFileSync(logFile, JSON.stringify(log, null, 2));
};

async function realRequest(_cred, options) {
	if (state.total >= HARD_CAP) throw new Error(`עצירה: הגענו לתקרה של ${HARD_CAP} קריאות`);
	state.total++;
	const isForm = options.body instanceof FormData;
	const res = await fetch(options.url, {
		method: options.method,
		headers: { ...(options.headers || {}), tokenid: TOKEN, Accept: 'application/json' },
		body: options.body === undefined ? undefined : isForm ? options.body : JSON.stringify(options.body),
	});
	const text = await res.text();
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		body = text;
	}
	log.push({ call: state.total, request: `${options.method} ${options.url.replace(/^https:\/\/[^/]+/, '')}`, status: res.status, answer: JSON.stringify(body).slice(0, 2000) });
	save();
	if (!res.ok) {
		const e = new Error(typeof body === 'object' ? JSON.stringify(body) : String(body));
		e.httpCode = String(res.status);
		throw e;
	}
	return body;
}

function ctx(params, items = [{ json: {} }]) {
	return {
		getInputData: () => items,
		getNodeParameter: (name, _i, fallback) => (params[name] === undefined ? fallback : params[name]),
		getCurrentNodeParameter: (name) => params[name],
		getCredentials: async () => ({ apiToken: TOKEN, baseUrl: 'https://api.fireberry.com', cacheMinutes: 240, dailyGuard: 0 }),
		helpers: {
			httpRequestWithAuthentication: realRequest,
			assertBinaryData: () => ({ fileName: 'node-test.txt', mimeType: 'text/plain' }),
			getBinaryDataBuffer: async () => Buffer.from('בדיקת העלאת קובץ מהנוד'),
		},
		continueOnFail: () => false,
		getNode: () => ({ name: 'פייערבערי' }),
		addExecutionHints: () => {},
	};
}

const node = new FireberryLite();

(async () => {
	console.log(`נוצלו עד עכשיו ${state.total} מתוך ${HARD_CAP}`);
	let accountId = '';
	let noteId = '';
	try {
		const [created] = await node.execute.call(ctx({ operation: 'create', objectType: '1', dataMode: 'json' }, [{ json: { accountname: 'בדיקת נוד הערה' } }]));
		accountId = created[0].json.accountid || created[0].json._id;
		console.log('✓ נוצר לקוח בדיקה', accountId);

		const [note] = await node.execute.call(ctx({ operation: 'createNote', objectType: '1', recordId: accountId, noteText: '<b>הערת בדיקה</b> מהנוד' }));
		noteId = note[0].json.noteid || note[0].json._id || '';
		console.log('✓ הערה:', JSON.stringify(note[0].json).slice(0, 300));

		const [file] = await node.execute.call(ctx({ operation: 'uploadFile', objectType: '1', recordId: accountId, binaryPropertyName: 'data' }));
		console.log('✓ קובץ:', JSON.stringify(file[0].json).slice(0, 300));
	} catch (e) {
		console.log('✗ שגיאה:', e.message.slice(0, 500));
	} finally {
		if (noteId) {
			try {
				await realRequest(null, { method: 'DELETE', url: `https://api.fireberry.com/api/record/note/${noteId}` });
				console.log('✓ ההערה נמחקה');
			} catch (e) {
				console.log('✗ מחיקת ההערה:', e.message.slice(0, 300));
			}
		}
		if (accountId) {
			try {
				await node.execute.call(ctx({ operation: 'delete', objectType: '1', recordId: accountId }));
				console.log('✓ לקוח הבדיקה נמחק');
			} catch (e) {
				console.log('✗ מחיקת הלקוח:', e.message.slice(0, 300), accountId);
			}
		}
		save();
		console.log(`\nסך הכל נוצלו ${state.total} מתוך ${HARD_CAP}`);
	}
})();
