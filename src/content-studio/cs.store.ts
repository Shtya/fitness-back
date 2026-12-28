import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CS_SCHEMA, CsTable, TABLES } from './cs.schema';

export type Row = Record<string, any>;
export type Actor = { id: string; name: string; role: string };
type Runner = { query: (text: string, params?: any[]) => Promise<any> };

const NUMERIC = new Set(['usd', 'views', 'completion', 'saves', 'shares', 'comments', 'followers', 'likes', 'avg_watch_s', 'price', 'acidity', 'peroxide', 'size_bytes']);
const pad = (n: number) => String(n).padStart(2, '0');

/** numeric/bigint arrive as strings, date-only columns as local midnight. */
function clean(row: Row): Row {
	for (const key of Object.keys(row)) {
		const value = row[key];
		if (NUMERIC.has(key) && typeof value === 'string') row[key] = Number(value);
		else if ((key === 'day' || key === 'week_start' || key.endsWith('_on')) && value instanceof Date) row[key] = `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
	}
	return row;
}
const ident = (name: string) => {
	if (!/^[a-z_]+$/.test(name)) throw new Error(`Bad column name ${name}`);
	return `"${name}"`;
};
/** Objects and lists only ever go to jsonb columns. */
const param = (v: any) => (v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v);
export const isId = (id: any) => /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(String(id));

@Injectable()
export class CsStore implements OnModuleInit {
	private readonly logger = new Logger(CsStore.name);
	private ready: Promise<void> | null = null;

	constructor(@InjectDataSource() private readonly db: DataSource) {}

	async onModuleInit() {
		await this.ensure().catch(error => this.logger.error(`Content studio tables are not ready: ${error?.message}`));
	}

	ensure() {
		this.ready ||= (async () => {
			for (const statement of CS_SCHEMA) await this.db.query(statement);
		})().catch(error => {
			this.ready = null;
			throw error;
		});
		return this.ready;
	}

	async sql(text: string, params: any[] = [], runner: Runner = this.db): Promise<Row[]> {
		await this.ensure();
		const result = await runner.query(text, params.map(param));
		const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
		return (rows || []).map(clean);
	}

	/** Runs work under one lock, so two requests can never both pass the same check. */
	async locked<T>(name: string, work: (sql: (text: string, params?: any[]) => Promise<Row[]>) => Promise<T>): Promise<T> {
		await this.ensure();
		return this.db.transaction(async manager => {
			await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cs:${name}`]);
			return work((text, params = []) => this.sql(text, params, manager as any));
		});
	}

	private table(name: CsTable) {
		if (!TABLES.includes(name)) throw new Error(`Unknown table ${name}`);
		return name;
	}

	private where(filter: Row, params: any[]) {
		const parts = Object.entries(filter).map(([key, value]) => {
			if (value === null) return `${ident(key)} IS NULL`;
			params.push(value);
			return Array.isArray(value) ? `${ident(key)}::text IN (SELECT jsonb_array_elements_text($${params.length}::jsonb))` : `${ident(key)} = $${params.length}`;
		});
		return parts.length ? parts.join(' AND ') : 'true';
	}

	find(table: CsTable, filter: Row = {}, order = 'created_at DESC', limit = 1000): Promise<Row[]> {
		if (!/^[a-z_]+( (ASC|DESC))?(, [a-z_]+( (ASC|DESC))?)*$/.test(order)) throw new Error('Bad order');
		const params: any[] = [];
		return this.sql(`SELECT * FROM ${this.table(table)} WHERE ${this.where(filter, params)} ORDER BY ${order} LIMIT ${Number(limit)}`, params);
	}

	async one(table: CsTable, filter: Row, order = 'created_at DESC'): Promise<Row | null> {
		return (await this.find(table, filter, order, 1))[0] || null;
	}

	async get(table: CsTable, id: string): Promise<Row> {
		const row = isId(id) ? await this.one(table, { id }) : null;
		if (!row) throw new NotFoundException({ code: 'not_found', message: 'العنصر ده مش موجود أو اتمسح.' });
		return row;
	}

	private insertSql(table: CsTable, row: Row) {
		const keys = Object.keys(row).filter(k => row[k] !== undefined);
		return { keys, values: keys.map(k => row[k]), text: `INSERT INTO ${this.table(table)} (${keys.map(ident).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})` };
	}

	async insert(table: CsTable, row: Row): Promise<Row> {
		const { text, values } = this.insertSql(table, row);
		return (await this.sql(`${text} RETURNING *`, values))[0];
	}

	/** Null when a row with the same unique key is already there. */
	async insertOnce(table: CsTable, row: Row): Promise<Row | null> {
		const { text, values } = this.insertSql(table, row);
		return (await this.sql(`${text} ON CONFLICT DO NOTHING RETURNING *`, values))[0] || null;
	}

	async upsert(table: CsTable, row: Row, conflict: string[]): Promise<Row> {
		const { text, values, keys } = this.insertSql(table, row);
		const set = keys.filter(k => !conflict.includes(k)).map(k => `${ident(k)} = EXCLUDED.${ident(k)}`);
		return (await this.sql(`${text} ON CONFLICT (${conflict.map(ident).join(', ')}) DO UPDATE SET ${[...set, 'updated_at = now()'].join(', ')} RETURNING *`, values))[0];
	}

	/** The changed row, or null when the filter matched nothing (also a compare-and-set). */
	async update(table: CsTable, filter: Row, patch: Row): Promise<Row | null> {
		if (!Object.keys(filter).length) throw new Error('A filter is required');
		const params: any[] = [];
		const set = Object.keys(patch).filter(k => patch[k] !== undefined).map(k => {
			params.push(patch[k]);
			return `${ident(k)} = $${params.length}`;
		});
		const where = this.where(filter, params);
		return (await this.sql(`UPDATE ${this.table(table)} SET ${[...set, 'updated_at = now()'].join(', ')} WHERE ${where} RETURNING *`, params))[0] || null;
	}

	async remove(table: CsTable, id: string) {
		if (isId(id)) await this.sql(`DELETE FROM ${this.table(table)} WHERE id = $1`, [id]);
	}

	/** What an agent was given and what came back, shown on the idea's page. Never holds a key. */
	async agent(ideaId: string | null, agent: string | undefined, way: 'sent' | 'got' | 'failed', service: string, body: string) {
		if (ideaId && agent) await this.insert('cs_agent_log', { idea_id: ideaId, agent, way, service, body: String(body || '').slice(0, 4000) });
	}

	/** Append-only history: who did what and when. Never holds a key or a waitlist contact. */
	async audit(actor: Actor, action: string, target: string | null = null, details: any = null) {
		await this.sql(`INSERT INTO cs_audit_log (actor, role, action, target, details) VALUES ($1, $2, $3, $4, $5::jsonb)`, [actor.name || actor.id, actor.role, action, target ? String(target).slice(0, 200) : null, details === null ? null : JSON.stringify(details)]);
	}
}

export const SYSTEM: Actor = { id: 'system', name: 'النظام', role: 'system' };
