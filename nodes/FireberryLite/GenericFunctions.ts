import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INodePropertyOptions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';

type Ctx = IExecuteFunctions | ILoadOptionsFunctions;

export const CREDENTIAL_NAME = 'fireberryLiteApi';

/** Fireberry allows 100 calls a minute. We stay a little below it. */
const PER_MINUTE_SAFE = 90;

/** Batch endpoints accept up to 20 records per call. */
export const BATCH_SIZE = 20;

/** Query v3 returns up to 500 records per call. */
export const QUERY_PAGE_SIZE = 500;

// ---------------------------------------------------------------------------
// Memory shared by every run of the node in this n8n process
// ---------------------------------------------------------------------------

interface CacheEntry {
	expires: number;
	value: Promise<unknown>;
}

const cache = new Map<string, CacheEntry>();
const minuteWindow = new Map<string, number[]>();
const dailyCount = new Map<string, number>();
const noBatchAccounts = new Set<string>();

/** Small non-reversible hash, so the token itself is never kept as a key. */
function hashToken(token: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < token.length; i++) {
		h ^= token.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(36);
}

interface AccountInfo {
	key: string;
	baseUrl: string;
	cacheMs: number;
	dailyGuard: number;
}

async function getAccount(ctx: Ctx): Promise<AccountInfo> {
	const credentials = await ctx.getCredentials(CREDENTIAL_NAME);
	const baseUrl = String(credentials.baseUrl || 'https://api.fireberry.com').replace(/\/+$/, '');
	return {
		key: `${hashToken(String(credentials.apiToken ?? ''))}@${baseUrl}`,
		baseUrl,
		cacheMs: Number(credentials.cacheMinutes ?? 240) * 60 * 1000,
		dailyGuard: Number(credentials.dailyGuard ?? 0),
	};
}

function todayUtc(): string {
	return new Date().toISOString().slice(0, 10);
}

/** Counts calls made during one run, so the node can tell the user. */
export class CallCounter {
	count = 0;
}

async function waitForMinuteSlot(key: string): Promise<void> {
	for (;;) {
		const now = Date.now();
		const stamps = (minuteWindow.get(key) ?? []).filter((t) => now - t < 60_000);
		minuteWindow.set(key, stamps);
		if (stamps.length < PER_MINUTE_SAFE) {
			stamps.push(now);
			return;
		}
		await sleep(60_000 - (now - stamps[0]) + 50);
	}
}

function errorStatus(error: unknown): number | undefined {
	const e = error as { httpCode?: string; statusCode?: number; response?: { status?: number } };
	if (e.statusCode) return e.statusCode;
	if (e.response?.status) return e.response.status;
	if (e.httpCode) return Number(e.httpCode);
	return undefined;
}

export function errorText(error: unknown): string {
	const e = error as {
		message?: string;
		description?: string;
		response?: { body?: unknown; data?: unknown };
	};
	const body = (e.response?.body ?? e.response?.data) as IDataObject | undefined;
	const fromBody = body && (body.Message ?? body.message ?? body.error);
	return String(fromBody ?? e.description ?? e.message ?? '');
}

/**
 * The one place that talks to Fireberry.
 * - Keeps below 100 calls a minute (a refused call also counts in the daily quota).
 * - Optional daily guard.
 * - One careful retry after a "too many calls" answer.
 */
export async function fireberryRequest(
	this: Ctx,
	method: IHttpRequestMethods,
	path: string,
	body?: IDataObject | IDataObject[],
	counter?: CallCounter,
): Promise<IDataObject> {
	const account = await getAccount(this);
	const dayKey = `${account.key}|${todayUtc()}`;

	const options: IHttpRequestOptions = {
		method,
		url: `${account.baseUrl}${path}`,
		json: true,
		headers: { 'Content-Type': 'application/json' },
	};
	if (body !== undefined) options.body = body;

	for (let attempt = 1; attempt <= 2; attempt++) {
		const used = dailyCount.get(dayKey) ?? 0;
		if (account.dailyGuard > 0 && used >= account.dailyGuard) {
			throw new NodeOperationError(
				this.getNode(),
				`הנוד עצר: היום כבר נשלחו ${used} קריאות לפייערבערי, וזה הגבול שהגדרתם בחיבור.`,
				{
					description:
						'המכסה מתאפסת בחצות לפי שעון עולמי (UTC), כלומר ב-2 או 3 בלילה בישראל. אפשר לשנות את הגבול בחיבור.',
				},
			);
		}

		await waitForMinuteSlot(account.key);
		dailyCount.set(dayKey, used + 1);
		if (counter) counter.count++;

		try {
			return (await this.helpers.httpRequestWithAuthentication.call(
				this,
				CREDENTIAL_NAME,
				options,
			)) as IDataObject;
		} catch (error) {
			const status = errorStatus(error);
			if (status === 429 && attempt === 1) {
				// Maybe only the per-minute window. Wait for it once.
				await sleep(61_000);
				continue;
			}
			if (status === 429) {
				throw new NodeApiError(this.getNode(), error as JsonObject, {
					message: 'פייערבערי לא מקבלים עוד קריאות כרגע (המכסה נגמרה)',
					description:
						'בחשבון חינמי מותרות 500 קריאות ביום ו-100 בדקה. המכסה היומית מתאפסת בחצות לפי שעון עולמי (UTC).',
				});
			}
			throw new NodeApiError(this.getNode(), error as JsonObject, {
				message: `פייערבערי החזירו שגיאה: ${errorText(error) || 'בלי פירוט'}`,
				description: status ? `קוד: ${status}` : undefined,
			});
		}
	}
	throw new NodeOperationError(this.getNode(), 'לא הצלחנו לקבל תשובה מפייערבערי');
}

