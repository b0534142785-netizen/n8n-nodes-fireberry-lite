import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import {
	BATCH_SIZE,
	CallCounter,
	QUERY_PAGE_SIZE,
	batchAllowed,
	chunk,
	cleanBody,
	notAllowedReason,
	convertValue,
	extractRecord,
	extractRecords,
	fieldsToOptions,
	fireberryRequest,
	getFields,
	getObjects,
	getPicklistValues,
	LINKED_RECORD_FIELD,
	LINKED_TYPE_FIELD,
	isBatchUnavailable,
	markNoBatch,
	recordId,
	splitFieldKey,
} from './GenericFunctions';

interface Job {
	index: number;
	objectType: string;
	id?: string;
	body?: IDataObject;
}

type Results = Map<number, INodeExecutionData[]>;

const WRITE_OPS = ['create', 'update', 'upsert'];

export class FireberryLite implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'פייערבערי (חסכוני)',
		name: 'fireberryLite',
		icon: { light: 'file:fireberry.svg', dark: 'file:fireberry.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{ { create: "יצירה", update: "עדכון", upsert: "יצירה או עדכון", get: "קבלה", search: "חיפוש", delete: "מחיקה" }[$parameter["operation"]] }}',
		description: 'עבודה עם פייערבערי במעט קריאות. מתאים גם לחשבון החינמי (500 קריאות ביום).',
		defaults: { name: 'פייערבערי' },
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'fireberryLiteApi', required: true }],
		properties: [
			{
				displayName: 'משאב',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [{ name: 'רשומה', value: 'record' }],
				default: 'record',
			},
			{
				displayName: 'פעולה',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['record'] } },
				options: [
					{ name: 'הוספת הערה', value: 'createNote', description: 'הערה שמוצמדת לרשומה. קריאה אחת לכל הערה.', action: 'הוספת הערה לרשומה' },
					{ name: 'העלאת קובץ', value: 'uploadFile', description: 'קובץ שמוצמד לרשומה. קריאה אחת לכל קובץ.', action: 'העלאת קובץ לרשומה' },
					{ name: 'חיפוש', value: 'search', description: 'חיפוש רשומות. עד 500 רשומות בקריאה אחת.', action: 'חיפוש רשומות' },
					{ name: 'יצירה', value: 'create', description: 'יצירת רשומות חדשות. עד 20 רשומות בקריאה אחת.', action: 'יצירת רשומה' },
					{ name: 'יצירה או עדכון', value: 'upsert', description: 'מחפש לפי שדה (למשל טלפון). אם נמצא - מעדכן, אם לא - יוצר.', action: 'יצירה או עדכון של רשומה' },
					{ name: 'מחיקה', value: 'delete', description: 'מחיקת רשומות לפי מזהה. עד 20 בקריאה אחת.', action: 'מחיקת רשומה' },
					{ name: 'עדכון', value: 'update', description: 'עדכון רשומות קיימות לפי מזהה. עד 20 בקריאה אחת.', action: 'עדכון רשומה' },
					{ name: 'קבלה', value: 'get', description: 'קבלת רשומה אחת לפי מזהה', action: 'קבלת רשומה' },
				],
				default: 'create',
			},
			{
				displayName: 'סוג רשומה',
				name: 'objectType',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getObjects' },
				default: '',
				required: true,
				description: 'למשל לקוח, איש קשר או משימה. אפשר גם לכתוב מספר של אובייקט בעזרת ביטוי. הרשימה נטענת פעם אחת ונשמרת. בחירה מתוך הרשימה, או ביטוי (expression).',
			},
			{
				displayName: 'מזהה הרשומה',
				name: 'recordId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'למשל: 3b6b3b37-41fa-413e-bb42-f802128cc092',
				description: 'המזהה (GUID) של הרשומה בפייערבערי',
				displayOptions: { show: { operation: ['update', 'get', 'delete', 'createNote', 'uploadFile'] } },
			},

			// ---------------- Note ----------------
			{
				displayName: 'תוכן ההערה',
				name: 'noteText',
				type: 'string',
				typeOptions: { rows: 4 },
				default: '',
				required: true,
				description: 'אפשר גם עיצוב ב-HTML',
				displayOptions: { show: { operation: ['createNote'] } },
			},

			// ---------------- File ----------------
			{
				displayName: 'שם השדה של הקובץ בקלט',
				name: 'binaryPropertyName',
				type: 'string',
				default: 'data',
				required: true,
				description: 'בדרך כלל data. כדאי ששם הקובץ יהיה באותיות ובמספרים באנגלית, כי פייערבערי משבשים רווחים וסימנים.',
				displayOptions: { show: { operation: ['uploadFile'] } },
			},

			// ---------------- Data for create / update / upsert ----------------
			{
				displayName: 'מאיפה לקחת את הנתונים',
				name: 'dataMode',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'לבחור שדות כאן', value: 'manual', description: 'בוחרים שדות מרשימה וממלאים ערכים' },
					{ name: 'כל השדות מהקלט, כמו שהם', value: 'json', description: 'שמות השדות בקלט חייבים להיות השמות של פייערבערי (למשל accountname). בלי שום קריאה לבדיקת שדות. שדות שפייערבערי ממלאים לבד מושמטים. מתאים גם לחשבוניות ולקבלות, עם השורות שלהן (Items).' },
				],
				default: 'manual',
				displayOptions: { show: { operation: WRITE_OPS } },
			},
			{
				displayName: 'שדה לזיהוי',
				name: 'matchField',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getWritableFieldOptions', loadOptionsDependsOn: ['objectType'] },
				default: '',
				required: true,
				description: 'לפי השדה הזה בודקים אם הרשומה כבר קיימת (למשל טלפון או מייל). הערך נלקח מהנתונים שנשלחים. בחירה מתוך הרשימה, או ביטוי (expression).',
				displayOptions: { show: { operation: ['upsert'] } },
			},
			{
				displayName: 'שדות',
				name: 'fieldsUi',
				type: 'fixedCollection',
				placeholder: 'הוספת שדה',
				typeOptions: { multipleValues: true },
				default: {},
				displayOptions: { show: { operation: WRITE_OPS, dataMode: ['manual'] } },
				options: [
					{
						name: 'field',
						displayName: 'שדה',
						values: [
							{
								displayName: 'שם השדה',
								name: 'field',
								type: 'options',
								typeOptions: { loadOptionsMethod: 'getWritableFieldOptions', loadOptionsDependsOn: ['objectType'] },
								default: '',
								description: 'מופיעים רק שדות שאפשר לכתוב אליהם. שדות מחושבים ושדות שפייערבערי ממלאים לבד לא מופיעים. הרשימה נטענת בקריאה אחת לכל סוג רשומה, ונשמרת בזיכרון. בחירה מתוך הרשימה, או ביטוי (expression).',
							},
							{
								displayName: 'ערך',
								name: 'value',
								type: 'string',
								default: '',
								description: 'בשדה קישור כותבים את המזהה של הרשומה המקושרת. תאריך: 2026-01-31. שדה ריק לא נשלח.',
								displayOptions: { hide: { field: [{ _cnd: { endsWith: '|picklist' } }] } },
							},
							{
								displayName: 'משויך ל - סוג הרשומה',
								name: 'linkedObjectType',
								type: 'options',
								typeOptions: { loadOptionsMethod: 'getObjects' },
								default: '',
								description: 'כמו בפייערבערי: בוחרים לאיזה סוג רשומה הפגישה או המשימה משויכת (למשל לקוח), ובשדה "ערך" כותבים את המזהה שלה. הנוד שולח לבד גם את סוג הרשומה. בחירה מתוך הרשימה, או ביטוי (expression).',
								displayOptions: { show: { field: [LINKED_RECORD_FIELD] } },
							},
							{
								displayName: 'בחירה',
								name: 'picklistValue',
								type: 'options',
								typeOptions: { loadOptionsMethod: 'getPicklistOptions', loadOptionsDependsOn: ['&field'] },
								default: '',
								description: 'האפשרויות נטענות רק לשדה הזה, ונשמרות בזיכרון. בחירה מתוך הרשימה, או ביטוי (expression).',
								displayOptions: { show: { field: [{ _cnd: { endsWith: '|picklist' } }] } },
							},
						],
					},
				],
			},

			// ---------------- Search ----------------
			{
				displayName: 'תנאים',
				name: 'filtersUi',
				type: 'fixedCollection',
				placeholder: 'הוספת תנאי',
				typeOptions: { multipleValues: true },
				default: {},
				displayOptions: { show: { operation: ['search'] } },
				options: [
					{
						name: 'condition',
						displayName: 'תנאי',
						values: [
							{
								displayName: 'שם השדה',
								name: 'field',
								type: 'options',
								typeOptions: { loadOptionsMethod: 'getFieldOptions', loadOptionsDependsOn: ['objectType'] },
								default: '',
								description: 'בחירה מתוך הרשימה, או ביטוי (expression)',
							},
							{
								displayName: 'השוואה',
								name: 'operator',
								type: 'options',
								options: [
									{ name: 'אחד מתוך (רשימה)', value: 'eq-in' },
									{ name: 'אף אחד מתוך (רשימה)', value: 'not-in' },
									{ name: 'בין (שני ערכים)', value: 'between' },
									{ name: 'גדול או שווה ל', value: 'ge' },
									{ name: 'גדול מ', value: 'gt' },
									{ name: 'לא מתחיל ב', value: 'not-start-with' },
									{ name: 'לא ריק', value: 'is-not-null' },
									{ name: 'לא שווה ל', value: 'ne' },
									{ name: 'מתחיל ב', value: 'start-with' },
									{ name: 'קטן או שווה ל', value: 'le' },
									{ name: 'קטן מ', value: 'lt' },
									{ name: 'ריק', value: 'is-null' },
									{ name: 'שווה ל', value: 'eq' },
								],
								default: 'eq',
							},
							{
								displayName: 'ערך',
								name: 'value',
								type: 'string',
								default: '',
								description: 'ברשימה או ב"בין" מפרידים בפסיק: 1,2,3. בתאריכים אפשר גם: today, this-month, last-30-days.',
								displayOptions: { hide: { operator: ['is-null', 'is-not-null'] } },
							},
						],
					},
				],
			},
			{
				displayName: 'חיבור בין התנאים',
				name: 'combine',
				type: 'options',
				options: [
					{ name: 'כל התנאים (וגם)', value: 'AND' },
					{ name: 'לפחות תנאי אחד (או)', value: 'OR' },
				],
				default: 'AND',
				displayOptions: { show: { operation: ['search'] } },
			},
			{
				displayName: 'שמות השדות שיחזרו',
				name: 'returnFields',
				type: 'multiOptions',
				typeOptions: { loadOptionsMethod: 'getFieldOptions', loadOptionsDependsOn: ['objectType'] },
				default: [],
				description: 'ריק = כל השדות. פחות שדות = תשובה מהירה יותר. בחירה מתוך הרשימה, או ביטוי (expression).',
				displayOptions: { show: { operation: ['search'] } },
			},
			{
				displayName: 'להחזיר הכל',
				name: 'returnAll',
				type: 'boolean',
				default: false,
				description: 'Whether to return all results or only up to a given limit',
				displayOptions: { show: { operation: ['search'] } },
			},
			{
				displayName: 'כמה רשומות לכל היותר',
				name: 'limit',
				type: 'number',
				typeOptions: { minValue: 1 },
				default: 50,
				description: 'Max number of results to return',
				displayOptions: { show: { operation: ['search'], returnAll: [false] } },
			},
			{
				displayName: 'מיון לפי שדה',
				name: 'sortField',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getFieldOptions', loadOptionsDependsOn: ['objectType'] },
				default: '',
				description: 'ריק = בלי מיון מיוחד. בחירה מתוך הרשימה, או ביטוי (expression).',
				displayOptions: { show: { operation: ['search'] } },
			},
			{
				displayName: 'כיוון המיון',
				name: 'sortOrder',
				type: 'options',
				options: [
					{ name: 'מהקטן לגדול', value: 'asc' },
					{ name: 'מהגדול לקטן', value: 'desc' },
				],
				default: 'desc',
				displayOptions: { show: { operation: ['search'] } },
			},

			// ---------------- Options ----------------
			{
				displayName: 'אפשרויות',
				name: 'options',
				type: 'collection',
				placeholder: 'הוספת אפשרות',
				default: {},
				displayOptions: { show: { operation: ['create', 'update', 'upsert', 'delete'] } },
				options: [
					{
						displayName: 'לשלוח כמה רשומות ביחד',
						name: 'useBatch',
						type: 'boolean',
						default: true,
						description: 'Whether to send up to 20 records in one call. If the Fireberry plan does not allow it, the node notices once and switches to one call per record.',
					},
				],
			},
		],
	};

	methods = {
		loadOptions: {
			async getObjects(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				return getObjects.call(this);
			},

			async getFieldOptions(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const objectType = String(this.getCurrentNodeParameter('objectType') ?? '');
				return fieldsToOptions(await getFields.call(this, objectType));
			},

			async getWritableFieldOptions(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const objectType = String(this.getCurrentNodeParameter('objectType') ?? '');
				return fieldsToOptions(await getFields.call(this, objectType), true);
			},

			async getPicklistOptions(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const objectType = String(this.getCurrentNodeParameter('objectType') ?? '');
				const { name, kind } = splitFieldKey(String(this.getCurrentNodeParameter('&field') ?? ''));
				if (kind !== 'picklist') return [];
				return getPicklistValues.call(this, objectType, name);
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const operation = this.getNodeParameter('operation', 0) as string;
		const counter = new CallCounter();
		const results: Results = new Map();
		const jobs: Job[] = [];

		const fail = (index: number, error: Error) => {
			if (!this.continueOnFail()) throw error;
			results.set(index, [{ json: { error: error.message }, pairedItem: { item: index } }]);
		};

		// 1. Read the parameters of every item. No calls to Fireberry here.
		for (let i = 0; i < items.length; i++) {
			try {
				const objectType = String(this.getNodeParameter('objectType', i) ?? '').trim();
				if (!objectType) {
					throw new NodeOperationError(this.getNode(), 'לא נבחר סוג רשומה', { itemIndex: i });
				}
				const job: Job = { index: i, objectType };
				// Stop before spending a call on something Fireberry does not allow.
				const actions: Array<'create' | 'update' | 'delete'> =
					operation === 'upsert'
						? ['create', 'update']
						: operation === 'createNote' || operation === 'uploadFile'
							? []
							: (['create', 'update', 'delete'].filter((a) => a === operation) as Array<
									'create' | 'update' | 'delete'
								>);
				for (const action of actions) {
					const reason = notAllowedReason(objectType, action);
					if (reason) throw new NodeOperationError(this.getNode(), reason, { itemIndex: i });
				}
				if (['update', 'get', 'delete', 'createNote', 'uploadFile'].includes(operation)) {
					job.id = String(this.getNodeParameter('recordId', i) ?? '').trim();
					if (!job.id) {
						throw new NodeOperationError(this.getNode(), 'חסר מזהה רשומה', { itemIndex: i });
					}
				}
				if (WRITE_OPS.includes(operation)) {
					job.body = buildBody(this, i, items[i].json);
					if (Object.keys(job.body).length === 0) {
						throw new NodeOperationError(this.getNode(), 'אין אף שדה לשליחה', { itemIndex: i });
					}
				}
				jobs.push(job);
			} catch (error) {
				fail(i, error as Error);
			}
		}

		// 2. Send, grouped by record type.
		const groups = new Map<string, Job[]>();
		for (const job of jobs) {
			const list = groups.get(job.objectType) ?? [];
			list.push(job);
			groups.set(job.objectType, list);
		}

		const useBatch =
			jobs.length > 1 &&
			(this.getNodeParameter('options.useBatch', 0, true) as boolean) !== false;

		for (const [objectType, group] of groups) {
			if (operation === 'create') {
				await writeRecords(this, 'create', objectType, group, useBatch, results, counter, fail);
			} else if (operation === 'update') {
				await writeRecords(this, 'update', objectType, group, useBatch, results, counter, fail);
			} else if (operation === 'delete') {
				await writeRecords(this, 'delete', objectType, group, useBatch, results, counter, fail);
			} else if (operation === 'upsert') {
				await upsertRecords(this, objectType, group, useBatch, results, counter, fail);
			} else if (operation === 'get') {
				for (const job of group) {
					try {
						const response = await fireberryRequest.call(
							this,
							'GET',
							`/api/record/${objectType}/${encodeURIComponent(job.id as string)}`,
							undefined,
							counter,
						);
						results.set(job.index, [
							{ json: extractRecord(response), pairedItem: { item: job.index } },
						]);
					} catch (error) {
						fail(job.index, error as Error);
					}
				}
			} else if (operation === 'createNote') {
				for (const job of group) {
					try {
						const response = await fireberryRequest.call(
							this,
							'POST',
							'/api/record/note',
							{
								notetext: this.getNodeParameter('noteText', job.index) as string,
								objectid: job.id,
								objecttypecode: Number(objectType),
							},
							counter,
						);
						results.set(job.index, [
							{ json: extractRecord(response), pairedItem: { item: job.index } },
						]);
					} catch (error) {
						fail(job.index, error as Error);
					}
				}
			} else if (operation === 'uploadFile') {
				for (const job of group) {
					try {
						const field = this.getNodeParameter('binaryPropertyName', job.index) as string;
						const meta = this.helpers.assertBinaryData(job.index, field);
						const buffer = await this.helpers.getBinaryDataBuffer(job.index, field);
						const form = new FormData();
						form.append(
							'file',
							new Blob([new Uint8Array(buffer)], { type: meta.mimeType }),
							meta.fileName ?? 'file',
						);
						const response = await fireberryRequest.call(
							this,
							'POST',
							`/api/v2/record/${objectType}/${encodeURIComponent(job.id as string)}/files`,
							form,
							counter,
						);
						results.set(job.index, [
							{
								// Fireberry answers a file upload with a bare "true".
								json: {
									success: (response as unknown) === true || response?.success === true,
									fileName: meta.fileName,
									recordId: job.id,
								},
								pairedItem: { item: job.index },
							},
						]);
					} catch (error) {
						fail(job.index, error as Error);
					}
				}
			} else if (operation === 'search') {
				for (const job of group) {
					try {
						const records = await searchRecords(this, job.index, objectType, counter);
						results.set(
							job.index,
							records.map((r) => ({ json: r, pairedItem: { item: job.index } })),
						);
					} catch (error) {
						fail(job.index, error as Error);
					}
				}
			}
		}

		this.addExecutionHints({
			message: `בהרצה הזו נשלחו ${counter.count} קריאות לפייערבערי, עבור ${items.length} פריטים`,
			location: 'outputPane',
		});

		const output: INodeExecutionData[] = [];
		for (let i = 0; i < items.length; i++) output.push(...(results.get(i) ?? []));
		return [output];
	}
}

// ---------------------------------------------------------------------------

function buildBody(ctx: IExecuteFunctions, i: number, input: IDataObject): IDataObject {
	const mode = ctx.getNodeParameter('dataMode', i, 'manual') as string;
	if (mode === 'json') return cleanBody(input);

	const rows = (ctx.getNodeParameter('fieldsUi.field', i, []) as IDataObject[]) ?? [];
	const body: IDataObject = {};
	const linkedTypes: unknown[] = [];
	for (const row of rows) {
		const { name, kind } = splitFieldKey(String(row.field ?? ''));
		if (!name || kind === 'computed') continue;
		const raw = kind === 'picklist' ? (row.picklistValue ?? row.value) : row.value;
		if (raw === undefined || raw === null || raw === '') continue;
		body[name] = convertValue(kind, raw) as IDataObject[string];
		// "משויך ל" is one field in Fireberry's screen, but two in the API: the record id and
		// its type. When the type was chosen here, send it too (as Fireberry's screen does).
		const linkedType = row.linkedObjectType;
		if (`${name}|${kind}` === LINKED_RECORD_FIELD && linkedType !== undefined && linkedType !== null && linkedType !== '') {
			linkedTypes.push(convertValue('picklist', String(linkedType)));
		}
	}
	// A type set in its own row (older workflows) always wins.
	if (linkedTypes.length > 0 && body[LINKED_TYPE_FIELD] === undefined) {
		body[LINKED_TYPE_FIELD] = linkedTypes[0] as IDataObject[string];
	}
	return body;
}

async function writeRecords(
	ctx: IExecuteFunctions,
	action: 'create' | 'update' | 'delete',
	objectType: string,
	group: Job[],
	useBatch: boolean,
	results: Results,
	counter: CallCounter,
	fail: (index: number, error: Error) => void,
	tag?: string,
): Promise<void> {
	const done = (job: Job, json: IDataObject) =>
		results.set(job.index, [
			{ json: tag ? { ...json, _action: tag } : json, pairedItem: { item: job.index } },
		]);

	const single = async (job: Job) => {
		try {
			const id = encodeURIComponent(job.id ?? '');
			if (action === 'create') {
				const r = await fireberryRequest.call(ctx, 'POST', `/api/record/${objectType}`, job.body, counter);
				done(job, extractRecord(r));
			} else if (action === 'update') {
				const r = await fireberryRequest.call(ctx, 'PUT', `/api/record/${objectType}/${id}`, job.body, counter);
				done(job, extractRecord(r));
			} else {
				await fireberryRequest.call(ctx, 'DELETE', `/api/record/${objectType}/${id}`, undefined, counter);
				done(job, { deleted: true, id: job.id });
			}
		} catch (error) {
			fail(job.index, error as Error);
		}
	};

	for (const part of chunk(group, BATCH_SIZE)) {
		if (!useBatch || part.length < 2 || !(await batchAllowed(ctx))) {
			for (const job of part) await single(job);
			continue;
		}

		let data: IDataObject[] | string[];
		if (action === 'create') data = part.map((j) => j.body as IDataObject);
		else if (action === 'update') data = part.map((j) => ({ id: j.id, record: j.body }));
		else data = part.map((j) => j.id as string);

		try {
			const response = await fireberryRequest.call(
				ctx,
				'POST',
				`/api/v3/record/${objectType}/batch/${action}`,
				{ data } as IDataObject,
				counter,
			);
			const returned = extractRecords(response);
			part.forEach((job, k) => {
				if (action === 'delete') done(job, { deleted: true, id: job.id });
				else done(job, returned[k] ?? { success: true, id: job.id, ...job.body });
			});
		} catch (error) {
			if (isBatchUnavailable(error)) {
				// The plan does not allow batch. Remember it, and go one by one.
				await markNoBatch(ctx);
				for (const job of part) await single(job);
			} else {
				for (const job of part) fail(job.index, error as Error);
			}
		}
	}
}

async function upsertRecords(
	ctx: IExecuteFunctions,
	objectType: string,
	group: Job[],
	useBatch: boolean,
	results: Results,
	counter: CallCounter,
	fail: (index: number, error: Error) => void,
): Promise<void> {
	const matchName = splitFieldKey(ctx.getNodeParameter('matchField', 0) as string).name;
	if (!matchName) throw new NodeOperationError(ctx.getNode(), 'לא נבחר שדה לזיהוי');

	const keyOf = (job: Job) => {
		const v = job.body?.[matchName];
		return v === undefined || v === null || v === '' ? '' : String(v);
	};

	// One search for many items together, instead of one search per item.
	const values = [...new Set(group.map(keyOf).filter(Boolean))];
	const found = new Map<string, string>();
	try {
		for (const part of chunk(values, 200)) {
			let page = 1;
			for (;;) {
				const response = await fireberryRequest.call(
					ctx,
					'POST',
					'/api/v3/query',
					{
						objectType: Number(objectType),
						fields: [{ name: matchName }],
						filter: [{ type: 'OR', conditions: [{ fieldName: matchName, operator: 'eq-in', value: part }] }],
						pageSize: QUERY_PAGE_SIZE,
						pageNumber: page,
					},
					counter,
				);
				for (const rec of extractRecords(response)) {
					const key = String(rec[matchName] ?? '');
					const id = recordId(rec, objectType, matchName);
					if (key && id && !found.has(key)) found.set(key, id);
				}
				if (response.isLastPage !== false) break;
				page++;
			}
		}
	} catch (error) {
		for (const job of group) fail(job.index, error as Error);
		return;
	}

	const toCreate: Job[] = [];
	const toUpdate: Job[] = [];
	const createdKeys = new Set<string>();
	for (const job of group) {
		const key = keyOf(job);
		const id = key ? found.get(key) : undefined;
		if (id) {
			toUpdate.push({ ...job, id });
		} else if (key && createdKeys.has(key)) {
			// Same new key twice in this run: create once only.
			fail(job.index, new NodeOperationError(ctx.getNode(), `הערך "${key}" מופיע פעמיים בקלט. נוצרה רק רשומה אחת.`));
		} else {
			if (key) createdKeys.add(key);
			toCreate.push(job);
		}
	}

	await writeRecords(ctx, 'create', objectType, toCreate, useBatch, results, counter, fail, 'created');
	await writeRecords(ctx, 'update', objectType, toUpdate, useBatch, results, counter, fail, 'updated');
}

async function searchRecords(
	ctx: IExecuteFunctions,
	i: number,
	objectType: string,
	counter: CallCounter,
): Promise<IDataObject[]> {
	let names = (ctx.getNodeParameter('returnFields', i, []) as string[]).map(
		(k) => splitFieldKey(k).name,
	);
	if (names.length === 0) {
		// Usually already in memory from the editor, so no extra call.
		names = (await getFields.call(ctx, objectType)).map((f) => f.name);
	}

	const conditions = (ctx.getNodeParameter('filtersUi.condition', i, []) as IDataObject[])
		.map((c) => {
			const { name, kind } = splitFieldKey(String(c.field ?? ''));
			const operator = String(c.operator ?? 'eq');
			const condition: IDataObject = { fieldName: name, operator };
			if (!['is-null', 'is-not-null'].includes(operator)) {
				const raw = String(c.value ?? '');
				condition.value = ['eq-in', 'not-in', 'between'].includes(operator)
					? raw.split(',').map((v) => convertValue(kind, v.trim()))
					: (convertValue(kind, raw) as IDataObject[string]);
			}
			return condition;
		})
		.filter((c) => c.fieldName);

	const returnAll = ctx.getNodeParameter('returnAll', i, false) as boolean;
	const limit = returnAll ? Infinity : (ctx.getNodeParameter('limit', i, 50) as number);
	const sortField = splitFieldKey(ctx.getNodeParameter('sortField', i, '') as string).name;

	const body: IDataObject = {
		objectType: Number(objectType),
		fields: names.map((name) => ({ name })),
		pageSize: Math.min(QUERY_PAGE_SIZE, limit),
	};
	if (conditions.length) {
		body.filter = [{ type: ctx.getNodeParameter('combine', i, 'AND') as string, conditions }];
	}
	if (sortField) {
		body.orderBy = [{ name: sortField, order: ctx.getNodeParameter('sortOrder', i, 'desc') as string }];
	}

	const out: IDataObject[] = [];
	for (let page = 1; out.length < limit; page++) {
		body.pageNumber = page;
		const response = await fireberryRequest.call(ctx, 'POST', '/api/v3/query', body, counter);
		const records = extractRecords(response);
		out.push(...records);
		if (response.isLastPage !== false || records.length === 0) break;
	}
	return out.slice(0, limit);
}
