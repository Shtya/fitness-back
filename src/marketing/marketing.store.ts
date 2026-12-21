import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { MARKETING_SCHEMA, MktTable, TABLES } from './marketing.schema';
import { say } from './lang';

export type Row = Record<string, any>;

/** bigint and numeric come back from Postgres as strings; dates as Date objects at local midnight. */
const NUMERIC = /(_minor|^impressions|^clicks|^landing_views|^cost_usd)$/;
const DATE_ONLY = new Set(['day', 'due_on', 'starts_on', 'ends_on', 'review_on']);
const pad = (n: number) => String(n).padStart(2, '0');

function clean(row: Row): Row {
	for (const key of Object.keys(row)) {
		const value = row[key];
		if (NUMERIC.test(key) && typeof value === 'string') row[key] = Number(value);
		else if (DATE_ONLY.has(key) && value instanceof Date) row[key] = `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
	}
	return row;
}

function ident(name: string) {
	if (!/^[a-z_]+$/.test(name)) throw new Error(`Bad column name ${name}`);
	return `"${name}"`;
}

/** Objects and lists only ever go to jsonb columns. */
const param = (value: any) => (value !== null && typeof value === 'object' && !(value instanceof Date) ? JSON.stringify(value) : value);

/** Small repository for the mkt_ tables. Callers always pass the workspace or project in the filter. */
@Injectable()
export class MarketingStore implements OnModuleInit {
	private readonly logger = new Logger(MarketingStore.name);
	private ready: Promise<void> | null = null;

	constructor(@InjectDataSource() private readonly db: DataSource) {}

	async onModuleInit() {
		await this.ensure().catch(error => this.logger.error(`Marketing tables are not ready: ${error?.message}`));
	}

	ensure() {
		this.ready ||= (async () => {
			for (const statement of MARKETING_SCHEMA) await this.db.query(statement);
		})().catch(error => {
			this.ready = null;
			throw error;
		});
		return this.ready;
	}

	/** Free-form SQL. TypeORM returns [rows, count] for UPDATE and DELETE, plain rows otherwise. */
	async sql(text: string, params: any[] = []): Promise<Row[]> {
		await this.ensure();
		const result = await this.db.query(text, params.map(param));
		const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
		return (rows || []).map(clean);
	}

	private table(name: MktTable) {
		if (!TABLES.includes(name)) throw new Error(`Unknown table ${name}`);
		return name;
	}

	private where(filter: Row, params: any[]) {
		const parts = Object.entries(filter).map(([key, value]) => {
			if (value === null) return `${ident(key)} IS NULL`;
			if (Array.isArray(value)) {
				params.push(value);
				return `${ident(key)}::text IN (SELECT jsonb_array_elements_text($${params.length}::jsonb))`;
			}
			params.push(value);
			return `${ident(key)} = $${params.length}`;
		});
		if (!parts.length) throw new Error('A filter is required');
		return parts.join(' AND ');
	}

	async find(table: MktTable, filter: Row, order = 'created_at DESC', limit = 500): Promise<Row[]> {
		if (!/^[a-z_]+( (ASC|DESC))?(, [a-z_]+( (ASC|DESC))?)*$/.test(order)) throw new Error('Bad order');
		const params: any[] = [];
		const where = this.where(filter, params);
		return this.sql(`SELECT * FROM ${this.table(table)} WHERE ${where} ORDER BY ${order} LIMIT ${Number(limit)}`, params);
	}

	async one(table: MktTable, filter: Row, order = 'created_at DESC'): Promise<Row | null> {
		return (await this.find(table, filter, order, 1))[0] || null;
	}

	async get(table: MktTable, workspaceId: string, id: string): Promise<Row> {
		const row = /^[0-9a-f-]{36}$/i.test(String(id)) ? await this.one(table, { id, workspace_id: workspaceId }) : null;
		if (!row) throw new NotFoundException(say('العنصر ده مش موجود أو اتمسح.', 'This item does not exist or was deleted.'));
		return row;
	}

	private insertSql(table: MktTable, row: Row) {
		const keys = Object.keys(row).filter(k => row[k] !== undefined);
		return {
			keys,
			values: keys.map(k => row[k]),
			text: `INSERT INTO ${this.table(table)} (${keys.map(ident).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
		};
	}

	async insert(table: MktTable, row: Row): Promise<Row> {
		const { text, values } = this.insertSql(table, row);
		return (await this.sql(`${text} RETURNING *`, values))[0];
	}

	/** Null when a row with the same unique key is already there. */
	async insertOnce(table: MktTable, row: Row): Promise<Row | null> {
		const { text, values } = this.insertSql(table, row);
		return (await this.sql(`${text} ON CONFLICT DO NOTHING RETURNING *`, values))[0] || null;
	}

	async upsert(table: MktTable, row: Row, conflict: string[]): Promise<Row> {
		const { text, values, keys } = this.insertSql(table, row);
		const set = keys.filter(k => !conflict.includes(k)).map(k => `${ident(k)} = EXCLUDED.${ident(k)}`);
		return (await this.sql(`${text} ON CONFLICT (${conflict.map(ident).join(', ')}) DO UPDATE SET ${[...set, 'updated_at = now()'].join(', ')} RETURNING *`, values))[0];
	}

	/** The changed row, or null when the filter matched nothing (also used as a compare-and-set). */
	async update(table: MktTable, filter: Row, patch: Row): Promise<Row | null> {
		const params: any[] = [];
		const set = Object.keys(patch)
			.filter(k => patch[k] !== undefined)
			.map(k => {
				params.push(patch[k]);
				return `${ident(k)} = $${params.length}`;
			});
		const where = this.where(filter, params);
		return (await this.sql(`UPDATE ${this.table(table)} SET ${[...set, 'updated_at = now()'].join(', ')} WHERE ${where} RETURNING *`, params))[0] || null;
	}

	async remove(table: MktTable, workspaceId: string, id: string) {
		await this.sql(`DELETE FROM ${this.table(table)} WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
	}

	/** Append-only history. Values must hold no secrets and no full customer numbers. */
	async audit(workspaceId: string, actor: string, action: string, target: string | null, before: any = null, after: any = null) {
		const json = (v: any) => (v === null || v === undefined ? null : JSON.stringify(v));
		await this.sql(`INSERT INTO mkt_audit_log (workspace_id, actor, action, target, before, after) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`, [
			workspaceId, actor, action, target ? String(target).slice(0, 200) : null, json(before), json(after),
		]);
	}

	auditLog(workspaceId: string, limit = 100) {
		return this.sql(`SELECT * FROM mkt_audit_log WHERE workspace_id = $1 ORDER BY id DESC LIMIT ${Math.min(500, Number(limit) || 100)}`, [workspaceId]);
	}
}