async function cached<T>(ctx: Ctx, name: string, load: () => Promise<T>): Promise<T> {
	const account = await getAccount(ctx);
	const key = `${account.key}|${name}`;
	const now = Date.now();
	const hit = cache.get(key);
	if (hit && hit.expires > now) return hit.value as Promise<T>;

	// The promise itself is stored, so parallel requests for the same list share one call.
	const value = load();
	if (account.cacheMs > 0) cache.set(key, { expires: now + account.cacheMs, value });
	value.catch(() => cache.delete(key));
	return value;
}

// ---------------------------------------------------------------------------
// Batch support
// ---------------------------------------------------------------------------

export async function batchAllowed(ctx: Ctx): Promise<boolean> {
	return !noBatchAccounts.has((await getAccount(ctx)).key);
}

export async function markNoBatch(ctx: Ctx): Promise<void> {
	noBatchAccounts.add((await getAccount(ctx)).key);
}

/** Batch is "not available in all licenses". Recognise that answer. */
export function isBatchUnavailable(error: unknown): boolean {
	const status = errorStatus(error);
	if (status && [402, 403, 404, 405, 501].includes(status)) return true;
	return /licen|batch|not (allowed|available|supported)|permission|רישיון|הרשאה/i.test(
		errorText(error),
	);
}

// ---------------------------------------------------------------------------
// Metadata (always through the cache)
// ---------------------------------------------------------------------------

/** Fireberry field type ids. */
const FIELD_TYPES: Record<string, FieldKind> = {
	'3f62f67a-1cee-403a-bec6-aa02a9804edb': 'text', // phone
	'a1e7ed6f-5083-477b-b44c-9943a6181359': 'text',
	'6a34bfe3-fece-4da1-9136-a7b1e5ae3319': 'number',
	'b4919f2e-2996-48e4-a03c-ba39fb64386c': 'picklist',
	'ce972d02-5013-46d4-9d1d-f09df1ac346a': 'datetime',
	'c713d2f7-8fa9-43c3-8062-f07486eaf567': 'text', // email
	'c820d32f-44df-4c2a-9c1e-18734e864fd5': 'text', // url
	'80108f9d-1e75-40fa-9fa9-02be4ddc1da1': 'text', // text area
	'83bf530c-e04c-462b-9ffc-a46f750fc072': 'date',
	'a8fcdf65-91bc-46fd-82f6-1234758345a1': 'lookup',
};

const KIND_LABEL: Record<FieldKind, string> = {
	text: 'טקסט',
	number: 'מספר',
	picklist: 'רשימת בחירה',
	date: 'תאריך',
	datetime: 'תאריך ושעה',
	lookup: 'קישור לרשומה (מזהה)',
};

export type FieldKind = 'text' | 'number' | 'picklist' | 'date' | 'datetime' | 'lookup';

export interface FieldInfo {
	name: string;
	label: string;
	kind: FieldKind;
	linkedObject?: string;
}

function unwrapData(response: IDataObject): unknown {
	// Some answers come as [{ success, data }], some as { success, data }
	const first = Array.isArray(response) ? (response[0] as IDataObject) : response;
	return first?.data ?? first;
}

export const FALLBACK_OBJECTS: INodePropertyOptions[] = [
	{ name: 'לקוח (1)', value: '1' },
	{ name: 'איש קשר (2)', value: '2' },
	{ name: 'קריאת שירות (5)', value: '5' },
	{ name: 'משימה (10)', value: '10' },
];

export async function getObjects(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	return cached(this, 'objects', async () => {
		const response = await fireberryRequest.call(this, 'GET', '/metadata/records');
		const list = unwrapData(response);
		if (!Array.isArray(list) || list.length === 0) return FALLBACK_OBJECTS;
		return (list as IDataObject[])
			.map((o) => ({
				name: `${String(o.name ?? o.systemName)} (${String(o.objectType)})`,
				value: String(o.objectType),
			}))
			.sort((a, b) => a.name.localeCompare(b.name, 'he'));
	});
}

export async function getFields(this: Ctx, objectType: string): Promise<FieldInfo[]> {
	if (!objectType) return [];
	return cached(this, `fields:${objectType}`, async () => {
		const response = await fireberryRequest.call(
			this,
			'GET',
			`/metadata/records/${encodeURIComponent(objectType)}/fields`,
		);
		const list = unwrapData(response);
		if (!Array.isArray(list)) return [];
		return (list as IDataObject[])
			.map((f) => {
				const name = String(f.fieldName ?? f.name ?? '');
				return {
					name,
					label: String(f.label ?? f.displayName ?? name),
					kind: FIELD_TYPES[String(f.systemFieldTypeId)] ?? 'text',
					linkedObject: f.fieldObjectType ? String(f.fieldObjectType) : undefined,
				} as FieldInfo;
			})
			.filter((f) => f.name && !f.name.startsWith('_') && !/deleted/i.test(f.name))
			.sort((a, b) => a.label.localeCompare(b.label, 'he'));
	});
}

/** Field list for a dropdown. The value carries the kind: "name|kind". */
export function fieldsToOptions(fields: FieldInfo[]): INodePropertyOptions[] {
	return fields.map((f) => ({
		name: f.label,
		value: `${f.name}|${f.kind}`,
		description: `${KIND_LABEL[f.kind]} · ${f.name}${f.linkedObject ? ` · אובייקט ${f.linkedObject}` : ''}`,
	}));
}

export async function getPicklistValues(
	this: ILoadOptionsFunctions,
	objectType: string,
	fieldName: string,
): Promise<INodePropertyOptions[]> {
	if (!objectType || !fieldName) return [];
	return cached(this, `picklist:${objectType}:${fieldName}`, async () => {
		const response = await fireberryRequest.call(
			this,
			'GET',
			`/metadata/records/${encodeURIComponent(objectType)}/fields/${encodeURIComponent(fieldName)}/values`,
		);
		const data = unwrapData(response) as IDataObject;
		const values = (data?.values ?? []) as IDataObject[];
		return values.map((v) => ({ name: String(v.name ?? v.value), value: String(v.value) }));
	});
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

export function splitFieldKey(key: string): { name: string; kind: FieldKind } {
	const [name, kind] = String(key ?? '').split('|');
	return { name, kind: (kind as FieldKind) || 'text' };
}

/** Converts what the user typed to what Fireberry expects. */
export function convertValue(kind: FieldKind, value: unknown): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value !== 'string') return value;
	const text = value.trim();
	if ((kind === 'number' || kind === 'picklist') && /^-?\d+(\.\d+)?$/.test(text)) {
		return Number(text);
	}
	return text;
}

/** Finds the list of records inside an answer, whatever its shape. */
export function extractRecords(response: IDataObject): IDataObject[] {
	const data = (response?.data ?? response) as IDataObject | IDataObject[];
	if (Array.isArray(data)) return data;
	for (const key of ['Records', 'records', 'Data', 'data', 'Record', 'record']) {
		const v = data?.[key];
		if (Array.isArray(v)) return v as IDataObject[];
	}
	return [];
}

/** One record inside a single-record answer. */
export function extractRecord(response: IDataObject): IDataObject {
	// Update answers keep the fields in "record" and only the id in "data" (seen in a real answer).
	if (response?.record && typeof response.record === 'object') {
		return { ...(response.record as IDataObject), id: response.data };
	}
	const data = (response?.data ?? response) as IDataObject | string;
	if (typeof data === 'string') return { id: data };
	return ((data?.Record ?? data?.record ?? data) as IDataObject) ?? {};
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Finds the record id in a returned record. */
export function recordId(record: IDataObject, objectType: string, skipField?: string): string {
	for (const key of ['_id', 'id', PRIMARY_KEYS[objectType]]) {
		if (key && typeof record[key] === 'string' && record[key]) return record[key] as string;
	}
	for (const [key, value] of Object.entries(record)) {
		if (key !== skipField && /id$/i.test(key) && typeof value === 'string' && GUID.test(value)) {
			return value;
		}
	}
	return '';
}

const PRIMARY_KEYS: Record<string, string> = {
	'1': 'accountid',
	'2': 'contactid',
	'5': 'casesid',
	'10': 'taskid',
};

export function chunk<T>(list: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
	return out;
}
